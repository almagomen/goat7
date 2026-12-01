import {
  createHash,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import { addDaysIso, addMinutesIso, all, newId, nowIso, one, run } from "./db.ts";
import { config } from "./config.ts";

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 32;

export interface AccessIdentity {
  tokenId: string;
  userId: string;
  businessId: string;
  email: string;
  role: string;
}

export interface SessionMeta {
  ip?: string | null;
  userAgent?: string | null;
  label?: string | null;
}

export interface IssuedTokens {
  access: string;
  accessExpires: string;
  refresh: string;
  refreshExpires: string;
}

function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const derived = scryptSync(password, salt, KEY_LEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return `scrypt$${salt.toString("base64url")}$${derived.toString("base64url")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [scheme, saltRaw, hashRaw] = stored.split("$");
  if (scheme !== "scrypt" || !saltRaw || !hashRaw) return false;
  const salt = Buffer.from(saltRaw, "base64url");
  const expected = Buffer.from(hashRaw, "base64url");
  const derived = scryptSync(password, salt, expected.length, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

export function issueDeviceTokens(userId: string, label: string | null): IssuedTokens {
  const access = randomToken(32);
  const refresh = randomToken(48);
  const accessExpires = addMinutesIso(config.accessTtlMin);
  const refreshExpires = addDaysIso(config.refreshTtlDays);
  run(
    `INSERT INTO device_tokens
      (id, user_id, label, access_hash, access_expires, refresh_hash, refresh_expires, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    newId("tok"),
    userId,
    label,
    hashToken(access),
    accessExpires,
    hashToken(refresh),
    refreshExpires,
    nowIso(),
  );
  return { access, accessExpires, refresh, refreshExpires };
}

export function verifyAccess(token: string): AccessIdentity | null {
  if (!token) return null;
  const row = one<{
    id: string;
    user_id: string;
    business_id: string;
    email: string;
    role: string;
    active: number;
    access_expires: string;
    revoked_at: string | null;
  }>(
    `SELECT t.id, t.user_id, u.business_id, u.email, u.role, u.active, t.access_expires, t.revoked_at
       FROM device_tokens t
       JOIN users u ON u.id = t.user_id
      WHERE t.access_hash = ?`,
    hashToken(token),
  );
  if (!row) return null;
  if (row.revoked_at) return null;
  if (!row.active) return null;
  if (row.access_expires <= nowIso()) return null;
  return {
    tokenId: row.id,
    userId: row.user_id,
    businessId: row.business_id,
    email: row.email,
    role: row.role,
  };
}

export type RefreshResult =
  | { ok: true; tokens: IssuedTokens }
  | { ok: false; error: "invalid_refresh" | "revoked" | "expired" };

export function refreshTokens(refresh: string): RefreshResult {
  const row = one<{
    id: string;
    user_id: string;
    refresh_expires: string;
    revoked_at: string | null;
  }>(
    "SELECT id, user_id, refresh_expires, revoked_at FROM device_tokens WHERE refresh_hash = ?",
    hashToken(refresh),
  );
  if (!row) return { ok: false, error: "invalid_refresh" };
  if (row.revoked_at) return { ok: false, error: "revoked" };
  if (row.refresh_expires <= nowIso()) return { ok: false, error: "expired" };
  run("UPDATE device_tokens SET revoked_at = ? WHERE id = ?", nowIso(), row.id);
  return { ok: true, tokens: issueDeviceTokens(row.user_id, null) };
}

export function revokeToken(tokenId: string): void {
  run("UPDATE device_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", nowIso(), tokenId);
}

export function revokeRefresh(refresh: string): void {
  run(
    "UPDATE device_tokens SET revoked_at = ? WHERE refresh_hash = ? AND revoked_at IS NULL",
    nowIso(),
    hashToken(refresh),
  );
}

export function adminAuthorized(header: string | undefined): boolean {
  if (!header) return false;
  const value = header.startsWith("Bearer ") ? header.slice(7) : header;
  const a = Buffer.from(value);
  const b = Buffer.from(config.adminToken);
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface SessionUser {
  sessionId: string;
  userId: string;
  businessId: string;
  email: string;
  role: string;
}

export function createSession(userId: string, meta: SessionMeta = {}): string {
  const token = randomToken(32);
  const at = nowIso();
  run(
    `INSERT INTO sessions
       (token_hash, user_id, expires_at, created_at, ip, user_agent, label, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    hashToken(token),
    userId,
    addMinutesIso(60 * 12),
    at,
    meta.ip ?? null,
    meta.userAgent ?? null,
    meta.label ?? null,
    at,
  );
  return token;
}

export function verifySession(token: string): SessionUser | null {
  if (!token) return null;
  const hash = hashToken(token);
  const row = one<{
    user_id: string;
    business_id: string;
    email: string;
    role: string;
    active: number;
    expires_at: string;
    last_seen_at: string | null;
  }>(
    `SELECT s.user_id, u.business_id, u.email, u.role, u.active, s.expires_at, s.last_seen_at
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?`,
    hash,
  );
  if (!row) return null;
  if (!row.active) {
    run("DELETE FROM sessions WHERE token_hash = ?", hash);
    return null;
  }
  if (row.expires_at <= nowIso()) {
    run("DELETE FROM sessions WHERE token_hash = ?", hash);
    return null;
  }
  const touchBefore = new Date(Date.now() - 60_000).toISOString();
  if (!row.last_seen_at || row.last_seen_at < touchBefore) {
    run("UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?", nowIso(), hash);
  }
  return {
    sessionId: hash,
    userId: row.user_id,
    businessId: row.business_id,
    email: row.email,
    role: row.role,
  };
}

export interface SessionView {
  id: string;
  current: boolean;
  ip: string | null;
  userAgent: string | null;
  label: string | null;
  createdAt: string;
  lastSeenAt: string | null;
  expiresAt: string;
}

export function listSessions(userId: string, currentToken: string): SessionView[] {
  const current = hashToken(currentToken);
  return all<{
    token_hash: string;
    ip: string | null;
    user_agent: string | null;
    label: string | null;
    created_at: string;
    last_seen_at: string | null;
    expires_at: string;
  }>(
    `SELECT token_hash, ip, user_agent, label, created_at, last_seen_at, expires_at
       FROM sessions
      WHERE user_id = ? AND expires_at > ?
      ORDER BY created_at DESC`,
    userId,
    nowIso(),
  ).map((row) => ({
    id: row.token_hash,
    current: row.token_hash === current,
    ip: row.ip,
    userAgent: row.user_agent,
    label: row.label,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    expiresAt: row.expires_at,
  }));
}

export function revokeSessionById(userId: string, sessionId: string): boolean {
  const before = one<{ token_hash: string }>(
    "SELECT token_hash FROM sessions WHERE token_hash = ? AND user_id = ?",
    sessionId,
    userId,
  );
  if (!before) return false;
  run("DELETE FROM sessions WHERE token_hash = ? AND user_id = ?", sessionId, userId);
  return true;
}

export function revokeOtherSessions(userId: string, currentToken: string): number {
  const current = hashToken(currentToken);
  const rows = all<{ token_hash: string }>(
    "SELECT token_hash FROM sessions WHERE user_id = ? AND token_hash <> ?",
    userId,
    current,
  );
  run("DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?", userId, current);
  return rows.length;
}

export function revokeAllSessions(userId: string): number {
  const rows = all<{ token_hash: string }>("SELECT token_hash FROM sessions WHERE user_id = ?", userId);
  run("DELETE FROM sessions WHERE user_id = ?", userId);
  return rows.length;
}

export function changePassword(userId: string, currentPassword: string, newPassword: string): boolean {
  const user = one<{ password_hash: string }>("SELECT password_hash FROM users WHERE id = ?", userId);
  if (!user || !verifyPassword(currentPassword, user.password_hash)) return false;
  run(
    "UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?",
    hashPassword(newPassword),
    userId,
  );
  return true;
}

export function revokeSession(token: string): void {
  run("DELETE FROM sessions WHERE token_hash = ?", hashToken(token));
}

export function createPending2fa(userId: string, ttlMinutes = 10): string {
  const token = randomToken(24);
  run(
    "INSERT INTO pending_2fa (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
    hashToken(token),
    userId,
    addMinutesIso(ttlMinutes),
    nowIso(),
  );
  return token;
}

export function pending2faUser(token: string): string | null {
  if (!token) return null;
  const row = one<{ user_id: string; expires_at: string; attempts: number }>(
    "SELECT user_id, expires_at, attempts FROM pending_2fa WHERE token_hash = ?",
    hashToken(token),
  );
  if (!row) return null;
  if (row.expires_at <= nowIso() || row.attempts >= 8) return null;
  return row.user_id;
}

export function bumpPending2faAttempts(token: string): void {
  run(
    "UPDATE pending_2fa SET attempts = attempts + 1 WHERE token_hash = ?",
    hashToken(token),
  );
}

export function consumePending2fa(token: string): void {
  run("DELETE FROM pending_2fa WHERE token_hash = ?", hashToken(token));
}

function hashEmailCode(userId: string, code: string): string {
  return createHash("sha256").update(`${userId}:${code}`, "utf8").digest("hex");
}

export function lastEmailCodeAt(userId: string): string | null {
  const row = one<{ created_at: string }>(
    "SELECT created_at FROM email_codes WHERE user_id = ? ORDER BY created_at DESC LIMIT 1",
    userId,
  );
  return row?.created_at ?? null;
}

export function issueEmailCode(userId: string, code: string, ttlMinutes = 10): void {
  run("DELETE FROM email_codes WHERE user_id = ?", userId);
  run(
    "INSERT INTO email_codes (id, user_id, code_hash, expires_at, attempts, created_at) VALUES (?, ?, ?, ?, 0, ?)",
    newId("emc"),
    userId,
    hashEmailCode(userId, code),
    addMinutesIso(ttlMinutes),
    nowIso(),
  );
}

export type EmailCodeCheck = "ok" | "invalid" | "expired" | "missing" | "locked";

export function verifyEmailCode(userId: string, code: string): EmailCodeCheck {
  const row = one<{ id: string; code_hash: string; expires_at: string; attempts: number }>(
    "SELECT id, code_hash, expires_at, attempts FROM email_codes WHERE user_id = ? ORDER BY created_at DESC LIMIT 1",
    userId,
  );
  if (!row) return "missing";
  if (row.expires_at <= nowIso()) {
    run("DELETE FROM email_codes WHERE id = ?", row.id);
    return "expired";
  }
  if (row.attempts >= 5) {
    run("DELETE FROM email_codes WHERE id = ?", row.id);
    return "locked";
  }
  const expected = Buffer.from(row.code_hash, "hex");
  const actual = Buffer.from(hashEmailCode(userId, code), "hex");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    run("UPDATE email_codes SET attempts = attempts + 1 WHERE id = ?", row.id);
    return "invalid";
  }
  run("DELETE FROM email_codes WHERE id = ?", row.id);
  return "ok";
}

export function sha256Base64Url(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("base64url");
}

export interface RecoveryCodeEntry {
  hash: string;
  usedAt: string | null;
  createdAt: string;
}

const RECOVERY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function recoveryHash(userId: string, code: string): string {
  const normalized = code.replace(/[^a-z0-9]/gi, "").toUpperCase();
  return createHash("sha256").update(`${userId}:recovery:${normalized}`).digest("hex");
}

export function generateRecoveryCodes(userId: string, count = 10): string[] {
  const codes: string[] = [];
  const entries: RecoveryCodeEntry[] = [];
  const createdAt = nowIso();
  for (let index = 0; index < count; index += 1) {
    let raw = "";
    for (let slot = 0; slot < 8; slot += 1) {
      const byte = randomBytes(1)[0] ?? 0;
      raw += RECOVERY_ALPHABET[byte % RECOVERY_ALPHABET.length];
    }
    const code = `${raw.slice(0, 4)}-${raw.slice(4)}`;
    codes.push(code);
    entries.push({ hash: recoveryHash(userId, code), usedAt: null, createdAt });
  }
  run("UPDATE users SET recovery_codes = ? WHERE id = ?", JSON.stringify(entries), userId);
  return codes;
}

export function consumeRecoveryCode(userId: string, code: string): boolean {
  const row = one<{ recovery_codes: string }>(
    "SELECT recovery_codes FROM users WHERE id = ?",
    userId,
  );
  if (!row) return false;
  let entries: RecoveryCodeEntry[] = [];
  try {
    entries = JSON.parse(row.recovery_codes) as RecoveryCodeEntry[];
  } catch {
    return false;
  }
  if (!Array.isArray(entries)) return false;
  const hash = recoveryHash(userId, code);
  const index = entries.findIndex((entry) => entry.hash === hash && !entry.usedAt);
  if (index < 0) return false;
  const entry = entries[index];
  if (!entry) return false;
  entries[index] = { hash: entry.hash, createdAt: entry.createdAt, usedAt: nowIso() };
  run("UPDATE users SET recovery_codes = ? WHERE id = ?", JSON.stringify(entries), userId);
  return true;
}

export function recoveryCodesLeft(userId: string): number {
  const row = one<{ recovery_codes: string }>(
    "SELECT recovery_codes FROM users WHERE id = ?",
    userId,
  );
  if (!row) return 0;
  try {
    const entries = JSON.parse(row.recovery_codes) as RecoveryCodeEntry[];
    return Array.isArray(entries) ? entries.filter((entry) => !entry.usedAt).length : 0;
  } catch {
    return 0;
  }
}

export function createDesktopCode(
  userId: string,
  challenge: string,
  redirectUri: string,
  state: string | null,
  ttlMinutes = 5,
): string {
  const code = randomToken(32);
  run(
    `INSERT INTO desktop_codes (code_hash, user_id, challenge, redirect_uri, state, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    hashToken(code),
    userId,
    challenge,
    redirectUri,
    state,
    addMinutesIso(ttlMinutes),
    nowIso(),
  );
  return code;
}

export type DesktopExchange =
  | { ok: true; tokens: IssuedTokens; userId: string }
  | { ok: false; error: string };

export function exchangeDesktopCode(
  code: string,
  verifier: string,
  redirectUri: string | null,
): DesktopExchange {
  const row = one<{
    user_id: string;
    challenge: string;
    redirect_uri: string;
    expires_at: string;
    used_at: string | null;
  }>(
    "SELECT user_id, challenge, redirect_uri, expires_at, used_at FROM desktop_codes WHERE code_hash = ?",
    hashToken(code),
  );
  if (!row) return { ok: false, error: "invalid_code" };
  if (row.used_at) return { ok: false, error: "code_used" };
  if (row.expires_at <= nowIso()) return { ok: false, error: "code_expired" };
  if (redirectUri && row.redirect_uri !== redirectUri) {
    return { ok: false, error: "redirect_mismatch" };
  }
  const expected = row.challenge;
  const actual = sha256Base64Url(verifier);
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, error: "pkce_mismatch" };
  }
  run("UPDATE desktop_codes SET used_at = ? WHERE code_hash = ?", nowIso(), hashToken(code));
  return { ok: true, tokens: issueDeviceTokens(row.user_id, "desktop"), userId: row.user_id };
}

export function purgeExpired(): void {
  const now = nowIso();
  run("DELETE FROM sessions WHERE expires_at <= ?", now);
  run("DELETE FROM pending_2fa WHERE expires_at <= ?", now);
  run("DELETE FROM desktop_codes WHERE expires_at <= ?", now);
  run("DELETE FROM email_codes WHERE expires_at <= ?", now);
}
