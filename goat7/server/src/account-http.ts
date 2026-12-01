import type { IncomingMessage, ServerResponse } from "node:http";
import { createReadStream } from "node:fs";
import { adminAuthorized, verifySession } from "./auth.ts";
import type { SessionUser } from "./auth.ts";
import {
  AccountError,
  changeEmail,
  kycDocument,
  kycOverview,
  listKycForAdmin,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  notificationPreferences,
  profileView,
  reviewKyc,
  submitKyc,
  unreadNotificationCount,
  updateNotificationPreferences,
  updateProfile,
} from "./account.ts";
import { dispatchDeliveries, outboxForAdmin, outboxSummary, pendingDeliveries } from "./delivery.ts";

const MAX_BODY = 500_000;

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > MAX_BODY) throw new AccountError("body demasiado grande", "VALIDATION", 413);
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AccountError("JSON inválido", "VALIDATION", 400);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new AccountError("body debe ser un objeto JSON", "VALIDATION", 400);
  }
  return parsed as Record<string, unknown>;
}

function bearer(req: IncomingMessage): string {
  const raw = req.headers.authorization;
  if (!raw) return "";
  return raw.startsWith("Bearer ") ? raw.slice(7) : raw;
}

function requireSession(req: IncomingMessage, res: ServerResponse): SessionUser | null {
  const session = verifySession(bearer(req));
  if (!session) {
    json(res, 401, { error: { code: "UNAUTHORIZED", message: "sesión inválida" } });
    return null;
  }
  return session;
}

function ok(res: ServerResponse, message: string, data: unknown, status = 200): void {
  json(res, status, { message, code: "success", status, data });
}

function fail(res: ServerResponse, error: unknown): void {
  if (error instanceof AccountError) {
    json(res, error.status, { error: { code: error.code, message: error.message } });
    return;
  }
  json(res, 500, {
    error: { code: "ACCOUNT_ERROR", message: error instanceof Error ? error.message : String(error) },
  });
}

async function userRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  url: URL,
): Promise<boolean> {
  if (path === "/api/v1/profile" && req.method === "GET") {
    const session = requireSession(req, res);
    if (!session) return true;
    ok(res, "Perfil", profileView(session.userId));
    return true;
  }

  if (path === "/api/v1/profile" && req.method === "PATCH") {
    const session = requireSession(req, res);
    if (!session) return true;
    const body = await readJson(req);
    ok(res, "Perfil actualizado", updateProfile(session.userId, session, body));
    return true;
  }

  if (path === "/api/v1/profile/email" && req.method === "POST") {
    const session = requireSession(req, res);
    if (!session) return true;
    const body = await readJson(req);
    ok(res, "Email actualizado", changeEmail(session.userId, session, body));
    return true;
  }

  if (path === "/api/v1/notifications/unread-count" && req.method === "GET") {
    const session = requireSession(req, res);
    if (!session) return true;
    ok(res, "No leídas", { unreadCount: unreadNotificationCount(session.userId) });
    return true;
  }

  if (path === "/api/v1/notifications/preferences" && req.method === "GET") {
    const session = requireSession(req, res);
    if (!session) return true;
    ok(res, "Preferencias", notificationPreferences(session.userId));
    return true;
  }

  if (path === "/api/v1/notifications/preferences" && req.method === "PUT") {
    const session = requireSession(req, res);
    if (!session) return true;
    const body = await readJson(req);
    ok(res, "Preferencias actualizadas", updateNotificationPreferences(session.userId, session, body));
    return true;
  }

  if (path === "/api/v1/notifications/read-all" && req.method === "POST") {
    const session = requireSession(req, res);
    if (!session) return true;
    await readJson(req);
    ok(res, "Notificaciones leídas", { read: markAllNotificationsRead(session.userId) });
    return true;
  }

  if (path === "/api/v1/notifications" && req.method === "GET") {
    const session = requireSession(req, res);
    if (!session) return true;
    const page = Number(url.searchParams.get("page") ?? 1);
    const limit = Number(url.searchParams.get("limit") ?? 20);
    const unreadOnly = url.searchParams.get("unread") === "1";
    ok(
      res,
      "Notificaciones",
      listNotifications(session.userId, {
        page: Number.isFinite(page) ? page : 1,
        limit: Number.isFinite(limit) ? limit : 20,
        unreadOnly,
      }),
    );
    return true;
  }

  const notificationRead = path.match(/^\/api\/v1\/notifications\/([^/]+)\/read$/);
  if (notificationRead && req.method === "POST") {
    const session = requireSession(req, res);
    if (!session) return true;
    await readJson(req);
    const id = decodeURIComponent(notificationRead[1] ?? "");
    if (!markNotificationRead(session.userId, id)) {
      throw new AccountError("notificación inexistente", "NOT_FOUND", 404);
    }
    ok(res, "Notificación leída", { unreadCount: unreadNotificationCount(session.userId) });
    return true;
  }

  if (path === "/api/v1/kyc" && req.method === "GET") {
    const session = requireSession(req, res);
    if (!session) return true;
    ok(res, "KYC", kycOverview(session.businessId));
    return true;
  }

  if (path === "/api/v1/kyc/submissions" && req.method === "POST") {
    const session = requireSession(req, res);
    if (!session) return true;
    const body = await readJson(req);
    ok(res, "KYC enviado", submitKyc(session.businessId, session, body), 201);
    return true;
  }

  return false;
}

