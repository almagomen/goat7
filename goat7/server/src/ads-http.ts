import type { IncomingMessage, ServerResponse } from "node:http";
import { verifyAccess, verifySession } from "./auth.ts";
import { AdError, adsService, type AdInput } from "./ads.ts";
import { autoMessages } from "./auto-messages.ts";
import { metricsService } from "./metrics.ts";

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
    throw new AdError(`campo ${field} requerido`, "VALIDATION", 422);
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

function boolParam(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === null || value === "") return fallback;
  const text = String(value).toLowerCase();
  return text === "1" || text === "true" || text === "yes";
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

interface AgentIdentity {
  businessId: string;
  email: string;
}

function requireAgent(req: IncomingMessage, res: ServerResponse): AgentIdentity | null {
  const identity = verifyAccess(bearer(req));
  if (!identity) {
    json(res, 401, { error: { code: "UNAUTHORIZED", message: "token de agente inválido" } });
    return null;
  }
  return { businessId: identity.businessId, email: identity.email };
}

function fail(res: ServerResponse, error: unknown): void {
  if (error instanceof AdError) {
    json(res, error.status, { error: { code: error.code, message: error.message } });
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  json(res, 400, { error: { code: "BAD_REQUEST", message } });
}

function adInput(body: Record<string, unknown>, partial: boolean): Partial<AdInput> {
  const input: Partial<AdInput> = {};
  if (!partial || body.price !== undefined) input.price = body.price as string | number;
  if (body.tradeType !== undefined || body.trade_type !== undefined) {
    input.tradeType = optStr(body.tradeType ?? body.trade_type, 10) ?? "SELL";
  }
  if (body.asset !== undefined) input.asset = optStr(body.asset, 20) ?? "USDT";
  if (body.fiat !== undefined) input.fiat = optStr(body.fiat, 20) ?? "VES";
  if (body.minAmount !== undefined || body.min_amount !== undefined) {
    input.minAmount = (body.minAmount ?? body.min_amount) as string | number | null;
  }
  if (body.maxAmount !== undefined || body.max_amount !== undefined) {
    input.maxAmount = (body.maxAmount ?? body.max_amount) as string | number | null;
  }
  if (body.totalAmount !== undefined || body.total_amount !== undefined) {
    input.totalAmount = (body.totalAmount ?? body.total_amount) as string | number | null;
  }
  if (body.payMethods !== undefined || body.pay_methods !== undefined) {
    const value = body.payMethods ?? body.pay_methods;
    input.payMethods = Array.isArray(value)
      ? value.map((item) => String(item))
      : typeof value === "string"
        ? value.split(",").map((item) => item.trim()).filter(Boolean)
        : [];
  }
  if (body.autoPrice !== undefined || body.auto_price !== undefined) {
    input.autoPrice = boolParam(body.autoPrice ?? body.auto_price, false);
  }
  if (body.marginPct !== undefined || body.margin_pct !== undefined) {
    input.marginPct = (body.marginPct ?? body.margin_pct) as string | number | null;
  }
  if (body.priceFloor !== undefined || body.price_floor !== undefined) {
    input.priceFloor = (body.priceFloor ?? body.price_floor) as string | number | null;
  }
  if (body.priceCeiling !== undefined || body.price_ceiling !== undefined) {
    input.priceCeiling = (body.priceCeiling ?? body.price_ceiling) as string | number | null;
  }
  if (body.remarks !== undefined) {
    input.remarks = body.remarks === null ? null : String(body.remarks);
  }
  if (body.publishNow !== undefined || body.publish_now !== undefined) {
    input.publishNow = boolParam(body.publishNow ?? body.publish_now, true);
  }
  return input;
}

const AD_LIST_PATTERN = /^\/api\/v1\/binance-accounts\/([^/]+)\/ads\/list$/;
const AD_PATTERN = /^\/api\/v1\/ads\/([^/]+)(?:\/(price|pause|resume|publish))?$/;
const AD_ACTION_PATTERN = /^\/api\/v1\/ad-actions\/([^/]+)\/(complete|retry)$/;
const AGENT_AD_RESULT_PATTERN = /^\/api\/v1\/agent\/ad-actions\/([^/]+)\/result$/;
const TEMPLATE_PATTERN = /^\/api\/v1\/message-templates\/accounts\/([^/]+)$/;
const TEMPLATE_EVENT_PATTERN = /^\/api\/v1\/message-templates\/accounts\/([^/]+)\/events\/([A-Z_]+)$/;
const PRICE_REF_PATTERN = /^\/api\/v1\/price-refs\/([A-Za-z0-9]+)\/([A-Za-z0-9]+)$/;

function ownsPath(path: string): boolean {
  return (
    path === "/api/v1/ads" ||
    path.startsWith("/api/v1/ads/") ||
    path === "/api/v1/ad-actions" ||
    path.startsWith("/api/v1/ad-actions/") ||
    path === "/api/v1/agent/ad-actions/pending" ||
    path.startsWith("/api/v1/agent/ad-actions/") ||
    path === "/api/v1/message-templates/accounts" ||
    path.startsWith("/api/v1/message-templates/accounts/") ||
    path === "/api/v1/price-refs" ||
    path === "/api/v1/price-refs/refresh" ||
    path.startsWith("/api/v1/price-refs/") ||
    path === "/api/v1/dashboard/analytics" ||
    path === "/api/v1/clients" ||
    AD_LIST_PATTERN.test(path)
  );
}

export async function handleAds(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): Promise<boolean> {
  if (!ownsPath(path)) return false;
  const method = req.method ?? "GET";

  try {
    if (path === "/api/v1/agent/ad-actions/pending" && method === "GET") {
      const agent = requireAgent(req, res);
      if (!agent) return true;
      const url = new URL(req.url ?? "/", "http://localhost");
      const limit = int(url.searchParams.get("limit"), 10);
      json(res, 200, {
        message: "Cola de anuncios",
        code: "success",
        status: 200,
        data: adsService.pendingForAgent(agent.businessId, limit),
      });
      return true;
    }

    const agentResult = AGENT_AD_RESULT_PATTERN.exec(path);
    if (agentResult && method === "POST") {
      const agent = requireAgent(req, res);
      if (!agent) return true;
      const body = await readJson(req);
      const status = String(body.status ?? "").toLowerCase();
      if (status !== "done" && status !== "failed" && status !== "unconfirmed") {
        throw new AdError("status inválido", "VALIDATION", 422);
      }
      adsService.applyAgentResult(agent.businessId, decodeURIComponent(agentResult[1] ?? ""), {
        status,
        externalId: optStr(body.externalId ?? body.external_id, 200),
        error: optStr(body.error, 500),
        price: optStr(body.price, 40),
        advNo: optStr(body.advNo ?? body.adv_no, 100),
      });
      json(res, 200, { message: "Resultado registrado", code: "success", status: 200 });
      return true;
    }

    if (path === "/api/v1/dashboard/analytics" && method === "GET") {
      const session = requireSession(req, res);
      if (!session) return true;
      const url = new URL(req.url ?? "/", "http://localhost");
      json(res, 200, {
        message: "Analítica obtenida",
        code: "success",
        status: 200,
        data: metricsService.analytics(session.businessId, {
          days: int(url.searchParams.get("days"), 30),
          accountId: url.searchParams.get("accountId"),
          includeCharts: boolParam(url.searchParams.get("includeCharts"), true),
          includeDetails: boolParam(url.searchParams.get("includeDetails"), false),
          includePreviousPeriod: boolParam(url.searchParams.get("includePreviousPeriod"), true),
        }),
      });
      return true;
    }

    if (path === "/api/v1/clients" && method === "GET") {
      const session = requireSession(req, res);
      if (!session) return true;
      const url = new URL(req.url ?? "/", "http://localhost");
      json(res, 200, {
        message: "Clientes obtenidos",
        code: "success",
        status: 200,
        data: metricsService.clients(session.businessId, int(url.searchParams.get("days"), 90)),
      });
      return true;
    }

    const adList = AD_LIST_PATTERN.exec(path);
    if (adList && method === "POST") {
      const session = requireSession(req, res);
      if (!session) return true;
      const accountId = decodeURIComponent(adList[1] ?? "");
      const body = await readJson(req);
      const result = await adsService.listAsync(
        session.businessId,
        accountId,
        int(body.page, 1),
        int(body.rows, 50),
      );
      json(res, 200, {
        message: "Lista de anuncios y órdenes activas obtenidas exitosamente",
        code: "success",
        status: 200,
        data: {
          ads: result.ads,
          total: result.total,
          pendingOrders: result.pendingOrders,
          source: result.source,
          syncError: result.syncError,
        },
      });
      return true;
    }

    if (path === "/api/v1/ads" && method === "GET") {
      const session = requireSession(req, res);
      if (!session) return true;
      const url = new URL(req.url ?? "/", "http://localhost");
      const accountId = url.searchParams.get("accountId");
      const status = url.searchParams.get("status");
      const rows = adsService.rows(session.businessId, accountId, status);
      json(res, 200, {
        message: "Anuncios obtenidos",
        code: "success",
        status: 200,
        data: rows.map((row) => adsService.view(session.businessId, row.id)),
      });
      return true;
    }

    if (path === "/api/v1/ads" && method === "POST") {
      const session = requireSession(req, res);
      if (!session) return true;
      const body = await readJson(req);
      const accountId = str(body.accountId ?? body.account_id, "accountId", 100);
      const input = adInput(body, false) as AdInput;
      const ad = adsService.create(session.businessId, accountId, input);
      json(res, 200, { message: "Anuncio creado", code: "success", status: 200, data: ad });
      return true;
    }

    const adMatch = AD_PATTERN.exec(path);
    if (adMatch) {
      const session = requireSession(req, res);
      if (!session) return true;
      const adId = decodeURIComponent(adMatch[1] ?? "");
      const action = adMatch[2];
      if (!action && method === "PATCH") {
        const body = await readJson(req);
        const ad = adsService.update(session.businessId, adId, adInput(body, true));
        json(res, 200, { message: "Anuncio actualizado", code: "success", status: 200, data: ad });
        return true;
      }
      if (!action && method === "GET") {
        json(res, 200, {
          message: "Anuncio obtenido",
          code: "success",
          status: 200,
          data: adsService.view(session.businessId, adId),
        });
        return true;
      }
      if (!action && method === "DELETE") {
        adsService.remove(session.businessId, adId);
        json(res, 200, { message: "Anuncio cerrado", code: "success", status: 200 });
        return true;
      }
      if (action === "price" && method === "POST") {
        const body = await readJson(req);
        const ad = adsService.setPrice(session.businessId, adId, body.price as string | number);
        json(res, 200, { message: "Precio actualizado", code: "success", status: 200, data: ad });
        return true;
      }
      if (action === "pause" && method === "POST") {
        const ad = adsService.pause(session.businessId, adId);
        json(res, 200, { message: "Anuncio pausado", code: "success", status: 200, data: ad });
        return true;
      }
      if (action === "resume" && method === "POST") {
        const ad = adsService.resume(session.businessId, adId);
        json(res, 200, { message: "Anuncio activado", code: "success", status: 200, data: ad });
        return true;
      }
      if (action === "publish" && method === "POST") {
        const ad = adsService.publish(session.businessId, adId);
        json(res, 200, { message: "Anuncio en cola de publicación", code: "success", status: 200, data: ad });
        return true;
      }
    }

    if (path === "/api/v1/ad-actions" && method === "GET") {
      const session = requireSession(req, res);
      if (!session) return true;
      const url = new URL(req.url ?? "/", "http://localhost");
      json(res, 200, {
        message: "Acciones de anuncios",
        code: "success",
        status: 200,
        data: adsService.actions(session.businessId, url.searchParams.get("status")),
      });
      return true;
    }

    const actionMatch = AD_ACTION_PATTERN.exec(path);
    if (actionMatch && method === "POST") {
      const session = requireSession(req, res);
      if (!session) return true;
      const actionId = decodeURIComponent(actionMatch[1] ?? "");
      const data =
        actionMatch[2] === "retry"
          ? adsService.retry(session.businessId, actionId)
          : adsService.complete(session.businessId, actionId, session.email);
      json(res, 200, {
        message: actionMatch[2] === "retry" ? "Acción reencolada" : "Acción aplicada",
        code: "success",
        status: 200,
        data,
      });
      return true;
    }

    const templateMatch = TEMPLATE_PATTERN.exec(path);
    if (templateMatch && method === "GET") {
      const session = requireSession(req, res);
      if (!session) return true;
      const accountId = decodeURIComponent(templateMatch[1] ?? "");
      json(res, 200, autoMessages.templates(session.businessId, accountId));
      return true;
    }

    const templateEvent = TEMPLATE_EVENT_PATTERN.exec(path);
    if (templateEvent && (method === "PUT" || method === "POST" || method === "PATCH")) {
      const session = requireSession(req, res);
      if (!session) return true;
      const body = await readJson(req);
      const accountId = decodeURIComponent(templateEvent[1] ?? "");
      const event = templateEvent[2] ?? "";
      const template = autoMessages.upsert(
        session.businessId,
        accountId,
        event,
        optStr(body.body, 2000),
        boolParam(body.enabled, true),
      );
      json(res, 200, {
        message: "Plantilla guardada",
        code: "success",
        status: 200,
        data: template,
      });
      return true;
    }

    if (path === "/api/v1/price-refs" && method === "GET") {
      const session = requireSession(req, res);
      if (!session) return true;
      json(res, 200, {
        message: "Referencias de precio",
        code: "success",
        status: 200,
        data: adsService.priceRefs(session.businessId),
      });
      return true;
    }

    if (path === "/api/v1/price-refs/refresh" && method === "POST") {
      const session = requireSession(req, res);
      if (!session) return true;
      const body = await readJson(req);
      json(res, 200, {
        message: "Referencias recalculadas",
        code: "success",
        status: 200,
        data: adsService.refreshPriceRefs(session.businessId, int(body.days, 7)),
      });
      return true;
    }

    const priceRef = PRICE_REF_PATTERN.exec(path);
    if (priceRef && (method === "PUT" || method === "POST")) {
      const session = requireSession(req, res);
      if (!session) return true;
      const body = await readJson(req);
      adsService.setPriceRef(
        session.businessId,
        priceRef[1] ?? "",
        priceRef[2] ?? "",
        body.price as string | number,
      );
      json(res, 200, { message: "Referencia guardada", code: "success", status: 200 });
      return true;
    }

    return false;
  } catch (error) {
    fail(res, error);
    return true;
  }
}
