import { randomBytes } from "node:crypto";
import {
  consumeRecoveryCode,
  generateRecoveryCodes,
  hashPassword,
  recoveryCodesLeft,
  revokeAllSessions,
  verifyPassword,
} from "./auth.ts";
import type { SessionUser } from "./auth.ts";
import { all, audit, json, newId, nowIso, one, run } from "./db.ts";
import { checkEntitlement } from "./subscriptions.ts";
import { generateTotpSecret, verifyTotp } from "./totp.ts";

export class TeamError extends Error {
  code: string;
  status: number;

  constructor(message: string, code = "TEAM_ERROR", status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export interface OperatorRow {
  id: string;
  business_id: string;
  email: string;
  role: string;
  active: number;
  must_change_password: number;
  totp_secret: string | null;
  totp_pending_secret: string | null;
  totp_pending_expires: string | null;
  recovery_codes: string;
  disabled_at: string | null;
  created_at: string;
}

export interface OperatorView {
  id: string;
  email: string;
  role: string;
  active: boolean;
  mustChangePassword: boolean;
  twoFactor: boolean;
  disabledAt: string | null;
  createdAt: string;
}

const OPERATOR_ROLES = new Set(["admin", "operator"]);

function requireManager(actor: SessionUser): void {
  if (actor.role !== "owner" && actor.role !== "admin") {
    throw new TeamError("sólo el dueño o un administrador pueden gestionar operadores", "FORBIDDEN", 403);
  }
}

export function operatorView(row: OperatorRow): OperatorView {
  return {
    id: row.id,
    email: row.email,
    role: row.role,
    active: row.active === 1,
    mustChangePassword: row.must_change_password === 1,
    twoFactor: Boolean(row.totp_secret),
    disabledAt: row.disabled_at,
    createdAt: row.created_at,
  };
}

export function listOperators(businessId: string): OperatorView[] {
  return all<OperatorRow>(
    `SELECT id, business_id, email, role, active, must_change_password, totp_secret,
            totp_pending_secret, totp_pending_expires, recovery_codes, disabled_at, created_at
       FROM users
      WHERE business_id = ?
      ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, created_at`,
    businessId,
  ).map(operatorView);
}

function activeOperators(businessId: string): number {
  const row = one<{ n: number }>(
    "SELECT COUNT(*) AS n FROM users WHERE business_id = ? AND role <> 'owner' AND active = 1",
    businessId,
  );
  return row?.n ?? 0;
}

function assertOperatorQuota(businessId: string, delta: number): void {
  if (delta <= 0) return;
  const allowed = checkEntitlement(businessId, "operators");
  if (!allowed.ok) {
    throw new TeamError(allowed.message, allowed.code, 403);
  }
}

export function createOperator(
  businessId: string,
  actor: SessionUser,
  input: { email: string; password: string; role?: string },
): OperatorView {
  requireManager(actor);
  const email = input.email.trim().toLowerCase();
  const role = (input.role ?? "operator").trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    throw new TeamError("email inválido", "VALIDATION", 422);
  }
  if (input.password.length < 8) {
    throw new TeamError("la contraseña necesita 8 caracteres", "VALIDATION", 422);
  }
  if (!OPERATOR_ROLES.has(role)) {
    throw new TeamError("rol inválido: usá admin u operator", "VALIDATION", 422);
  }
  if (role === "admin" && actor.role !== "owner") {
    throw new TeamError("sólo el dueño puede crear administradores", "FORBIDDEN", 403);
  }
  const existing = one<{ id: string }>("SELECT id FROM users WHERE email = ?", email);
  if (existing) throw new TeamError("email ya registrado", "EMAIL_TAKEN", 409);
  assertOperatorQuota(businessId, 1);
  const id = newId("usr");
  run(
    `INSERT INTO users
       (id, business_id, email, password_hash, role, totp_secret, created_at,
        active, must_change_password)
     VALUES (?, ?, ?, ?, ?, NULL, ?, 1, 1)`,
    id,
    businessId,
    email,
    hashPassword(input.password),
    role,
    nowIso(),
  );
  audit("team.operator.create", { id, email, role }, businessId, actor.email);
  const row = one<OperatorRow>("SELECT * FROM users WHERE id = ?", id);
  if (!row) throw new TeamError("no se pudo crear el operador", "INTERNAL", 500);
  return operatorView(row);
}

export function updateOperator(
  businessId: string,
  actor: SessionUser,
  operatorId: string,
  patch: { role?: string; active?: boolean; password?: string },
): OperatorView {
  requireManager(actor);
  const row = one<OperatorRow>("SELECT * FROM users WHERE id = ? AND business_id = ?", operatorId, businessId);
  if (!row) throw new TeamError("operador inexistente", "NOT_FOUND", 404);
  if (row.role === "owner") {
    throw new TeamError("el dueño no se modifica desde operadores", "FORBIDDEN", 403);
  }
  if (row.id === actor.userId) {
    throw new TeamError("no podés modificar tu propia cuenta desde acá", "FORBIDDEN", 403);
  }
  if (row.role === "admin" && actor.role !== "owner") {
    throw new TeamError("sólo el dueño puede modificar administradores", "FORBIDDEN", 403);
  }

  if (patch.role !== undefined) {
    const role = patch.role.trim().toLowerCase();
    if (!OPERATOR_ROLES.has(role)) {
      throw new TeamError("rol inválido: usá admin u operator", "VALIDATION", 422);
    }
    if (role === "admin" && actor.role !== "owner") {
      throw new TeamError("sólo el dueño puede nombrar administradores", "FORBIDDEN", 403);
    }
    if (role !== row.role) {
      run("UPDATE users SET role = ? WHERE id = ?", role, row.id);
      audit("team.operator.role", { id: row.id, from: row.role, to: role }, businessId, actor.email);
    }
  }

  if (patch.active !== undefined) {
    const activate = patch.active;
    if (activate === (row.active === 1)) {
      // sin cambios
    } else if (activate) {
      assertOperatorQuota(businessId, 1);
      run("UPDATE users SET active = 1, disabled_at = NULL WHERE id = ?", row.id);
      audit("team.operator.enable", { id: row.id, email: row.email }, businessId, actor.email);
    } else {
      run("UPDATE users SET active = 0, disabled_at = ? WHERE id = ?", nowIso(), row.id);
      revokeAllSessions(row.id);
      audit("team.operator.disable", { id: row.id, email: row.email }, businessId, actor.email);
    }
  }

  if (patch.password !== undefined) {
    if (patch.password.length < 8) {
      throw new TeamError("la contraseña necesita 8 caracteres", "VALIDATION", 422);
    }
    run(
      "UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?",
      hashPassword(patch.password),
      row.id,
    );
    revokeAllSessions(row.id);
    audit("team.operator.password", { id: row.id, email: row.email }, businessId, actor.email);
  }

  const fresh = one<OperatorRow>("SELECT * FROM users WHERE id = ?", row.id);
  if (!fresh) throw new TeamError("operador inexistente", "NOT_FOUND", 404);
  return operatorView(fresh);
}

export interface SecurityView {
  twoFactor: boolean;
  recoveryCodesLeft: number;
  mustChangePassword: boolean;
  pendingSetup: boolean;
  activeSessions: number;
}

export function securityView(userId: string): SecurityView {
  const row = one<{
    totp_secret: string | null;
    totp_pending_secret: string | null;
    totp_pending_expires: string | null;
    must_change_password: number;
  }>(
    "SELECT totp_secret, totp_pending_secret, totp_pending_expires, must_change_password FROM users WHERE id = ?",
    userId,
  );
  const sessions = one<{ n: number }>(
    "SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND expires_at > ?",
    userId,
    nowIso(),
  );
  const pending = Boolean(
    row?.totp_pending_secret
      ? row.totp_pending_expires && row.totp_pending_expires > nowIso()
      : false,
  );
  return {
    twoFactor: Boolean(row?.totp_secret),
    recoveryCodesLeft: recoveryCodesLeft(userId),
    mustChangePassword: row?.must_change_password === 1,
    pendingSetup: pending,
    activeSessions: sessions?.n ?? 0,
  };
}

export interface EnrollmentView {
  secret: string;
  otpauth: string;
  expiresAt: string;
}

export function startTwoFactorEnrollment(userId: string, email: string): EnrollmentView {
  const row = one<{ totp_secret: string | null; business_id: string }>(
    "SELECT totp_secret, business_id FROM users WHERE id = ?",
    userId,
  );
  if (!row) throw new TeamError("usuario inexistente", "NOT_FOUND", 404);
  if (row.totp_secret) {
    throw new TeamError("2FA ya está activo; desactivalo antes de reconfigurar", "TWO_FACTOR_ENABLED", 409);
  }
  const secret = generateTotpSecret();
  const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
  run(
    "UPDATE users SET totp_pending_secret = ?, totp_pending_expires = ? WHERE id = ?",
    secret,
    expiresAt,
    userId,
  );
  const otpauth = `otpauth://totp/GOAT7:${encodeURIComponent(email)}?secret=${secret}&issuer=GOAT7&digits=6&period=30`;
  audit("security.2fa.setup", {}, row.business_id, email);
  return { secret, otpauth, expiresAt };
}

export interface EnrollmentResult {
  recoveryCodes: string[];
}

export function confirmTwoFactorEnrollment(userId: string, email: string, code: string): EnrollmentResult {
  const row = one<{
    totp_pending_secret: string | null;
    totp_pending_expires: string | null;
    business_id: string;
  }>(
    "SELECT totp_pending_secret, totp_pending_expires, business_id FROM users WHERE id = ?",
    userId,
  );
  if (!row?.totp_pending_secret || !row.totp_pending_expires) {
    throw new TeamError("no hay una configuración 2FA pendiente", "NO_PENDING_2FA", 409);
  }
  if (row.totp_pending_expires <= nowIso()) {
    run(
      "UPDATE users SET totp_pending_secret = NULL, totp_pending_expires = NULL WHERE id = ?",
      userId,
    );
    throw new TeamError("la configuración 2FA venció; empezá de nuevo", "PENDING_2FA_EXPIRED", 409);
  }
  if (!verifyTotp(row.totp_pending_secret, code)) {
    throw new TeamError("código inválido", "INVALID_2FA", 401);
  }
  const codes = generateRecoveryCodes(userId);
  run(
    `UPDATE users
        SET totp_secret = ?, totp_pending_secret = NULL, totp_pending_expires = NULL
      WHERE id = ?`,
    row.totp_pending_secret,
    userId,
  );
  audit("security.2fa.enable", { recoveryCodes: codes.length }, row.business_id, email);
  return { recoveryCodes: codes };
}

export function verifySecondFactor(userId: string, code: string): boolean {
  const row = one<{ totp_secret: string | null }>("SELECT totp_secret FROM users WHERE id = ?", userId);
  if (!row?.totp_secret) return false;
  if (verifyTotp(row.totp_secret, code)) return true;
  return consumeRecoveryCode(userId, code);
}

export function disableTwoFactor(
  userId: string,
  email: string,
  password: string,
  code: string,
): void {
  const row = one<{ password_hash: string; totp_secret: string | null; business_id: string }>(
    "SELECT password_hash, totp_secret, business_id FROM users WHERE id = ?",
    userId,
  );
  if (!row) throw new TeamError("usuario inexistente", "NOT_FOUND", 404);
  if (!verifyPassword(password, row.password_hash)) {
    throw new TeamError("contraseña incorrecta", "INVALID_PASSWORD", 401);
  }
  if (!row.totp_secret) throw new TeamError("2FA no está activo", "TWO_FACTOR_DISABLED", 409);
  if (!verifySecondFactor(userId, code)) {
    throw new TeamError("código inválido", "INVALID_2FA", 401);
  }
  run(
    `UPDATE users
        SET totp_secret = NULL, totp_pending_secret = NULL, totp_pending_expires = NULL,
            recovery_codes = '[]'
      WHERE id = ?`,
    userId,
  );
  audit("security.2fa.disable", {}, row.business_id, email);
}

export function regenerateRecoveryCodes(userId: string, email: string, password: string): string[] {
  const row = one<{ password_hash: string; totp_secret: string | null; business_id: string }>(
    "SELECT password_hash, totp_secret, business_id FROM users WHERE id = ?",
    userId,
  );
  if (!row) throw new TeamError("usuario inexistente", "NOT_FOUND", 404);
  if (!verifyPassword(password, row.password_hash)) {
    throw new TeamError("contraseña incorrecta", "INVALID_PASSWORD", 401);
  }
  if (!row.totp_secret) throw new TeamError("2FA no está activo", "TWO_FACTOR_DISABLED", 409);
  const codes = generateRecoveryCodes(userId);
  audit("security.2fa.recovery", { count: codes.length }, row.business_id, email);
  return codes;
}

export function rotateOperatorPassword(
  businessId: string,
  actor: SessionUser,
  operatorId: string,
): { password: string } {
  requireManager(actor);
  const row = one<OperatorRow>("SELECT * FROM users WHERE id = ? AND business_id = ?", operatorId, businessId);
  if (!row) throw new TeamError("operador inexistente", "NOT_FOUND", 404);
  if (row.role === "owner") throw new TeamError("el dueño no se modifica desde operadores", "FORBIDDEN", 403);
  if (row.role === "admin" && actor.role !== "owner") {
    throw new TeamError("sólo el dueño puede restablecer administradores", "FORBIDDEN", 403);
  }
  const password = randomBytes(9).toString("base64url");
  run(
    "UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?",
    hashPassword(password),
    row.id,
  );
  revokeAllSessions(row.id);
  audit("team.operator.password.reset", { id: row.id, email: row.email }, businessId, actor.email);
  return { password };
}

export interface AuditView {
  id: string;
  action: string;
  actor: string | null;
  data: unknown;
  createdAt: string;
}

export function listAudit(
  businessId: string | null,
  options: { limit?: number; action?: string | null; actor?: string | null } = {},
): AuditView[] {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 500);
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (businessId) {
    clauses.push("business_id = ?");
    params.push(businessId);
  }
  if (options.action) {
    clauses.push("action LIKE ?");
    params.push(`%${options.action}%`);
  }
  if (options.actor) {
    clauses.push("actor LIKE ?");
    params.push(`%${options.actor}%`);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = all<{
    id: string;
    action: string;
    actor: string | null;
    data: string;
    created_at: string;
  }>(
    `SELECT id, action, actor, data, created_at FROM audit ${where} ORDER BY created_at DESC LIMIT ?`,
    ...params,
    limit,
  );
  return rows.map((row) => ({
    id: row.id,
    action: row.action,
    actor: row.actor,
    data: json<unknown>(row.data, {}),
    createdAt: row.created_at,
  }));
}

export function operatorsUsage(businessId: string): number {
  return activeOperators(businessId);
}
