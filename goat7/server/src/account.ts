import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { verifyPassword } from "./auth.ts";
import type { SessionUser } from "./auth.ts";
import { config } from "./config.ts";
import { all, audit, json, newId, nowIso, one, run } from "./db.ts";
import { enqueueDelivery } from "./delivery.ts";
import { entitlements } from "./subscriptions.ts";

export class AccountError extends Error {
  code: string;
  status: number;

  constructor(message: string, code = "ACCOUNT_ERROR", status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export interface ProfileRow {
  id: string;
  business_id: string;
  email: string;
  role: string;
  password_hash: string;
  first_name: string | null;
  last_name: string | null;
  phone: string | null;
  country: string | null;
  timezone: string | null;
  created_at: string;
  last_login_at: string | null;
}

export interface ProfileView {
  id: string;
  email: string;
  role: string;
  firstName: string;
  lastName: string;
  phone: string;
  country: string;
  timezone: string;
  createdAt: string;
  lastLoginAt: string | null;
  business: { id: string; name: string };
}

const COUNTRIES = /^[A-Z]{2}$/;
const PHONE = /^[+0-9()\-\s.]{6,32}$/;

function profileRow(userId: string): ProfileRow {
  const row = one<ProfileRow>(
    `SELECT id, business_id, email, role, password_hash, first_name, last_name, phone,
            country, timezone, created_at, last_login_at
       FROM users WHERE id = ?`,
    userId,
  );
  if (!row) throw new AccountError("usuario inexistente", "NOT_FOUND", 404);
  return row;
}

function businessName(businessId: string): string {
  const row = one<{ name: string }>("SELECT name FROM businesses WHERE id = ?", businessId);
  return row?.name ?? "";
}

export function profileView(userId: string): ProfileView {
  const row = profileRow(userId);
  return {
    id: row.id,
    email: row.email,
    role: row.role,
    firstName: row.first_name ?? "",
    lastName: row.last_name ?? "",
    phone: row.phone ?? "",
    country: row.country ?? "",
    timezone: row.timezone ?? "",
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
    business: { id: row.business_id, name: businessName(row.business_id) },
  };
}

function clean(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

export function updateProfile(
  userId: string,
  actor: SessionUser,
  input: Record<string, unknown>,
): ProfileView {
  const row = profileRow(userId);
  const firstName = input.firstName === undefined ? row.first_name : clean(input.firstName, 80);
  const lastName = input.lastName === undefined ? row.last_name : clean(input.lastName, 80);
  const phone = input.phone === undefined ? row.phone : clean(input.phone, 40);
  const countryRaw = input.country === undefined ? row.country : clean(input.country, 10);
  const country = countryRaw ? countryRaw.toUpperCase() : null;
  const timezone = input.timezone === undefined ? row.timezone : clean(input.timezone, 64);

  if (country && (country.length !== 2 || !COUNTRIES.test(country))) {
    throw new AccountError("país inválido: usá el código ISO de 2 letras", "VALIDATION", 422);
  }
  if (phone && !PHONE.test(phone)) {
    throw new AccountError("teléfono inválido", "VALIDATION", 422);
  }
  if (timezone && !/^[A-Za-z0-9_+\-/]{2,64}$/.test(timezone)) {
    throw new AccountError("zona horaria inválida", "VALIDATION", 422);
  }

  const nextBusinessName =
    input.businessName === undefined ? null : clean(input.businessName, 120);
  if (nextBusinessName && nextBusinessName !== businessName(row.business_id) && actor.role !== "owner") {
    throw new AccountError("sólo el dueño puede cambiar el nombre del negocio", "FORBIDDEN", 403);
  }

  run(
    `UPDATE users
        SET first_name = ?, last_name = ?, phone = ?, country = ?, timezone = ?
      WHERE id = ?`,
    firstName,
    lastName,
    phone,
    country,
    timezone,
    userId,
  );

  if (nextBusinessName && nextBusinessName !== businessName(row.business_id)) {
    run(
      "UPDATE businesses SET name = ? WHERE id = ?",
      nextBusinessName,
      row.business_id,
    );
  }

  audit(
    "profile.update",
    {
      firstName,
      lastName,
      phone,
      country,
      timezone,
      businessName: nextBusinessName ?? undefined,
    },
    row.business_id,
    actor.email,
  );
  return profileView(userId);
}

export function changeEmail(userId: string, actor: SessionUser, input: Record<string, unknown>): ProfileView {
  const row = profileRow(userId);
  const password = typeof input.password === "string" ? input.password : "";
  const email = clean(input.email, 200)?.toLowerCase() ?? "";
  if (!password || !verifyPassword(password, row.password_hash)) {
    throw new AccountError("contraseña incorrecta", "INVALID_PASSWORD", 401);
  }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    throw new AccountError("email inválido", "VALIDATION", 422);
  }
  if (email === row.email) {
    throw new AccountError("el email es el mismo", "VALIDATION", 422);
  }
  const taken = one<{ id: string }>("SELECT id FROM users WHERE email = ?", email);
  if (taken) throw new AccountError("email ya registrado", "EMAIL_TAKEN", 409);

  run("UPDATE users SET email = ? WHERE id = ?", email, userId);
  audit("profile.email", { from: row.email, to: email }, row.business_id, actor.email);
  notifyUser(userId, "security", "Email actualizado", `Tu cuenta ahora usa ${email}.`, {
    email,
  });
  return profileView(userId);
}

export type NotificationChannel = "inapp" | "email";

export interface NotificationPreferences {
  inapp: Record<string, boolean>;
  email: Record<string, boolean>;
}

const NOTIFICATION_KINDS = ["orders", "security", "billing", "kyc", "system"] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

const DEFAULT_PREFERENCES: NotificationPreferences = {
  inapp: { orders: true, security: true, billing: true, kyc: true, system: true },
  email: { orders: false, security: true, billing: true, kyc: true, system: false },
};

function normalizePrefs(raw: unknown): NotificationPreferences {
  const source = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const output: NotificationPreferences = {
    inapp: { ...DEFAULT_PREFERENCES.inapp },
    email: { ...DEFAULT_PREFERENCES.email },
  };
  for (const channel of ["inapp", "email"] as const) {
    const values = source[channel];
    if (typeof values !== "object" || values === null) continue;
    for (const kind of NOTIFICATION_KINDS) {
      const value = (values as Record<string, unknown>)[kind];
      if (typeof value === "boolean") output[channel][kind] = value;
    }
  }
  return output;
}

export function notificationPreferences(userId: string): NotificationPreferences {
  const row = one<{ prefs: string }>(
    "SELECT prefs FROM notification_preferences WHERE user_id = ?",
    userId,
  );
  return row ? normalizePrefs(json(row.prefs, {})) : normalizePrefs({});
}

export function updateNotificationPreferences(
  userId: string,
  actor: SessionUser,
  input: Record<string, unknown>,
): NotificationPreferences {
  const current = notificationPreferences(userId);
  const next = normalizePrefs({
    inapp: { ...current.inapp, ...(typeof input.inapp === "object" ? input.inapp : {}) },
    email: { ...current.email, ...(typeof input.email === "object" ? input.email : {}) },
  });
  run(
    `INSERT INTO notification_preferences (user_id, prefs, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET prefs = excluded.prefs, updated_at = excluded.updated_at`,
    userId,
    JSON.stringify(next),
    nowIso(),
  );
  audit("profile.notifications", next, actor.businessId, actor.email);
  return next;
}

export interface NotificationView {
  id: string;
  kind: string;
  title: string;
  body: string;
  data: Record<string, unknown>;
  readAt: string | null;
  createdAt: string;
}

interface NotificationRow {
  id: string;
  kind: string;
  title: string;
  body: string | null;
  data: string;
  read_at: string | null;
  created_at: string;
}

function notificationView(row: NotificationRow): NotificationView {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    body: row.body ?? "",
    data: json(row.data, {}),
    readAt: row.read_at,
    createdAt: row.created_at,
  };
}

export function notifyUser(
  userId: string,
  kind: NotificationKind,
  title: string,
  body: string,
  data: Record<string, unknown> = {},
): string | null {
  const preferences = notificationPreferences(userId);
  const row = one<{ business_id: string; email: string; phone: string | null }>(
    "SELECT business_id, email, phone FROM users WHERE id = ?",
    userId,
  );
  if (!row) return null;
  const id = newId("ntf");
  const now = nowIso();
  const inapp = preferences.inapp[kind] !== false;
  run(
    `INSERT INTO notifications
       (id, business_id, user_id, kind, title, body, data, read_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    row.business_id,
    userId,
    kind,
    title.slice(0, 160),
    body.slice(0, 1_000),
    JSON.stringify(data),
    inapp ? null : now,
    now,
  );
  if (preferences.email[kind] !== false) {
    const queuedEmail = row.email
      ? enqueueDelivery(id, userId, "email", row.email, title, body)
      : null;
    if (!queuedEmail && row.phone) {
      enqueueDelivery(id, userId, "whatsapp", row.phone, title, body);
    }
  }
  return inapp ? id : null;
}

export function notifyBusiness(
  businessId: string,
  kind: NotificationKind,
  title: string,
  body: string,
  data: Record<string, unknown> = {},
): number {
  const users = all<{ id: string }>(
    "SELECT id FROM users WHERE business_id = ? AND active = 1",
    businessId,
  );
  let sent = 0;
  for (const user of users) {
    const id = notifyUser(user.id, kind, title, body, data);
    if (id) sent += 1;
  }
  return sent;
}

export function listNotifications(
  userId: string,
  options: { page?: number; limit?: number; unreadOnly?: boolean } = {},
): { items: NotificationView[]; total: number; unreadCount: number; page: number; limit: number } {
  const page = Math.max(1, Math.floor(options.page ?? 1));
  const limit = Math.min(100, Math.max(1, Math.floor(options.limit ?? 20)));
  const where = options.unreadOnly ? "user_id = ? AND read_at IS NULL" : "user_id = ?";
  const total = one<{ n: number }>(`SELECT COUNT(*) AS n FROM notifications WHERE ${where}`, userId)?.n ?? 0;
  const unreadCount =
    one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL",
      userId,
    )?.n ?? 0;
  const rows = all<NotificationRow>(
    `SELECT id, kind, title, body, data, read_at, created_at
       FROM notifications
      WHERE ${where}
      ORDER BY created_at DESC
      LIMIT ? OFFSET ?`,
    userId,
    limit,
    (page - 1) * limit,
  );
  return { items: rows.map(notificationView), total, unreadCount, page, limit };
}

export function unreadNotificationCount(userId: string): number {
  return (
    one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL",
      userId,
    )?.n ?? 0
  );
}

export function markNotificationRead(userId: string, id: string): boolean {
  const result = run(
    "UPDATE notifications SET read_at = COALESCE(read_at, ?) WHERE id = ? AND user_id = ?",
    nowIso(),
    id,
    userId,
  );
  return result.changes > 0;
}

export function markAllNotificationsRead(userId: string): number {
  return run(
    "UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL",
    nowIso(),
    userId,
  ).changes;
}

export interface KycLevelDefinition {
  level: number;
  code: string;
  name: string;
  description: string;
  requirements: string[];
}

const KYC_LEVELS: KycLevelDefinition[] = [
  {
    level: 1,
    code: "identity",
    name: "Identidad",
    description: "Documento de identidad del titular del negocio.",
    requirements: ["Nombre legal", "Tipo y número de documento", "País"],
  },
  {
    level: 2,
    code: "address",
    name: "Domicilio",
    description: "Comprobante de domicilio y contacto verificado.",
    requirements: ["Dirección completa", "Teléfono"],
  },
  {
    level: 3,
    code: "funds",
    name: "Origen de fondos",
    description: "Fuente de los fondos operados en la plataforma.",
    requirements: ["Fuente de ingresos", "Notas de respaldo"],
  },
];

export interface KycSubmissionRow {
  id: string;
  business_id: string;
  user_id: string;
  level: number;
  status: string;
  legal_name: string;
  document_type: string;
  document_number: string;
  country: string | null;
  phone: string | null;
  address: string | null;
  source_of_funds: string | null;
  notes: string | null;
  reviewer: string | null;
  review_notes: string | null;
  submitted_at: string;
  reviewed_at: string | null;
  document_file: string | null;
  document_name: string | null;
  document_mime: string | null;
  document_size: number | null;
  document_sha256: string | null;
}

export interface KycSubmissionView {
  id: string;
  level: number;
  status: string;
  legalName: string;
  documentType: string;
  documentNumber: string;
  country: string;
  phone: string;
  address: string;
  sourceOfFunds: string;
  notes: string;
  reviewer: string | null;
  reviewNotes: string;
  submittedAt: string;
  reviewedAt: string | null;
  hasDocument: boolean;
  documentName: string;
  documentMime: string;
  documentSize: number;
}

function maskDocument(value: string): string {
  const tail = value.replace(/\s+/g, "").slice(-4);
  return `••••${tail}`;
}

export function kycSubmissionView(row: KycSubmissionRow): KycSubmissionView {
  return {
    id: row.id,
    level: row.level,
    status: row.status,
    legalName: row.legal_name,
    documentType: row.document_type,
    documentNumber: maskDocument(row.document_number),
    country: row.country ?? "",
    phone: row.phone ?? "",
    address: row.address ?? "",
    sourceOfFunds: row.source_of_funds ?? "",
    notes: row.notes ?? "",
    reviewer: row.reviewer,
    reviewNotes: row.review_notes ?? "",
    submittedAt: row.submitted_at,
    reviewedAt: row.reviewed_at,
    hasDocument: Boolean(row.document_file),
    documentName: row.document_name ?? "",
    documentMime: row.document_mime ?? "",
    documentSize: row.document_size ?? 0,
  };
}

export interface KycOverview {
  limit: number;
  approvedLevels: number;
  levels: Array<KycLevelDefinition & { status: string; submission: KycSubmissionView | null }>;
  submissions: KycSubmissionView[];
}

export function kycOverview(businessId: string): KycOverview {
  const limit = entitlements(businessId).limits.kycLevels;
  const rows = all<KycSubmissionRow>(
    `SELECT * FROM kyc_submissions
      WHERE business_id = ?
      ORDER BY submitted_at DESC`,
    businessId,
  );
  const latest = new Map<number, KycSubmissionRow>();
  for (const row of rows) {
    if (!latest.has(row.level)) latest.set(row.level, row);
  }
  const approved = new Set(
    rows.filter((row) => row.status === "approved").map((row) => row.level),
  );
  return {
    limit,
    approvedLevels: approved.size,
    levels: KYC_LEVELS.map((definition) => {
      const submission = latest.get(definition.level);
      return {
        ...definition,
        status: submission?.status ?? "none",
        submission: submission ? kycSubmissionView(submission) : null,
      };
    }),
    submissions: rows.slice(0, 20).map(kycSubmissionView),
  };
}

function text(input: Record<string, unknown>, key: string, max: number): string {
  const value = input[key];
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

const DOCUMENT_EXTENSIONS: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "application/pdf": ".pdf",
};

interface KycAttachment {
  buffer: Buffer;
  name: string;
  mime: string;
}

function parseKycAttachment(input: Record<string, unknown>): KycAttachment | null {
  const raw = input.documentFile;
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new AccountError("archivo de documento inválido", "VALIDATION", 422);
  }
  const file = raw as Record<string, unknown>;
  const mime = String(file.type ?? "").toLowerCase();
  if (!DOCUMENT_EXTENSIONS[mime]) {
    throw new AccountError(
      "formato no permitido: usá JPG, PNG, WEBP o PDF",
      "VALIDATION",
      422,
    );
  }
  const name =
    String(file.name ?? "documento")
      .replace(/[\r\n\\/]+/g, " ")
      .trim()
      .slice(0, 120) || "documento";
  const encoded = String(file.dataBase64 ?? "").replace(/^data:[^;]+;base64,/, "");
  if (!encoded) throw new AccountError("archivo vacío", "VALIDATION", 422);
  const buffer = Buffer.from(encoded, "base64");
  if (buffer.length === 0) throw new AccountError("archivo vacío", "VALIDATION", 422);
  if (buffer.length > config.kycMaxBytes) {
    const maxMb = (config.kycMaxBytes / 1_000_000).toFixed(1);
    throw new AccountError(`archivo demasiado grande (máximo ${maxMb} MB)`, "VALIDATION", 422);
  }
  return { buffer, name, mime };
}

export function kycDocument(
  id: string,
): { path: string; name: string; mime: string; size: number } | null {
  const row = one<{
    document_file: string | null;
    document_name: string | null;
    document_mime: string | null;
    document_size: number | null;
  }>(
    `SELECT document_file, document_name, document_mime, document_size
       FROM kyc_submissions WHERE id = ?`,
    id,
  );
  if (!row?.document_file) return null;
  const root = resolve(config.kycDir);
  const absolute = resolve(root, row.document_file);
  if (absolute !== root && !absolute.startsWith(root + "\\") && !absolute.startsWith(root + "/")) {
    return null;
  }
  if (!existsSync(absolute)) return null;
  return {
    path: absolute,
    name: row.document_name ?? "documento",
    mime: row.document_mime ?? "application/octet-stream",
    size: row.document_size ?? 0,
  };
}

export function submitKyc(businessId: string, actor: SessionUser, input: Record<string, unknown>): KycSubmissionView {
  if (actor.role !== "owner" && actor.role !== "admin") {
    throw new AccountError("sólo el dueño o un administrador pueden enviar KYC", "FORBIDDEN", 403);
  }
  const plan = entitlements(businessId);
  if (plan.limits.kycLevels <= 0) {
    throw new AccountError("el plan actual no incluye niveles KYC", "PLAN_LIMIT_REACHED", 403);
  }
  const level = Number(input.level);
  if (!Number.isInteger(level) || level < 1 || level > KYC_LEVELS.length) {
    throw new AccountError("nivel KYC inválido", "VALIDATION", 422);
  }
  if (level > plan.limits.kycLevels) {
    throw new AccountError(
      `el ${plan.planName} permite ${plan.limits.kycLevels} nivel(es) KYC`,
      "KYC_LEVEL_NOT_AVAILABLE",
      403,
    );
  }
  const existing = one<{ id: string; status: string }>(
    "SELECT id, status FROM kyc_submissions WHERE business_id = ? AND level = ? AND status IN ('pending','approved')",
    businessId,
    level,
  );
  if (existing?.status === "approved") {
    throw new AccountError("ese nivel ya está aprobado", "KYC_ALREADY_APPROVED", 409);
  }
  if (existing) {
    throw new AccountError("ya hay un envío pendiente para ese nivel", "KYC_PENDING", 409);
  }

  const legalName = text(input, "legalName", 160);
  const documentType = text(input, "documentType", 30).toLowerCase();
  const documentNumber = text(input, "documentNumber", 60);
  const country = text(input, "country", 10).toUpperCase();
  const phone = text(input, "phone", 40);
  const address = text(input, "address", 300);
  const sourceOfFunds = text(input, "sourceOfFunds", 300);
  const notes = text(input, "notes", 1_000);

  if (legalName.length < 3) throw new AccountError("nombre legal obligatorio", "VALIDATION", 422);
  if (!["cedula", "dni", "passport", "other"].includes(documentType)) {
    throw new AccountError("tipo de documento inválido", "VALIDATION", 422);
  }
  if (documentNumber.length < 4) {
    throw new AccountError("número de documento inválido", "VALIDATION", 422);
  }
  if (!COUNTRIES.test(country) || country.length !== 2) {
    throw new AccountError("país inválido: usá el código ISO de 2 letras", "VALIDATION", 422);
  }
  if (level >= 2) {
    if (address.length < 8) throw new AccountError("dirección obligatoria para el nivel 2", "VALIDATION", 422);
    if (phone && !PHONE.test(phone)) throw new AccountError("teléfono inválido", "VALIDATION", 422);
  }
  if (level >= 3 && sourceOfFunds.length < 3) {
    throw new AccountError("origen de fondos obligatorio para el nivel 3", "VALIDATION", 422);
  }

  const attachment = parseKycAttachment(input);
  const relativeFile = attachment
    ? join(businessId, `${newId("doc")}${DOCUMENT_EXTENSIONS[attachment.mime]}`)
    : null;

  const id = newId("kyc");
  run(
    `INSERT INTO kyc_submissions
       (id, business_id, user_id, level, status, legal_name, document_type, document_number,
        country, phone, address, source_of_funds, notes, submitted_at,
        document_file, document_name, document_mime, document_size, document_sha256)
     VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    businessId,
    actor.userId,
    level,
    legalName,
    documentType,
    documentNumber,
    country,
    phone || null,
    address || null,
    sourceOfFunds || null,
    notes || null,
    nowIso(),
    relativeFile,
    attachment?.name ?? null,
    attachment?.mime ?? null,
    attachment?.buffer.length ?? null,
    attachment ? createHash("sha256").update(attachment.buffer).digest("hex") : null,
  );
  if (attachment && relativeFile) {
    try {
      const absolute = resolve(config.kycDir, relativeFile);
      mkdirSync(dirname(absolute), { recursive: true });
      writeFileSync(absolute, attachment.buffer, { mode: 0o600 });
    } catch (error) {
      run("DELETE FROM kyc_submissions WHERE id = ?", id);
      throw new AccountError(
        `no se pudo guardar el documento: ${error instanceof Error ? error.message : String(error)}`,
        "ACCOUNT_ERROR",
        500,
      );
    }
  }
  audit(
    "kyc.submit",
    { level, documentType, documentNumber: maskDocument(documentNumber) },
    businessId,
    actor.email,
  );
  notifyBusiness(
    businessId,
    "kyc",
    "KYC enviado",
    `Nivel ${level} de verificación enviado y pendiente de revisión.`,
    { level },
  );
  const row = one<KycSubmissionRow>("SELECT * FROM kyc_submissions WHERE id = ?", id);
  if (!row) throw new AccountError("no se pudo guardar el envío", "ACCOUNT_ERROR", 500);
  return kycSubmissionView(row);
}

export interface KycAdminRow extends KycSubmissionView {
  businessId: string;
  businessName: string;
  userEmail: string;
  documentNumberFull: string;
}

export function listKycForAdmin(filter: {
  status?: string | null;
  businessId?: string | null;
  limit?: number;
}): KycAdminRow[] {
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter.status) {
    clauses.push("k.status = ?");
    params.push(filter.status);
  }
  if (filter.businessId) {
    clauses.push("k.business_id = ?");
    params.push(filter.businessId);
  }
  const limit = Math.min(500, Math.max(1, Math.floor(filter.limit ?? 100)));
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = all<KycSubmissionRow & { business_name: string; user_email: string }>(
    `SELECT k.*, b.name AS business_name, u.email AS user_email
       FROM kyc_submissions k
       JOIN businesses b ON b.id = k.business_id
       JOIN users u ON u.id = k.user_id
       ${where}
      ORDER BY k.submitted_at DESC
      LIMIT ?`,
    ...params,
    limit,
  );
  return rows.map((row) => ({
    ...kycSubmissionView(row),
    businessId: row.business_id,
    businessName: row.business_name,
    userEmail: row.user_email,
    documentNumberFull: row.document_number,
  }));
}

