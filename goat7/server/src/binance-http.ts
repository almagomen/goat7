import type { IncomingMessage, ServerResponse } from "node:http";
import { verifySession } from "./auth.ts";
import { BinanceError, binanceService } from "./binance.ts";

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "authorization, content-type",
    "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  });
  res.end(payload);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 1_048_576) throw new Error("body demasiado grande");
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readBody(req);
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("body debe ser un objeto JSON");
  }
  return parsed as Record<string, unknown>;
}

function bearer(req: IncomingMessage): string {
  const raw = req.headers.authorization;
  if (!raw) return "";
  return raw.startsWith("Bearer ") ? raw.slice(7) : raw;
}

function str(value: unknown, field: string, max = 500): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`campo ${field} requerido`);
  }
  return value.trim().slice(0, max);
}

function optStr(value: unknown, max = 500): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  return value.trim().slice(0, max);
}

function int(value: unknown, fallback: number): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isInteger(parsed) ? parsed : fallback;
}

interface Session {
  businessId: string;
  userId: string;
  email: string;
}

function requireSession(req: IncomingMessage, res: ServerResponse): Session | null {
  const session = verifySession(bearer(req));
  if (!session) {
    json(res, 401, { error: { code: "UNAUTHORIZED", message: "sesión inválida" } });
    return null;
  }
  return { businessId: session.businessId, userId: session.userId, email: session.email };
}

function fail(res: ServerResponse, error: unknown): void {
  if (error instanceof BinanceError) {
    json(res, error.status, { error: { code: error.code, message: error.message } });
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  json(res, 400, { error: { code: "BAD_REQUEST", message } });
}

export async function handleBinance(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): Promise<boolean> {
  const method = req.method ?? "GET";

  if (path === "/api/v1/setup-status" && method === "GET") {
    const session = requireSession(req, res);
    if (!session) return true;
    try {
      json(res, 200, binanceService.setup(session.businessId));
    } catch (error) {
      fail(res, error);
    }
    return true;
  }

  if (path === "/api/v1/dashboard/home-summary" && method === "GET") {
    const session = requireSession(req, res);
    if (!session) return true;
    const url = new URL(req.url ?? "/", "http://localhost");
    const tz = url.searchParams.get("tz") ?? "UTC";
    try {
      json(res, 200, binanceService.dashboard(session.businessId, tz));
    } catch (error) {
      fail(res, error);
    }
    return true;
  }

  if (path === "/api/v1/binance-accounts/user-accounts" && method === "GET") {
    const session = requireSession(req, res);
    if (!session) return true;
    try {
      json(res, 200, {
        message: "Cuentas de usuario obtenidas con éxito",
        code: "success",
        status: 200,
        data: binanceService.accounts(session.businessId),
        error: false,
      });
    } catch (error) {
      fail(res, error);
    }
    return true;
  }

  if (path === "/api/v1/binance-accounts/connect" && method === "POST") {
    const session = requireSession(req, res);
    if (!session) return true;
    try {
      const body = await readJson(req);
      const result = await binanceService.connect(
        session.businessId,
        {
          exchange: optStr(body.exchange, 40) ?? "BINANCE",
          name: str(body.name, "name", 120),
          username: optStr(body.username, 120),
          currency: optStr(body.currency, 20) ?? "USDT",
          apiKey: str(body.apiKey ?? body.api_key, "apiKey", 500),
          apiSecret: str(body.apiSecret ?? body.api_secret, "apiSecret", 500),
        },
        session.email,
      );
      json(res, 200, {
        message: "Cuenta de Binance conectada",
        code: "success",
        status: 200,
        data: result,
      });
    } catch (error) {
      fail(res, error);
    }
    return true;
  }

  if (path === "/api/v1/binance-accounts/egress-ip" && method === "GET") {
    const session = requireSession(req, res);
    if (!session) return true;
    try {
      json(res, 200, await binanceService.egress());
    } catch (error) {
      fail(res, error);
    }
    return true;
  }

  const match = /^\/api\/v1\/binance-accounts\/([^/]+)(?:\/(.+))?$/.exec(path);
  if (!match) return false;
  const accountId = decodeURIComponent(match[1] ?? "");
  const rest = match[2] ?? "";

  const session = requireSession(req, res);
  if (!session) return true;

  try {
    if (rest === "" && method === "GET") {
      const account = binanceService.account(session.businessId, accountId);
      if (!account) {
        json(res, 404, { error: { code: "ACCOUNT_NOT_FOUND", message: "cuenta inexistente" } });
        return true;
      }
      json(res, 200, {
        message: "Cuenta obtenida",
        code: "success",
        status: 200,
        data: account,
      });
      return true;
    }

    if (rest === "" && method === "DELETE") {
      binanceService.deactivate(session.businessId, accountId, session.email);
      json(res, 200, { message: "Cuenta desactivada", code: "success", status: 200 });
      return true;
    }

    if (rest === "key-permissions/refresh" && method === "POST") {
      const account = await binanceService.refreshPermissions(
        session.businessId,
        accountId,
        session.email,
      );
      json(res, 200, { message: "Permisos actualizados", code: "success", status: 200, data: account });
      return true;
    }

    if (rest === "poll" && method === "POST") {
      const account = await binanceService.poll(session.businessId, accountId, session.email);
      json(res, 200, { message: "Órdenes actualizadas", code: "success", status: 200, data: account });
      return true;
    }

    if (rest === "orders" && method === "GET") {
      const url = new URL(req.url ?? "/", "http://localhost");
      const orders = binanceService.orders(session.businessId, accountId, {
        limit: int(url.searchParams.get("limit"), 50),
        status: url.searchParams.get("status"),
        tradeType: url.searchParams.get("tradeType"),
      });
      json(res, 200, { message: "Órdenes obtenidas", code: "success", status: 200, data: orders });
      return true;
    }

    if (rest === "history-summary" && method === "GET") {
      json(res, 200, binanceService.historySummary(session.businessId, accountId));
      return true;
    }

    const orderMatch = /^orders\/(.+)$/.exec(rest);
    if (orderMatch && method === "GET") {
      const order = binanceService.order(
        session.businessId,
        accountId,
        decodeURIComponent(orderMatch[1] ?? ""),
      );
      json(res, 200, { message: "Orden obtenida", code: "success", status: 200, data: order });
      return true;
    }

    return false;
  } catch (error) {
    fail(res, error);
    return true;
  }
}