async function adminRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  url: URL,
): Promise<boolean> {
  if (!path.startsWith("/admin/kyc") && !path.startsWith("/admin/notifications")) return false;
  if (!adminAuthorized(req.headers.authorization)) {
    json(res, 401, { error: { code: "UNAUTHORIZED", message: "token admin inválido" } });
    return true;
  }

  if (path === "/admin/notifications/outbox" && req.method === "GET") {
    const limit = Number(url.searchParams.get("limit") ?? 100);
    json(res, 200, {
      outbox: outboxForAdmin({
        status: url.searchParams.get("status"),
        channel: url.searchParams.get("channel"),
        userId: url.searchParams.get("userId"),
        limit: Number.isFinite(limit) ? limit : 100,
      }),
      summary: outboxSummary(),
      pending: pendingDeliveries(),
    });
    return true;
  }

  if (path === "/admin/notifications/dispatch" && req.method === "POST") {
    const result = await dispatchDeliveries(50);
    json(res, 200, { dispatch: result, pending: pendingDeliveries() });
    return true;
  }

  if (path === "/admin/kyc" && req.method === "GET") {
    const limit = Number(url.searchParams.get("limit") ?? 100);
    json(res, 200, {
      kyc: listKycForAdmin({
        status: url.searchParams.get("status"),
        businessId: url.searchParams.get("businessId"),
        limit: Number.isFinite(limit) ? limit : 100,
      }),
    });
    return true;
  }

  const documentMatch = path.match(/^\/admin\/kyc\/([^/]+)\/document$/);
  if (documentMatch && req.method === "GET") {
    const doc = kycDocument(decodeURIComponent(documentMatch[1] ?? ""));
    if (!doc) {
      json(res, 404, { error: { code: "NOT_FOUND", message: "documento inexistente" } });
      return true;
    }
    const safeName = doc.name.replace(/["\\\r\n]/g, "_").replace(/[^\x20-\x7e]/g, "_");
    res.writeHead(200, {
      "content-type": doc.mime,
      "content-length": doc.size,
      "content-disposition": `attachment; filename="${safeName}"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    createReadStream(doc.path).pipe(res);
    return true;
  }

  const reviewMatch = path.match(/^\/admin\/kyc\/([^/]+)\/review$/);
  if (reviewMatch && req.method === "POST") {
    const body = await readJson(req);
    const status = typeof body.status === "string" ? body.status : "";
    const notes = typeof body.notes === "string" ? body.notes : "";
    json(res, 200, {
      kyc: reviewKyc("admin", decodeURIComponent(reviewMatch[1] ?? ""), status, notes),
    });
    return true;
  }

  return false;
}

export async function handleAccount(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  url: URL,
): Promise<boolean> {
  try {
    if (await userRoutes(req, res, path, url)) return true;
    if (await adminRoutes(req, res, path, url)) return true;
    return false;
  } catch (error) {
    fail(res, error);
    return true;
  }
}
