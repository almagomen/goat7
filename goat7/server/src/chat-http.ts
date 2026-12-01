import type { IncomingMessage, ServerResponse } from "node:http";
import { verifyAccess, verifySession } from "./auth.ts";
import { config } from "./config.ts";
import { one } from "./db.ts";
import { ChatError, chatService } from "./chat.ts";
import { OrderActionError, orderActions, type OrderActionKind } from "./order-actions.ts";

const MAX_BODY = 6 * 1024 * 1024;

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "authorization, content-type",
    "access-control-allow-methods": "GET, POST, OPTIONS",
  });
  res.end(payload);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY) throw new ChatError("body demasiado grande", "BODY_TOO_LARGE", 413);
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readBody(req);
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ChatError("body debe ser un objeto JSON", "BAD_BODY", 400);
  }
  return parsed as Record<string, unknown>;
}

function bearer(req: IncomingMessage): string {
  const raw = req.headers.authorization;
  if (!raw) return "";
  return raw.startsWith("Bearer ") ? raw.slice(7) : raw;
}

function str(value: unknown, field: string, max = 4000): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ChatError(`campo ${field} requerido`, "MISSING_FIELDS", 422);
  }
  return value.trim().slice(0, max);
}

function optStr(value: unknown, max = 4000): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  return value.trim().slice(0, max);
}

