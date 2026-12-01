import type { IncomingMessage, ServerResponse } from "node:http";
import { verifySession } from "./auth.ts";
import { all, json as parseJson } from "./db.ts";
import { p2pPayments } from "./p2p-payments.ts";
import type { Orchestrator } from "./orchestrator.ts";

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "authorization, content-type",
    "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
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

function bool(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === null) return fallback;
  return value === true || value === 1 || value === "1" || value === "true";
}

function destinationOf(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item === "string" && item.trim()) result[key] = item.trim();
  }
  return Object.keys(result).length > 0 ? result : null;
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
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as Error & { code?: string }).code;
  const status =
    code === "MISSING_FIELDS"
      ? 422
      : code && ["DAILY_LIMIT", "WEEKLY_LIMIT", "PER_ORDER_LIMIT", "SYSTEM_LIMIT", "PAUSED", "ALREADY_PAID"].includes(code)
        ? 409
        : /inexistente|no hay integracion/.test(message)
          ? 404
          : 400;
  json(res, status, { error: { code: code ?? "BAD_REQUEST", message } });
}

function bankAccounts(businessId: string): Array<Record<string, unknown>> {
  const rows = all<{
    account_ref: string;
    provider_code: string;
    bank_label: string;
    channel: string;
    rails: string;
    device_fingerprint: string | null;
  }>(
    "SELECT account_ref, provider_code, bank_label, channel, rails, device_fingerprint FROM accounts WHERE business_id = ? ORDER BY created_at DESC",
    businessId,
  );
  return rows.map((row) => ({
    accountRef: row.account_ref,
    providerCode: row.provider_code,
    bankLabel: row.bank_label,
    channel: row.channel,
    deviceFingerprint: row.device_fingerprint,
    rails: railCodes(row.rails),
  }));
}

function railCodes(raw: string): string[] {
  const items = parseJson<unknown[]>(raw, []);
  const codes: string[] = [];
  for (const item of items) {
    if (typeof item === "string" && item) codes.push(item);
    else if (item && typeof item === "object") {
      const code = (item as { code?: unknown }).code;
      if (typeof code === "string" && code) codes.push(code);
    }
  }
  return codes;
}