export function reviewKyc(
  reviewer: string,
  id: string,
  status: string,
  notes: string,
): KycSubmissionView {
  const normalized = status.trim().toLowerCase();
  if (normalized !== "approved" && normalized !== "rejected") {
    throw new AccountError("estado inválido: usá approved o rejected", "VALIDATION", 422);
  }
  const row = one<KycSubmissionRow>("SELECT * FROM kyc_submissions WHERE id = ?", id);
  if (!row) throw new AccountError("envío KYC inexistente", "NOT_FOUND", 404);
  if (row.status !== "pending") {
    throw new AccountError("ese envío ya fue revisado", "KYC_ALREADY_REVIEWED", 409);
  }
  const now = nowIso();
  run(
    `UPDATE kyc_submissions
        SET status = ?, reviewer = ?, review_notes = ?, reviewed_at = ?
      WHERE id = ?`,
    normalized,
    reviewer,
    notes.trim().slice(0, 1_000) || null,
    now,
    id,
  );
  audit(
    "kyc.review",
    { level: row.level, status: normalized, reviewer, notes: notes.trim().slice(0, 200) },
    row.business_id,
    reviewer,
  );
  notifyBusiness(
    row.business_id,
    "kyc",
    normalized === "approved" ? "KYC aprobado" : "KYC rechazado",
    normalized === "approved"
      ? `Nivel ${row.level} aprobado.`
      : `Nivel ${row.level} rechazado${notes.trim() ? `: ${notes.trim()}` : "."}`,
    { level: row.level, status: normalized },
  );
  const updated = one<KycSubmissionRow>("SELECT * FROM kyc_submissions WHERE id = ?", id);
  if (!updated) throw new AccountError("envío KYC inexistente", "NOT_FOUND", 404);
  return kycSubmissionView(updated);
}