function inboundType(value: unknown): "TEXT" | "IMAGE" | "FILE" | "SYSTEM" {
  const raw = typeof value === "string" ? value.trim().toUpperCase() : "TEXT";
  if (raw === "IMAGE" || raw === "FILE" || raw === "SYSTEM") return raw;
  return "TEXT";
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
  if (error instanceof ChatError) {
    json(res, error.status, { error: { code: error.code, message: error.message } });
    return;
  }
  if (error instanceof OrderActionError) {
    json(res, error.status, { error: { code: error.code, message: error.message } });
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  json(res, 400, { error: { code: "BAD_REQUEST", message } });
}

function requireAccount(businessId: string, accountId: string): void {
  const row = one<{ id: string }>(
    "SELECT id FROM binance_accounts WHERE business_id = ? AND id = ?",
    businessId,
    accountId,
  );
  if (!row) throw new ChatError("cuenta inexistente", "ACCOUNT_NOT_FOUND", 404);
}

const ACTION_PATTERN = /^\/api\/v1\/binance-accounts\/([^/]+)\/orders\/([^/]+)\/(mark-as-paid|release-asset|cancel|can-release|can-cancel)$/;

function ownsPath(path: string): boolean {
  return (
    path.startsWith("/api/v1/chats/") ||
    path === "/api/v1/order-actions" ||
    path.startsWith("/api/v1/order-actions/") ||
    path.startsWith("/api/v1/agent/chat/") ||
    path.startsWith("/api/v1/agent/order-actions/") ||
    ACTION_PATTERN.test(path)
  );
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

function bridgeTokenOk(req: IncomingMessage): boolean {
  if (!config.chatBridgeToken) return false;
  const header = req.headers["x-bridge-token"];
  return typeof header === "string" && header === config.chatBridgeToken;
}

export async function handleChat(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): Promise<boolean> {
  if (!ownsPath(path)) return false;
  const method = req.method ?? "GET";

  try {
    if (path === "/api/v1/agent/chat/pending" && method === "GET") {
      const agent = requireAgent(req, res);
      if (!agent) return true;
      const url = new URL(req.url ?? "/", "http://localhost");
      const limit = Number(url.searchParams.get("limit") ?? 5);
      json(res, 200, {
        message: "Cola de chat",
        code: "success",
        status: 200,
        data: chatService.pendingForAgent(agent.businessId, Number.isFinite(limit) ? limit : 5),
      });
      return true;
    }

    const agentChatResult = /^\/api\/v1\/agent\/chat\/([^/]+)\/result$/.exec(path);
    if (agentChatResult && method === "POST") {
      const agent = requireAgent(req, res);
      if (!agent) return true;
      const body = await readJson(req);
      const status = String(body.status ?? "");
      if (!["sent", "unconfirmed", "failed"].includes(status)) {
        throw new ChatError("status inválido", "BAD_STATUS", 422);
      }
      chatService.applyAgentResult(agent.businessId, decodeURIComponent(agentChatResult[1] ?? ""), {
        status: status as "sent" | "unconfirmed" | "failed",
        externalId: optStr(body.externalId ?? body.external_id, 200),
        error: optStr(body.error, 500),
        permanent: body.permanent === true,
      });
      json(res, 200, { message: "Resultado aplicado", code: "success", status: 200 });
      return true;
    }

    if (path === "/api/v1/agent/order-actions/pending" && method === "GET") {
      const agent = requireAgent(req, res);
      if (!agent) return true;
      const url = new URL(req.url ?? "/", "http://localhost");
      const limit = Number(url.searchParams.get("limit") ?? 20);
      json(res, 200, {
        message: "Acciones pendientes",
        code: "success",
        status: 200,
        data: orderActions.pendingForAgent(agent.businessId, Number.isFinite(limit) ? limit : 20),
      });
      return true;
    }

    const agentActionResult = /^\/api\/v1\/agent\/order-actions\/([^/]+)\/result$/.exec(path);
    if (agentActionResult && method === "POST") {
      const agent = requireAgent(req, res);
      if (!agent) return true;
      const body = await readJson(req);
      orderActions.applyAgentResult(
        agent.businessId,
        decodeURIComponent(agentActionResult[1] ?? ""),
        {
          ok: body.ok === true,
          error: optStr(body.error, 500),
          permanent: body.permanent === true,
        },
        agent.email,
      );
      json(res, 200, { message: "Resultado aplicado", code: "success", status: 200 });
      return true;
    }

    if (path === "/api/v1/chats/inbound" && method === "POST") {
      const body = await readJson(req);
      const accountId = str(body.accountId ?? body.account_id, "accountId", 120);
      const orderNumber = str(body.orderNumber ?? body.order_number, "orderNumber", 120);
      const account = one<{ id: string; business_id: string }>(
        "SELECT id, business_id FROM binance_accounts WHERE id = ?",
        accountId,
      );
      if (!account) throw new ChatError("cuenta inexistente", "ACCOUNT_NOT_FOUND", 404);

      let allowed = bridgeTokenOk(req);
      if (!allowed) {
        const session = verifySession(bearer(req));
        allowed = Boolean(session && session.businessId === account.business_id);
      }
      if (!allowed) {
        json(res, 401, { error: { code: "UNAUTHORIZED", message: "origen no autorizado" } });
        return true;
      }

      const content = optStr(body.content, 4000) ?? "";
      const messageType = inboundType(body.messageType ?? body.message_type);
      if (!content && messageType === "TEXT") {
        throw new ChatError("content requerido", "MISSING_FIELDS", 422);
      }

      const message = chatService.receive({
        businessId: account.business_id,
        accountId,
        orderNumber,
        content,
        externalId: optStr(body.externalId ?? body.external_id, 200),
        messageType,
        sender: "counterpart",
        createdAt: optStr(body.createdAt ?? body.created_at, 40) ?? undefined,
      });
      json(res, 200, {
        message: message ? "Mensaje recibido" : "Duplicado",
        code: "success",
        status: 200,
        data: message,
      });
      return true;
    }

    const session = requireSession(req, res);
    if (!session) return true;

    if (path === "/api/v1/chats/threads" && method === "GET") {
      const url = new URL(req.url ?? "/", "http://localhost");
      const accountId = url.searchParams.get("accountId");
      json(res, 200, {
        message: "Hilos",
        code: "success",
        status: 200,
        data: chatService.threads(session.businessId, accountId),
      });
      return true;
    }

    if (path === "/api/v1/chats/unread" && method === "GET") {
      json(res, 200, {
        message: "No leídos",
        code: "success",
        status: 200,
        data: { unread: chatService.unreadTotal(session.businessId) },
      });
      return true;
    }

    const threadMatch = /^\/api\/v1\/chats\/threads\/([^/]+)\/([^/]+)\/(messages|image|read)$/.exec(path);
    if (threadMatch) {
      const accountId = decodeURIComponent(threadMatch[1] ?? "");
      const orderNumber = decodeURIComponent(threadMatch[2] ?? "");
      const action = threadMatch[3] ?? "";
      requireAccount(session.businessId, accountId);

      if (action === "messages" && method === "GET") {
        json(res, 200, {
          message: "Mensajes",
          code: "success",
          status: 200,
          data: chatService.messages(session.businessId, accountId, orderNumber),
        });
        return true;
      }

      if (action === "messages" && method === "POST") {
        const body = await readJson(req);
        const message = chatService.enqueue({
          businessId: session.businessId,
          accountId,
          orderNumber,
          content: str(body.content, "content"),
        });
        json(res, 200, { message: "Mensaje en cola", code: "success", status: 200, data: message });
        return true;
      }

      if (action === "image" && method === "POST") {
        const body = await readJson(req);
        const image = str(body.imageBase64 ?? body.image_data, "imageBase64", MAX_BODY);
        const message = chatService.enqueue({
          businessId: session.businessId,
          accountId,
          orderNumber,
          content: optStr(body.content) ?? "",
          messageType: "IMAGE",
          imageBase64: image,
        });
        json(res, 200, { message: "Imagen en cola", code: "success", status: 200, data: message });
        return true;
      }

      if (action === "read" && method === "POST") {
        chatService.markRead(session.businessId, accountId, orderNumber);
        json(res, 200, { message: "Hilo marcado", code: "success", status: 200 });
        return true;
      }
    }

    const viewersMatch = /^\/api\/v1\/chats\/viewers\/([^/]+)$/.exec(path);
    if (viewersMatch && method === "GET") {
      const accountId = decodeURIComponent(viewersMatch[1] ?? "");
      json(res, 200, {
        message: "Hilos con actividad",
        code: "success",
        status: 200,
        data: chatService.viewers(session.businessId, accountId),
      });
      return true;
    }

    if (path === "/api/v1/chats/flush" && method === "POST") {
      const sent = await chatService.flush(session.businessId);
      json(res, 200, {
        message: "Cola procesada",
        code: "success",
        status: 200,
        data: { sent, pending: chatService.pendingCount(session.businessId) },
      });
      return true;
    }

    const actionMatch = ACTION_PATTERN.exec(path);
    if (actionMatch) {
      const accountId = decodeURIComponent(actionMatch[1] ?? "");
      const orderNumber = decodeURIComponent(actionMatch[2] ?? "");
      const verb = actionMatch[3] ?? "";
      requireAccount(session.businessId, accountId);

      if (verb === "can-release" && method === "GET") {
        json(res, 200, {
          message: "Verificación",
          code: "success",
          status: 200,
          data: orderActions.canRelease(session.businessId, accountId, orderNumber),
        });
        return true;
      }
      if (verb === "can-cancel" && method === "GET") {
        json(res, 200, {
          message: "Verificación",
          code: "success",
          status: 200,
          data: orderActions.canCancel(session.businessId, accountId, orderNumber),
        });
        return true;
      }
      if (verb === "mark-as-paid" && method === "POST") {
        const outcome = await orderActions.request(
          session.businessId,
          accountId,
          orderNumber,
          "mark_paid",
          {},
          session.email,
        );
        json(res, outcome.queued ? 202 : 200, {
          message: outcome.ok ? "Orden marcada como pagada" : "Acción en cola",
          code: outcome.ok ? "success" : outcome.code ?? "QUEUED",
          status: outcome.queued ? 202 : 200,
          data: outcome,
        });
        return true;
      }
      if (verb === "release-asset" && method === "POST") {
        const outcome = await orderActions.request(
          session.businessId,
          accountId,
          orderNumber,
          "release_asset",
          {},
          session.email,
        );
        json(res, outcome.queued ? 202 : 200, {
          message: outcome.ok ? "Activos liberados" : "Acción en cola",
          code: outcome.ok ? "success" : outcome.code ?? "QUEUED",
          status: outcome.queued ? 202 : 200,
          data: outcome,
        });
        return true;
      }
      if (verb === "cancel" && method === "POST") {
        const body = await readJson(req);
        const payload = {
          orderCancelReasonCode: optStr(body.orderCancelReasonCode, 60) ?? "OTHER",
          orderCancelAdditionalInfo: optStr(body.orderCancelAdditionalInfo, 300),
        };
        const outcome = await orderActions.request(
          session.businessId,
          accountId,
          orderNumber,
          "cancel",
          payload,
          session.email,
        );
        json(res, outcome.queued ? 202 : 200, {
          message: outcome.ok ? "Orden cancelada" : "Acción en cola",
          code: outcome.ok ? "success" : outcome.code ?? "QUEUED",
          status: outcome.queued ? 202 : 200,
          data: outcome,
        });
        return true;
      }
    }

    if (path === "/api/v1/order-actions" && method === "GET") {
      json(res, 200, {
        message: "Acciones pendientes",
        code: "success",
        status: 200,
        data: orderActions.pending(session.businessId),
      });
      return true;
    }

    const completeMatch = /^\/api\/v1\/order-actions\/([^/]+)\/complete$/.exec(path);
    if (completeMatch && method === "POST") {
      orderActions.complete(session.businessId, decodeURIComponent(completeMatch[1] ?? ""), session.email);
      json(res, 200, { message: "Acción completada", code: "success", status: 200 });
      return true;
    }

    const retryMatch = /^\/api\/v1\/order-actions\/([^/]+)\/retry$/.exec(path);
    if (retryMatch && method === "POST") {
      orderActions.retry(session.businessId, decodeURIComponent(retryMatch[1] ?? ""));
      json(res, 200, { message: "Acción reencolada", code: "success", status: 200 });
      return true;
    }

    return false;
  } catch (error) {
    fail(res, error);
    return true;
  }
}

export type { OrderActionKind };
