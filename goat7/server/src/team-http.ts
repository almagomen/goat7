import type { IncomingMessage, ServerResponse } from "node:http";
import {
  adminAuthorized,
  changePassword,
  listSessions,
  revokeOtherSessions,
  revokeSessionById,
  verifySession,
} from "./auth.ts";
import type { SessionUser } from "./auth.ts";
import {
  TeamError,
  confirmTwoFactorEnrollment,
  createOperator,
  disableTwoFactor,
  listAudit,
  listOperators,
  regenerateRecoveryCodes,
  rotateOperatorPassword,
  securityView,
  startTwoFactorEnrollment,
  updateOperator,
} from "./team.ts";
import { notifyBusiness, notifyUser } from "./account.ts";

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
    if (total > MAX_BODY) throw new TeamError("body demasiado grande", "VALIDATION", 413);
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new TeamError("JSON inválido", "VALIDATION", 400);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new TeamError("body debe ser un objeto JSON", "VALIDATION", 400);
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

function requireManager(session: SessionUser, res: ServerResponse): boolean {
  if (session.role !== "owner" && session.role !== "admin") {
    json(res, 403, {
      error: { code: "FORBIDDEN", message: "sólo el dueño o un administrador pueden gestionar el equipo" },
    });
    return false;
  }
  return true;
}

function fail(res: ServerResponse, error: unknown): void {
  if (error instanceof TeamError) {
    json(res, error.status, { error: { code: error.code, message: error.message } });
    return;
  }
  json(res, 500, {
    error: { code: "TEAM_ERROR", message: error instanceof Error ? error.message : String(error) },
  });
}

function optString(value: unknown, max = 200): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  return value.trim().slice(0, max);
}

function bool(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (value === "true" || value === 1 || value === "1") return true;
  if (value === "false" || value === 0 || value === "0") return false;
  return undefined;
}

function sessionMeta(req: IncomingMessage): { ip: string | null; userAgent: string | null; label: string | null } {
  const forwarded = req.headers["x-forwarded-for"];
  const rawForwarded = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  const ip =
    (rawForwarded ? rawForwarded.split(",")[0]?.trim() ?? null : null) ??
    req.socket.remoteAddress ??
    null;
  const userAgent = typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : null;
  const label = userAgent
    ? userAgent.replace(/\s+/g, " ").trim().slice(0, 80)
    : null;
  return { ip, userAgent, label };
}

function ok(res: ServerResponse, message: string, data: unknown, status = 200): void {
  json(res, status, { message, code: "success", status, data });
}