export async function handleP2p(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  orchestrator?: Orchestrator,
): Promise<boolean> {
  if (!path.startsWith("/api/v1/bank-") && !path.startsWith("/api/v1/binance-orders/")) {
    return false;
  }
  const method = req.method ?? "GET";
  const session = requireSession(req, res);
  if (!session) return true;

  try {
    if (path === "/api/v1/bank-accounts" && method === "GET") {
      json(res, 200, { message: "Cuentas bancarias", code: "success", status: 200, data: bankAccounts(session.businessId) });
      return true;
    }

    if (path === "/api/v1/bank-integrations" && method === "GET") {
      json(res, 200, {
        message: "Integraciones bancarias",
        code: "success",
        status: 200,
        data: p2pPayments.integrations(session.businessId),
        accounts: bankAccounts(session.businessId),
      });
      return true;
    }

    if (path === "/api/v1/bank-integrations" && method === "POST") {
      const body = await readJson(req);
      const integration = p2pPayments.create(
        session.businessId,
        {
          binanceAccountId: str(body.binanceAccountId, "binanceAccountId", 120),
          accountRef: str(body.accountRef, "accountRef", 120),
          payMethod: str(body.payMethod, "payMethod", 160),
          rail: str(body.rail, "rail", 80),
          autoPay: bool(body.autoPay, false),
          dailyLimit: optStr(body.dailyLimit, 40),
          weeklyLimit: optStr(body.weeklyLimit, 40),
          perOrderLimit: optStr(body.perOrderLimit, 40),
        },
        session.email,
      );
      json(res, 200, { message: "Integración creada", code: "success", status: 200, data: integration });
      return true;
    }

    if (path === "/api/v1/bank-integrations/ad-automation" && method === "GET") {
      json(res, 200, { message: "Automatización", code: "success", status: 200, data: p2pPayments.adAutomation(session.businessId) });
      return true;
    }

    if (path === "/api/v1/bank-integrations/pauses" && method === "GET") {
      json(res, 200, { message: "Pausas", code: "success", status: 200, data: p2pPayments.pauses(session.businessId) });
      return true;
    }

    if (path === "/api/v1/bank-integrations/pauses" && method === "POST") {
      const body = await readJson(req);
      const pause = p2pPayments.addPause(
        session.businessId,
        {
          integrationId: optStr(body.integrationId, 120),
          reason: optStr(body.reason, 300),
          until: optStr(body.until, 40),
        },
        session.email,
      );
      json(res, 200, { message: "Pausa creada", code: "success", status: 200, data: pause });
      return true;
    }

    const pauseMatch = /^\/api\/v1\/bank-integrations\/pauses\/([^/]+)$/.exec(path);
    if (pauseMatch && method === "DELETE") {
      p2pPayments.resume(session.businessId, decodeURIComponent(pauseMatch[1] ?? ""), session.email);
      json(res, 200, { message: "Pausa levantada", code: "success", status: 200 });
      return true;
    }

    if (path === "/api/v1/bank-integrations/queue-holds" && method === "GET") {
      json(res, 200, { message: "Retenidos", code: "success", status: 200, data: p2pPayments.queueHolds(session.businessId) });
      return true;
    }

    if (path === "/api/v1/bank-integrations/system-payment-limit" && method === "GET") {
      json(res, 200, p2pPayments.systemLimit());
      return true;
    }

    if (path === "/api/v1/bank-integrations/today-stats" && method === "GET") {
      json(res, 200, { message: "Estadísticas del día", code: "success", status: 200, data: p2pPayments.todayStats(session.businessId) });
      return true;
    }

    const byAccount = /^\/api\/v1\/bank-integrations\/binance-account\/([^/]+)$/.exec(path);
    if (byAccount && method === "GET") {
      json(res, 200, {
        message: "Integraciones de la cuenta",
        code: "success",
        status: 200,
        data: p2pPayments.byBinanceAccount(session.businessId, decodeURIComponent(byAccount[1] ?? "")),
      });
      return true;
    }

    const limitsMatch = /^\/api\/v1\/bank-integrations\/limits\/([^/]+)$/.exec(path);
    if (limitsMatch) {
      const integrationId = decodeURIComponent(limitsMatch[1] ?? "");
      if (method === "GET") {
        const limits = p2pPayments.limits(session.businessId, integrationId);
        if (!limits) {
          json(res, 404, { error: { code: "NOT_FOUND", message: "integracion inexistente" } });
          return true;
        }
        json(res, 200, { message: "Límites", code: "success", status: 200, data: limits });
        return true;
      }
      if (method === "PUT") {
        const body = await readJson(req);
        p2pPayments.setLimits(session.businessId, integrationId, {
          daily: optStr(body.dailyLimit, 40),
          weekly: optStr(body.weeklyLimit, 40),
          perOrder: optStr(body.perOrderLimit, 40),
        });
        json(res, 200, {
          message: "Límites actualizados",
          code: "success",
          status: 200,
          data: p2pPayments.limits(session.businessId, integrationId),
        });
        return true;
      }
    }

    const integrationMatch = /^\/api\/v1\/bank-integrations\/([^/]+)$/.exec(path);
    if (integrationMatch) {
      const id = decodeURIComponent(integrationMatch[1] ?? "");
      if (method === "GET") {
        const integration = p2pPayments.integration(session.businessId, id);
        if (!integration) {
          json(res, 404, { error: { code: "NOT_FOUND", message: "integracion inexistente" } });
          return true;
        }
        json(res, 200, { message: "Integración", code: "success", status: 200, data: integration });
        return true;
      }
      if (method === "PATCH") {
        const body = await readJson(req);
        const integration = p2pPayments.update(
          session.businessId,
          id,
          {
            autoPay: body.autoPay === undefined ? undefined : bool(body.autoPay, false),
            isActive: body.isActive === undefined ? undefined : bool(body.isActive, true),
            rail: optStr(body.rail, 80) ?? undefined,
            payMethod: optStr(body.payMethod, 160) ?? undefined,
          },
          session.email,
        );
        json(res, 200, { message: "Integración actualizada", code: "success", status: 200, data: integration });
        return true;
      }
      if (method === "DELETE") {
        p2pPayments.remove(session.businessId, id, session.email);
        json(res, 200, { message: "Integración eliminada", code: "success", status: 200 });
        return true;
      }
    }

    const payMatch = /^\/api\/v1\/binance-orders\/([^/]+)\/pay$/.exec(path);
    if (payMatch && method === "POST") {
      if (!orchestrator) {
        json(res, 503, { error: { code: "UNAVAILABLE", message: "orquestador no disponible" } });
        return true;
      }
      const body = await readJson(req);
      const orderNumber = decodeURIComponent(payMatch[1] ?? "");
      const result = await p2pPayments.payOrder(
        orchestrator,
        session.businessId,
        orderNumber,
        destinationOf(body.destination),
        optStr(body.integrationId, 120),
        session.email,
      );
      json(res, 200, { message: "Pago iniciado", code: "success", status: 200, data: result });
      return true;
    }

    const orderMatch = /^\/api\/v1\/binance-orders\/([^/]+)$/.exec(path);
    if (orderMatch && method === "GET") {
      const found = p2pOrderLookup(session.businessId, decodeURIComponent(orderMatch[1] ?? ""));
      if (!found) {
        json(res, 404, { error: { code: "NOT_FOUND", message: "orden inexistente" } });
        return true;
      }
      json(res, 200, { message: "Orden", code: "success", status: 200, data: found });
      return true;
    }

    return false;
  } catch (error) {
    fail(res, error);
    return true;
  }
}

function p2pOrderLookup(businessId: string, orderNumber: string): Record<string, unknown> | null {
  const row = all<Record<string, unknown>>(
    `SELECT order_number, trade_type, asset, fiat, amount, price, total_price, status, pay_method,
            counterpart, payment_status, payment_error, execution_id, paid_at, integration_id, receipt,
            released_at, binance_marked_at, created_at, updated_at, pay_info
       FROM binance_orders WHERE business_id = ? AND order_number = ? LIMIT 1`,
    businessId,
    orderNumber,
  )[0];
  if (!row) return null;
  return {
    orderNumber: row.order_number,
    tradeType: row.trade_type,
    asset: row.asset,
    fiat: row.fiat,
    amount: row.amount,
    price: row.price,
    totalPrice: row.total_price,
    status: row.status,
    payMethod: row.pay_method,
    counterpart: row.counterpart,
    paymentStatus: row.payment_status,
    paymentError: row.payment_error,
    executionId: row.execution_id,
    paidAt: row.paid_at,
    integrationId: row.integration_id,
    receipt: row.receipt,
    releasedAt: row.released_at,
    markedPaidAt: row.binance_marked_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    payInfo: parseJson<unknown[]>(String(row.pay_info ?? ""), []),
  };
}