async function userRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  url: URL,
): Promise<boolean> {
  if (path === "/api/v1/team/operators" && req.method === "GET") {
    const session = requireSession(req, res);
    if (!session) return true;
    if (!requireManager(session, res)) return true;
    ok(res, "Operadores", listOperators(session.businessId));
    return true;
  }

  if (path === "/api/v1/team/operators" && req.method === "POST") {
    const session = requireSession(req, res);
    if (!session) return true;
    if (!requireManager(session, res)) return true;
    const body = await readJson(req);
    const email = optString(body.email, 200);
    const password = typeof body.password === "string" ? body.password : "";
    const role = optString(body.role, 20) ?? "operator";
    if (!email || !password) {
      throw new TeamError("email y password son obligatorios", "VALIDATION", 422);
    }
    const operator = createOperator(session.businessId, session, { email, password, role });
    notifyBusiness(
      session.businessId,
      "security",
      "Operador creado",
      `${operator.email} ingresó como ${operator.role === "admin" ? "administrador" : "operador"}.`,
      { operatorId: operator.id },
    );
    ok(res, "Operador creado", operator, 201);
    return true;
  }

  const operatorMatch = path.match(/^\/api\/v1\/team\/operators\/([^/]+)$/);
  if (operatorMatch && req.method === "PATCH") {
    const session = requireSession(req, res);
    if (!session) return true;
    if (!requireManager(session, res)) return true;
    const body = await readJson(req);
    const role = optString(body.role, 20) ?? undefined;
    const active = bool(body.active);
    const password = typeof body.password === "string" ? body.password : undefined;
    const operator = updateOperator(session.businessId, session, decodeURIComponent(operatorMatch[1] ?? ""), {
      role,
      active,
      password,
    });
    notifyBusiness(
      session.businessId,
      "security",
      "Operador actualizado",
      `${operator.email}: rol ${operator.role}, ${operator.active ? "activo" : "desactivado"}.`,
      { operatorId: operator.id, role: operator.role, active: operator.active },
    );
    ok(res, "Operador actualizado", operator);
    return true;
  }

  const resetMatch = path.match(/^\/api\/v1\/team\/operators\/([^/]+)\/reset-password$/);
  if (resetMatch && req.method === "POST") {
    const session = requireSession(req, res);
    if (!session) return true;
    if (!requireManager(session, res)) return true;
    const rotated = rotateOperatorPassword(
      session.businessId,
      session,
      decodeURIComponent(resetMatch[1] ?? ""),
    );
    notifyBusiness(
      session.businessId,
      "security",
      "Contraseña restablecida",
      "Se generó una clave temporal para un operador.",
      { operatorId: decodeURIComponent(resetMatch[1] ?? "") },
    );
    ok(res, "Contraseña restablecida", rotated);
    return true;
  }

  if (path === "/api/v1/team/sessions" && req.method === "GET") {
    const session = requireSession(req, res);
    if (!session) return true;
    ok(res, "Sesiones", listSessions(session.userId, bearer(req)));
    return true;
  }

  const sessionMatch = path.match(/^\/api\/v1\/team\/sessions\/([^/]+)$/);
  if (sessionMatch && req.method === "DELETE") {
    const session = requireSession(req, res);
    if (!session) return true;
    const id = decodeURIComponent(sessionMatch[1] ?? "");
    if (id === session.sessionId) {
      throw new TeamError("no podés cerrar la sesión actual desde acá", "VALIDATION", 422);
    }
    if (!revokeSessionById(session.userId, id)) {
      throw new TeamError("sesión inexistente", "NOT_FOUND", 404);
    }
    ok(res, "Sesión cerrada", { revoked: true });
    return true;
  }

  if (path === "/api/v1/team/sessions/revoke-others" && req.method === "POST") {
    const session = requireSession(req, res);
    if (!session) return true;
    const revoked = revokeOtherSessions(session.userId, bearer(req));
    ok(res, "Sesiones cerradas", { revoked });
    return true;
  }

  if (path === "/api/v1/team/security" && req.method === "GET") {
    const session = requireSession(req, res);
    if (!session) return true;
    ok(res, "Seguridad", securityView(session.userId));
    return true;
  }

  if (path === "/api/v1/team/security/2fa/setup" && req.method === "POST") {
    const session = requireSession(req, res);
    if (!session) return true;
    const enrollment = startTwoFactorEnrollment(session.userId, session.email);
    ok(res, "Configuración 2FA iniciada", enrollment);
    return true;
  }

  if (path === "/api/v1/team/security/2fa/confirm" && req.method === "POST") {
    const session = requireSession(req, res);
    if (!session) return true;
    const body = await readJson(req);
    const code = optString(body.code, 20);
    if (!code) throw new TeamError("falta el código", "VALIDATION", 422);
    const result = confirmTwoFactorEnrollment(session.userId, session.email, code);
    notifyUser(session.userId, "security", "2FA activado", "La verificación en dos pasos quedó activa.", {});
    ok(res, "2FA activado", result);
    return true;
  }

  if (path === "/api/v1/team/security/2fa/disable" && req.method === "POST") {
    const session = requireSession(req, res);
    if (!session) return true;
    const body = await readJson(req);
    const password = typeof body.password === "string" ? body.password : "";
    const code = optString(body.code, 20);
    if (!password || !code) {
      throw new TeamError("password y code son obligatorios", "VALIDATION", 422);
    }
    disableTwoFactor(session.userId, session.email, password, code);
    notifyUser(session.userId, "security", "2FA desactivado", "La verificación en dos pasos quedó inactiva.", {});
    ok(res, "2FA desactivado", securityView(session.userId));
    return true;
  }

  if (path === "/api/v1/team/security/recovery-codes" && req.method === "POST") {
    const session = requireSession(req, res);
    if (!session) return true;
    const body = await readJson(req);
    const password = typeof body.password === "string" ? body.password : "";
    if (!password) throw new TeamError("falta la contraseña", "VALIDATION", 422);
    const codes = regenerateRecoveryCodes(session.userId, session.email, password);
    notifyUser(session.userId, "security", "Códigos de recuperación", "Se regeneraron los códigos de recuperación.", {});
    ok(res, "Códigos de recuperación", { recoveryCodes: codes });
    return true;
  }

  if (path === "/api/v1/users/me/password" && req.method === "POST") {
    const session = requireSession(req, res);
    if (!session) return true;
    const body = await readJson(req);
    const current = typeof body.currentPassword === "string" ? body.currentPassword : "";
    const next = typeof body.newPassword === "string" ? body.newPassword : "";
    if (next.length < 8) {
      throw new TeamError("la contraseña nueva necesita 8 caracteres", "VALIDATION", 422);
    }
    if (!changePassword(session.userId, current, next)) {
      throw new TeamError("contraseña actual incorrecta", "INVALID_PASSWORD", 401);
    }
    const revoked = revokeOtherSessions(session.userId, bearer(req));
    notifyUser(session.userId, "security", "Contraseña actualizada", "Se cerraron las demás sesiones.", {
      revoked,
    });
    ok(res, "Contraseña actualizada", { revokedSessions: revoked });
    return true;
  }

  if (path === "/api/v1/team/audit" && req.method === "GET") {
    const session = requireSession(req, res);
    if (!session) return true;
    if (!requireManager(session, res)) return true;
    const limit = Number(url.searchParams.get("limit") ?? 50);
    ok(
      res,
      "Auditoría",
      listAudit(session.businessId, {
        limit: Number.isFinite(limit) ? limit : 50,
        action: url.searchParams.get("action"),
        actor: url.searchParams.get("actor"),
      }),
    );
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
  if (path !== "/admin/audit") return false;
  if (!adminAuthorized(req.headers.authorization)) {
    json(res, 401, { error: { code: "UNAUTHORIZED", message: "token admin inválido" } });
    return true;
  }
  if (req.method !== "GET") return false;
  const limit = Number(url.searchParams.get("limit") ?? 100);
  json(res, 200, {
    audit: listAudit(url.searchParams.get("businessId"), {
      limit: Number.isFinite(limit) ? limit : 100,
      action: url.searchParams.get("action"),
      actor: url.searchParams.get("actor"),
    }),
  });
  return true;
}

export async function handleTeam(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): Promise<boolean> {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (await userRoutes(req, res, path, url)) return true;
    if (await adminRoutes(req, res, path, url)) return true;
    return false;
  } catch (error) {
    fail(res, error);
    return true;
  }
}

export { sessionMeta };
