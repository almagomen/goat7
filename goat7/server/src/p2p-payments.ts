import { config } from "./config.ts";
import { all, audit, json, newId, nowIso, one, run } from "./db.ts";
import { binanceService, type BinanceOrderRow } from "./binance.ts";
import { railDef, railFieldsFor } from "./rails.ts";
import type { Identity, Orchestrator } from "./orchestrator.ts";
import { chatService } from "./chat.ts";
import { autoMessages } from "./auto-messages.ts";
import { orderActions } from "./order-actions.ts";
import { chargeOnce } from "./credits.ts";
import { subscriptionRow } from "./subscriptions.ts";
import { notifyBusiness } from "./account.ts";

export interface IntegrationRow {
  id: string;
  business_id: string;
  binance_account_id: string;
  account_ref: string;
  pay_method: string;
  pay_method_key: string;
  rail: string;
  currency: string;
  auto_pay: number;
  is_active: number;
  created_at: string;
  updated_at: string;
}

interface LimitRow {
  id: string;
  business_id: string;
  integration_id: string;
  currency: string;
  daily_limit: string | null;
  weekly_limit: string | null;
  per_order_limit: string | null;
  created_at: string;
  updated_at: string;
}

interface PauseRow {
  id: string;
  business_id: string;
  integration_id: string | null;
  reason: string | null;
  until: string | null;
  created_at: string;
}

interface AccountRow {
  account_ref: string;
  business_id: string;
  provider_code: string;
  bank_label: string;
  channel: string;
  rails: string;
  device_fingerprint: string | null;
  created_at: string;
}

export interface CreateIntegrationInput {
  binanceAccountId: string;
  accountRef: string;
  payMethod: string;
  rail: string;
  autoPay?: boolean;
  dailyLimit?: string | null;
  weeklyLimit?: string | null;
  perOrderLimit?: string | null;
}

export interface IntegrationView {
  id: string;
  binanceAccountId: string;
  binanceAccountName: string;
  accountRef: string;
  bankLabel: string;
  providerCode: string;
  channel: string;
  payMethod: string;
  rail: string;
  currency: string;
  autoPay: boolean;
  isActive: boolean;
  limits: {
    daily: string | null;
    weekly: string | null;
    perOrder: string | null;
  };
  fields: Array<{ key: string; label: string; required: boolean }>;
  createdAt: string;
  updatedAt: string;
}

const BANK_CODES: Record<string, string> = {
  "BANCO DE VENEZUELA": "0102",
  "VENEZOLANO DE CREDITO": "0104",
  MERCANTIL: "0105",
  PROVINCIAL: "0108",
  BANCARIBE: "0114",
  "BANCO EXTERIOR": "0115",
  "BANCO CARONI": "0128",
  BANESCO: "0134",
  SOFITASA: "0137",
  "BANCO PLAZA": "0138",
  BANGENTE: "0146",
  "BANCO FONDO COMUN": "0151",
  "BFC": "0151",
  "100% BANCO": "0156",
  DELSUR: "0157",
  "BANCO DEL TESORO": "0163",
  BANPRO: "0166",
  BANCRECER: "0168",
  "MI BANCO": "0169",
  "BANCO ACTIVO": "0171",
  BANCAMIGA: "0172",
  BANPLUS: "0174",
  BICENTENARIO: "0175",
  BANFANB: "0177",
  "BANCO NACIONAL DE CREDITO": "0191",
  "BNC": "0191",
};

const FIELD_ALIASES: Record<string, string[]> = {
  destinationAccount: [
    "account",
    "accountnumber",
    "accountno",
    "phone",
    "phonenumber",
    "mobile",
    "mobilephone",
    "walletaddress",
    "cbu",
    "cvu",
    "alias",
    "brebkey",
    "key",
  ],
  destinationHolder: [
    "holdername",
    "accountholder",
    "beneficiaryname",
    "realname",
    "fullname",
    "name",
  ],
  destinationDocument: [
    "document",
    "documentnumber",
    "idnumber",
    "idcard",
    "cedula",
    "nationalid",
    "taxid",
    "cpf",
    "rut",
  ],
  destinationBankCode: ["bankcode", "bank", "bankname", "institution", "institutionname"],
};

function bankCode(value: string): string {
  const trimmed = value.trim();
  if (/^\d{4}$/.test(trimmed)) return trimmed;
  const upper = trimmed.toUpperCase();
  for (const [name, code] of Object.entries(BANK_CODES)) {
    if (upper.includes(name)) return code;
  }
  return trimmed;
}

function normalizeMethod(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ");
}

function accountRow(businessId: string, accountRef: string): AccountRow | undefined {
  return one<AccountRow>(
    "SELECT * FROM accounts WHERE account_ref = ? AND business_id = ?",
    accountRef,
    businessId,
  );
}

function integrationRow(businessId: string, id: string): IntegrationRow | undefined {
  return one<IntegrationRow>(
    "SELECT * FROM bank_integrations WHERE id = ? AND business_id = ?",
    id,
    businessId,
  );
}

function limitsOf(integrationId: string): LimitRow | undefined {
  return one<LimitRow>("SELECT * FROM bank_limits WHERE integration_id = ?", integrationId);
}

function railFields(providerCode: string, rail: string): Array<{ key: string; label: string; required: boolean }> {
  return railFieldsFor(providerCode, rail).map((field) => ({
    key: field.key,
    label: field.label,
    required: field.required === true,
  }));
}

function view(row: IntegrationRow): IntegrationView {
  const binance = one<{ name: string }>(
    "SELECT name FROM binance_accounts WHERE id = ?",
    row.binance_account_id,
  );
  const account = one<AccountRow>(
    "SELECT * FROM accounts WHERE account_ref = ?",
    row.account_ref,
  );
  const limits = limitsOf(row.id);
  return {
    id: row.id,
    binanceAccountId: row.binance_account_id,
    binanceAccountName: binance?.name ?? "",
    accountRef: row.account_ref,
    bankLabel: account?.bank_label ?? "",
    providerCode: account?.provider_code ?? "",
    channel: account?.channel ?? "",
    payMethod: row.pay_method,
    rail: row.rail,
    currency: row.currency,
    autoPay: row.auto_pay === 1,
    isActive: row.is_active === 1,
    limits: {
      daily: limits?.daily_limit ?? null,
      weekly: limits?.weekly_limit ?? null,
      perOrder: limits?.per_order_limit ?? null,
    },
    fields: railFields(account?.provider_code ?? "", row.rail),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function railCodes(raw: string): string[] {
  const items = json<unknown[]>(raw, []);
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

function parseMoney(value: unknown, field: string): string | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${field} debe ser un numero no negativo`);
  }
  return String(parsed);
}

function startOfUtcDay(): string {
  return `${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`;
}

function startOfUtcWeek(): string {
  return new Date(Date.now() - 7 * 86_400_000).toISOString();
}

function sumPaid(integrationId: string, since: string): number {
  const rows = all<{ total_price: string | null }>(
    `SELECT total_price FROM binance_orders
      WHERE integration_id = ? AND payment_status = 'paid' AND paid_at >= ?`,
    integrationId,
    since,
  );
  return rows.reduce((sum, row) => sum + (Number(row.total_price ?? 0) || 0), 0);
}

function activePause(businessId: string, integrationId: string): PauseRow | undefined {
  return one<PauseRow>(
    `SELECT * FROM bank_pauses
      WHERE business_id = ?
        AND (integration_id IS NULL OR integration_id = ?)
        AND (until IS NULL OR until > ?)
      ORDER BY created_at DESC LIMIT 1`,
    businessId,
    integrationId,
    nowIso(),
  );
}

function ownerIdentity(businessId: string): Identity | null {
  const user = one<{ id: string; email: string; role: string }>(
    `SELECT id, email, role FROM users
      WHERE business_id = ?
      ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, created_at
      LIMIT 1`,
    businessId,
  );
  if (!user) return null;
  return { userId: user.id, businessId, email: user.email, role: user.role };
}

function flattenFields(payInfo: unknown[]): Record<string, string> {
  for (const item of payInfo) {
    if (!item || typeof item !== "object") continue;
    const fields = (item as { fields?: unknown }).fields;
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) continue;
    const flat: Record<string, string> = {};
    for (const [key, value] of Object.entries(fields as Record<string, unknown>)) {
      if (typeof value === "string" && value.trim()) flat[key.toLowerCase()] = value.trim();
      else if (typeof value === "number" && Number.isFinite(value)) flat[key.toLowerCase()] = String(value);
    }
    if (Object.keys(flat).length > 0) return flat;
  }
  return {};
}

function destinationFromPayInfo(row: BinanceOrderRow): Record<string, string> {
  const flat = flattenFields(json<unknown[]>(row.pay_info, []));
  const destination: Record<string, string> = {};
  for (const [key, aliases] of Object.entries(FIELD_ALIASES)) {
    for (const alias of aliases) {
      if (flat[alias]) {
        destination[key] = key === "destinationBankCode" ? bankCode(flat[alias]) : flat[alias];
        break;
      }
    }
  }
  return destination;
}

function missingFields(
  providerCode: string,
  rail: string,
  destination: Record<string, string>,
): string[] {
  return railFieldsFor(providerCode, rail)
    .filter((field) => field.required && !destination[field.key])
    .map((field) => field.key);
}

function integrationForOrder(
  row: BinanceOrderRow,
  integrationId?: string | null,
): IntegrationRow | undefined {
  if (integrationId) {
    const direct = one<IntegrationRow>(
      "SELECT * FROM bank_integrations WHERE id = ? AND business_id = ?",
      integrationId,
      row.business_id,
    );
    if (direct) return direct;
  }
  if (!row.pay_method) return undefined;
  return one<IntegrationRow>(
    `SELECT * FROM bank_integrations
      WHERE business_id = ? AND binance_account_id = ? AND pay_method_key = ? AND is_active = 1`,
    row.business_id,
    row.account_id,
    normalizeMethod(row.pay_method),
  );
}

function markPayment(
  row: BinanceOrderRow,
  integrationId: string | null,
  status: string,
  error: string | null,
  executionId: string | null = null,
): void {
  run(
    `UPDATE binance_orders
        SET integration_id = COALESCE(?, integration_id), payment_status = ?, payment_error = ?,
            execution_id = COALESCE(?, execution_id), updated_at = ?
      WHERE id = ?`,
    integrationId,
    status,
    error,
    executionId,
    nowIso(),
    row.id,
  );
}

function tryPay(
  orchestrator: Orchestrator,
  row: BinanceOrderRow,
  integration: IntegrationRow,
  override: Record<string, string> | null,
  actor: string,
): { ok: boolean; code?: string; error?: string; executionId?: string } {
  if (row.execution_id) return { ok: false, code: "ALREADY_PAID", error: "la orden ya tiene un pago" };
  if (integration.is_active !== 1) return { ok: false, code: "INACTIVE", error: "integracion inactiva" };
  if (integration.binance_account_id !== row.account_id) {
    return { ok: false, code: "ACCOUNT_MISMATCH", error: "la integracion pertenece a otra cuenta de Binance" };
  }
  if (activePause(row.business_id, integration.id)) {
    return { ok: false, code: "PAUSED", error: "pagos pausados" };
  }
  if (String(row.fiat ?? "").toUpperCase() !== integration.currency.toUpperCase()) {
    return { ok: false, code: "CURRENCY", error: "moneda de la orden distinta a la integracion" };
  }
  const total = Number(row.total_price ?? 0);
  if (!Number.isFinite(total) || total <= 0) {
    return { ok: false, code: "AMOUNT", error: "la orden no tiene monto" };
  }
  const systemLimit = Number(config.systemPaymentLimit);
  if (Number.isFinite(systemLimit) && systemLimit > 0 && total > systemLimit) {
    return { ok: false, code: "SYSTEM_LIMIT", error: `supera el limite global ${systemLimit}` };
  }
  const limits = limitsOf(integration.id);
  if (limits) {
    const perOrder = Number(limits.per_order_limit ?? 0);
    if (perOrder > 0 && total > perOrder) {
      return { ok: false, code: "PER_ORDER_LIMIT", error: `supera el limite por orden ${perOrder}` };
    }
    const daily = Number(limits.daily_limit ?? 0);
    if (daily > 0 && sumPaid(integration.id, startOfUtcDay()) + total > daily) {
      return { ok: false, code: "DAILY_LIMIT", error: `supera el limite diario ${daily}` };
    }
    const weekly = Number(limits.weekly_limit ?? 0);
    if (weekly > 0 && sumPaid(integration.id, startOfUtcWeek()) + total > weekly) {
      return { ok: false, code: "WEEKLY_LIMIT", error: `supera el limite semanal ${weekly}` };
    }
  }

  const account = accountRow(row.business_id, integration.account_ref);
  if (!account) return { ok: false, code: "ACCOUNT", error: "cuenta bancaria inexistente" };
  const extracted = destinationFromPayInfo(row);
  const destination = override ? { ...extracted, ...override } : extracted;
  const missing = missingFields(account.provider_code, integration.rail, destination);
  if (missing.length > 0) {
    return { ok: false, code: "MISSING_FIELDS", error: `faltan campos: ${missing.join(", ")}` };
  }

  const identity = ownerIdentity(row.business_id);
  if (!identity) return { ok: false, code: "NO_OWNER", error: "el negocio no tiene usuario" };

  const result = orchestrator.initiate(
    identity,
    {
      accountRef: integration.account_ref,
      amount: String(row.total_price),
      executionRail: integration.rail,
      dryRun: false,
      ...destination,
    },
    { automated: true },
  );
  if (!result.ok) {
    const error = Array.isArray(result.errors) ? result.errors.join(", ") : result.errors;
    markPayment(row, integration.id, "error", `${result.code}: ${error}`);
    audit(
      "p2p.payment.failed",
      { orderNumber: row.order_number, integrationId: integration.id, code: result.code, error },
      row.business_id,
      actor,
    );
    return { ok: false, code: result.code, error };
  }
  markPayment(row, integration.id, "paying", null, result.value.executionId);
  audit(
    "p2p.payment.initiate",
    {
      orderNumber: row.order_number,
      integrationId: integration.id,
      executionId: result.value.executionId,
      amount: row.total_price,
      currency: row.fiat,
    },
    row.business_id,
    actor,
  );
  return { ok: true, executionId: result.value.executionId };
}

export class P2pPayments {
  integrations(businessId: string): IntegrationView[] {
    const rows = all<IntegrationRow>(
      "SELECT * FROM bank_integrations WHERE business_id = ? ORDER BY created_at DESC",
      businessId,
    );
    return rows.map(view);
  }

  integration(businessId: string, id: string): IntegrationView | null {
    const row = integrationRow(businessId, id);
    return row ? view(row) : null;
  }

  create(
    businessId: string,
    input: CreateIntegrationInput,
    actor: string | null,
  ): IntegrationView {
    const binance = binanceService.account(businessId, input.binanceAccountId);
    if (!binance) throw new Error("cuenta de Binance inexistente");
    const account = accountRow(businessId, input.accountRef);
    if (!account) throw new Error("cuenta bancaria inexistente");
    const rails = railCodes(account.rails);
    if (!rails.includes(input.rail)) throw new Error("el riel no pertenece a la cuenta bancaria");
    const rail = railDef(input.rail);
    if (!rail) throw new Error("riel inexistente");
    const payMethod = input.payMethod.trim();
    if (!payMethod) throw new Error("metodo de pago requerido");
    const key = normalizeMethod(payMethod);
    const existing = one<{ id: string }>(
      "SELECT id FROM bank_integrations WHERE binance_account_id = ? AND pay_method_key = ?",
      input.binanceAccountId,
      key,
    );
    if (existing) throw new Error("ese metodo de pago ya esta vinculado");
    const id = newId("bin");
    const now = nowIso();
    run(
      `INSERT INTO bank_integrations
        (id, business_id, binance_account_id, account_ref, pay_method, pay_method_key, rail, currency,
         auto_pay, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      id,
      businessId,
      input.binanceAccountId,
      input.accountRef,
      payMethod,
      key,
      input.rail,
      rail.currency,
      input.autoPay ? 1 : 0,
      now,
      now,
    );
    const limits = this.setLimits(businessId, id, {
      daily: input.dailyLimit ?? null,
      weekly: input.weeklyLimit ?? null,
      perOrder: input.perOrderLimit ?? null,
    });
    void limits;
    audit("p2p.integration.create", { id, input: { ...input, payMethod } }, businessId, actor);
    return view(integrationRow(businessId, id) as IntegrationRow);
  }

  update(
    businessId: string,
    id: string,
    patch: { autoPay?: boolean; isActive?: boolean; rail?: string; payMethod?: string },
    actor: string | null,
  ): IntegrationView {
    const row = integrationRow(businessId, id);
    if (!row) throw new Error("integracion inexistente");
    const account = accountRow(businessId, row.account_ref);
    let rail = row.rail;
    let currency = row.currency;
    if (patch.rail && patch.rail !== row.rail) {
      const rails = account ? railCodes(account.rails) : [];
      if (!rails.includes(patch.rail)) throw new Error("el riel no pertenece a la cuenta");
      const def = railDef(patch.rail);
      if (!def) throw new Error("riel inexistente");
      rail = patch.rail;
      currency = def.currency;
    }
    let payMethod = row.pay_method;
    let payMethodKey = row.pay_method_key;
    if (patch.payMethod !== undefined) {
      const trimmed = patch.payMethod.trim();
      if (!trimmed) throw new Error("metodo de pago requerido");
      payMethod = trimmed;
      payMethodKey = normalizeMethod(trimmed);
    }
    run(
      `UPDATE bank_integrations
          SET auto_pay = ?, is_active = ?, rail = ?, currency = ?, pay_method = ?, pay_method_key = ?,
              updated_at = ?
        WHERE id = ?`,
      patch.autoPay === undefined ? row.auto_pay : patch.autoPay ? 1 : 0,
      patch.isActive === undefined ? row.is_active : patch.isActive ? 1 : 0,
      rail,
      currency,
      payMethod,
      payMethodKey,
      nowIso(),
      id,
    );
    audit("p2p.integration.update", { id, patch }, businessId, actor);
    return view(integrationRow(businessId, id) as IntegrationRow);
  }

  remove(businessId: string, id: string, actor: string | null): void {
    const row = integrationRow(businessId, id);
    if (!row) throw new Error("integracion inexistente");
    run("DELETE FROM bank_integrations WHERE id = ?", id);
    audit("p2p.integration.remove", { id }, businessId, actor);
  }

  setLimits(
    businessId: string,
    integrationId: string,
    input: { daily?: string | null; weekly?: string | null; perOrder?: string | null },
  ): LimitRow {
    const integration = integrationRow(businessId, integrationId);
    if (!integration) throw new Error("integracion inexistente");
    const daily = parseMoney(input.daily, "dailyLimit");
    const weekly = parseMoney(input.weekly, "weeklyLimit");
    const perOrder = parseMoney(input.perOrder, "perOrderLimit");
    const existing = limitsOf(integrationId);
    const now = nowIso();
    if (existing) {
      run(
        `UPDATE bank_limits
            SET daily_limit = ?, weekly_limit = ?, per_order_limit = ?, updated_at = ?
          WHERE integration_id = ?`,
        daily,
        weekly,
        perOrder,
        now,
        integrationId,
      );
    } else {
      run(
        `INSERT INTO bank_limits
          (id, business_id, integration_id, currency, daily_limit, weekly_limit, per_order_limit, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        newId("blm"),
        businessId,
        integrationId,
        integration.currency,
        daily,
        weekly,
        perOrder,
        now,
        now,
      );
    }
    return limitsOf(integrationId) as LimitRow;
  }

  limits(businessId: string, integrationId: string): Record<string, unknown> | null {
    const integration = integrationRow(businessId, integrationId);
    if (!integration) return null;
    const limits = limitsOf(integrationId);
    const today = sumPaid(integrationId, startOfUtcDay());
    const week = sumPaid(integrationId, startOfUtcWeek());
    return {
      integrationId,
      currency: integration.currency,
      dailyLimit: limits?.daily_limit ?? null,
      weeklyLimit: limits?.weekly_limit ?? null,
      perOrderLimit: limits?.per_order_limit ?? null,
      todayPaid: Number(today.toFixed(2)),
      weekPaid: Number(week.toFixed(2)),
    };
  }

  pauses(businessId: string): Array<Record<string, unknown>> {
    const rows = all<PauseRow>(
      "SELECT * FROM bank_pauses WHERE business_id = ? ORDER BY created_at DESC",
      businessId,
    );
    return rows.map((row) => ({
      id: row.id,
      integrationId: row.integration_id,
      reason: row.reason,
      until: row.until,
      createdAt: row.created_at,
      active: row.until === null || row.until > nowIso(),
    }));
  }

  addPause(
    businessId: string,
    input: { integrationId?: string | null; reason?: string | null; until?: string | null },
    actor: string | null,
  ): Record<string, unknown> {
    if (input.integrationId) {
      const integration = integrationRow(businessId, input.integrationId);
      if (!integration) throw new Error("integracion inexistente");
    }
    if (input.until && Number.isNaN(Date.parse(input.until))) {
      throw new Error("until debe ser una fecha ISO");
    }
    const id = newId("bpa");
    run(
      `INSERT INTO bank_pauses (id, business_id, integration_id, reason, until, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      id,
      businessId,
      input.integrationId ?? null,
      input.reason?.trim() || null,
      input.until ?? null,
      nowIso(),
    );
    audit("p2p.pause.create", { id, input }, businessId, actor);
    return this.pauses(businessId).find((row) => row.id === id) ?? { id };
  }

  resume(businessId: string, id: string, actor: string | null): void {
    const row = one<PauseRow>(
      "SELECT * FROM bank_pauses WHERE id = ? AND business_id = ?",
      id,
      businessId,
    );
    if (!row) throw new Error("pausa inexistente");
    run("DELETE FROM bank_pauses WHERE id = ?", id);
    audit("p2p.pause.resume", { id }, businessId, actor);
  }

  todayStats(businessId: string): Record<string, unknown> {
    const since = startOfUtcDay();
    const rows = all<BinanceOrderRow>(
      `SELECT * FROM binance_orders
        WHERE business_id = ? AND (
          (payment_status IS NOT NULL AND updated_at >= ?)
          OR (payment_status IS NULL AND UPPER(trade_type) = 'BUY'
              AND UPPER(status) IN ('TRADING', 'PENDING') AND created_at >= ?)
        )`,
      businessId,
      since,
      since,
    );
    let paid = 0;
    let paying = 0;
    let failed = 0;
    let needsDetails = 0;
    let pending = 0;
    let volume = 0;
    const byIntegration = new Map<string, { paid: number; volume: number }>();
    for (const row of rows) {
      const status = row.payment_status;
      if (status === "paid") {
        paid += 1;
        volume += Number(row.total_price ?? 0) || 0;
        if (row.integration_id) {
          const entry = byIntegration.get(row.integration_id) ?? { paid: 0, volume: 0 };
          entry.paid += 1;
          entry.volume += Number(row.total_price ?? 0) || 0;
          byIntegration.set(row.integration_id, entry);
        }
      } else if (status === "paying") paying += 1;
      else if (status === "error") failed += 1;
      else if (status === "needs_details") needsDetails += 1;
      else if (status === null) pending += 1;
    }
    const integrations = this.integrations(businessId).map((item) => ({
      id: item.id,
      payMethod: item.payMethod,
      bankLabel: item.bankLabel,
      autoPay: item.autoPay,
      paid: byIntegration.get(item.id)?.paid ?? 0,
      volume: Number((byIntegration.get(item.id)?.volume ?? 0).toFixed(2)),
    }));
    return {
      date: since.slice(0, 10),
      paid,
      paying,
      failed,
      needsDetails,
      pending,
      volume: Number(volume.toFixed(2)),
      integrations,
    };
  }

  adAutomation(businessId: string): Record<string, unknown> {
    const stats = this.todayStats(businessId) as { integrations?: Array<Record<string, unknown>> };
    return { byAd: [], byMethod: stats.integrations ?? [] };
  }

  queueHolds(businessId: string): Array<Record<string, unknown>> {
    const rows = all<{
      execution_id: string;
      order_id: string;
      account_ref: string;
      amount: string;
      currency: string;
      held_until: string | null;
      held_reason: string | null;
      reference: string | null;
    }>(
      `SELECT e.id AS execution_id, e.order_id, e.account_ref, o.amount, o.currency,
              e.held_until, e.held_reason, o.reference
         FROM executions e
         JOIN orders o ON o.external_id = e.order_id
        WHERE o.business_id = ? AND e.status = 'held'
        ORDER BY e.created_at DESC`,
      businessId,
    );
    return rows.map((row) => ({
      executionId: row.execution_id,
      orderId: row.order_id,
      accountRef: row.account_ref,
      amount: row.amount,
      currency: row.currency,
      reference: row.reference,
      heldUntil: row.held_until,
      heldReason: row.held_reason,
    }));
  }

  systemLimit(): Record<string, unknown> {
    const parsed = Number(config.systemPaymentLimit);
    return {
      limit: Number.isFinite(parsed) && parsed > 0 ? parsed : null,
      currency: null,
      source: config.systemPaymentLimit ? "config" : "none",
    };
  }

  byBinanceAccount(businessId: string, accountId: string): IntegrationView[] {
    return this.integrations(businessId).filter((item) => item.binanceAccountId === accountId);
  }

  async payOrder(
    orchestrator: Orchestrator,
    businessId: string,
    orderNumber: string,
    destination: Record<string, string> | null,
    integrationId: string | null,
    actor: string | null,
  ): Promise<{ executionId: string }> {
    const found = binanceService.findOrder(businessId, orderNumber);
    if (!found) throw new Error("orden inexistente");
    const integration = integrationForOrder(found.row, integrationId);
    if (!integration) throw new Error("no hay integracion para esa orden");
    const outcome = tryPay(orchestrator, found.row, integration, destination, actor ?? "panel");
    if (!outcome.ok) {
      const error = new Error(outcome.error ?? "no se pudo pagar");
      (error as Error & { code?: string }).code = outcome.code;
      throw error;
    }
    return { executionId: outcome.executionId ?? "" };
  }

  private afterPaid(row: BinanceOrderRow, receipt: string | null): void {
    try {
      chatService.receiptForOrder(row.business_id, row.account_id, row.order_number, receipt);
    } catch (error) {
      if (process.env.CHAT_DEBUG === "1") console.error("[chat] receipt error", error);
    }
    try {
      notifyBusiness(
        row.business_id,
        "orders",
        "Orden pagada",
        `Orden ${row.order_number} pagada por ${row.total_price ?? row.amount} ${row.fiat ?? ""}.`.trim(),
        {
          orderNumber: row.order_number,
          accountId: row.account_id,
          amount: row.amount,
          totalPrice: row.total_price,
        },
      );
    } catch (error) {
      if (process.env.CHAT_DEBUG === "1") console.error("[notifications] order paid error", error);
    }
    autoMessages.dispatch(row.business_id, row.account_id, row.order_number, "ORDER_PAID_BUY", {
      orderNumber: row.order_number,
      counterpart: row.counterpart,
      amount: row.amount,
      asset: row.asset,
      totalPrice: row.total_price,
      fiat: row.fiat,
      price: row.price,
    });
    if (!config.autoMarkPaid) return;
    void orderActions
      .request(row.business_id, row.account_id, row.order_number, "mark_paid", {}, "automation")
      .catch((error) => {
        if (process.env.CHAT_DEBUG === "1") console.error("[orders] mark_paid error", error);
      });
  }

  syncExecutions(): number {
    const rows = all<BinanceOrderRow>(
      `SELECT * FROM binance_orders
        WHERE payment_status IN ('paying', 'error') AND execution_id IS NOT NULL`,
    );
    const orderCharges = new Map<string, number>();
    const chargeFor = (businessId: string, orderNumber: string): void => {
      let amount = orderCharges.get(businessId);
      if (amount === undefined) {
        amount = subscriptionRow(businessId)?.credits_per_order_minor ?? 0;
        orderCharges.set(businessId, amount);
      }
      if (amount <= 0) return;
      const outcome = chargeOnce(businessId, amount, orderNumber, "subscription.order", "billing");
      if (!outcome.ok && process.env.P2P_DEBUG === "1") {
        console.error("[billing] no se pudo cobrar la orden", orderNumber, outcome.error);
      }
    };
    let changed = 0;
    for (const row of rows) {
      const execution = one<{ status: string; provider_payment_id: string | null; failure_code: string | null }>(
        `SELECT e.status, e.provider_payment_id, o.failure_code
           FROM executions e
           JOIN orders o ON o.external_id = e.order_id
          WHERE e.id = ?`,
        row.execution_id,
      );
      if (!execution) continue;
      if (execution.status === "paid" || execution.status === "completed") {
        run(
          `UPDATE binance_orders
              SET payment_status = 'paid', payment_error = NULL, paid_at = COALESCE(paid_at, ?),
                  receipt = COALESCE(?, receipt), updated_at = ?
            WHERE id = ?`,
          nowIso(),
          execution.provider_payment_id,
          nowIso(),
          row.id,
        );
        changed += 1;
        chargeFor(row.business_id, row.order_number);
        this.afterPaid(row, execution.provider_payment_id ?? null);
      } else if (execution.status === "already_sent") {
        run(
          `UPDATE binance_orders
              SET payment_status = 'paid', payment_error = 'already_sent',
                  paid_at = COALESCE(paid_at, ?), updated_at = ?
            WHERE id = ?`,
          nowIso(),
          nowIso(),
          row.id,
        );
        changed += 1;
      } else if (execution.status === "failed") {
        run(
          `UPDATE binance_orders
              SET payment_status = 'failed', payment_error = ?, updated_at = ?
            WHERE id = ?`,
          execution.failure_code ?? "failed",
          nowIso(),
          row.id,
        );
        changed += 1;
      }
    }
    return changed;
  }

  async tick(orchestrator: Orchestrator): Promise<number> {
    this.syncExecutions();
    const integrations = all<IntegrationRow>(
      "SELECT * FROM bank_integrations WHERE auto_pay = 1 AND is_active = 1",
    );
    const debug = process.env.P2P_DEBUG === "1";
    if (debug) console.log(`[p2p] tick integrations=${integrations.length}`);
    let paid = 0;
    for (const integration of integrations) {
      if (paid >= 10) break;
      if (activePause(integration.business_id, integration.id)) {
        if (debug) console.log(`[p2p] ${integration.id} pausada`);
        continue;
      }
      const candidates = all<BinanceOrderRow>(
        `SELECT * FROM binance_orders
          WHERE business_id = ? AND account_id = ?
            AND execution_id IS NULL AND payment_status IS NULL
            AND UPPER(trade_type) = 'BUY' AND UPPER(status) IN ('TRADING', 'PENDING')
          ORDER BY created_at ASC LIMIT 20`,
        integration.business_id,
        integration.binance_account_id,
      );
      if (debug) console.log(`[p2p] ${integration.id} candidatos=${candidates.length}`);
      for (const row of candidates) {
        if (paid >= 10) break;
        if (normalizeMethod(row.pay_method ?? "") !== integration.pay_method_key) continue;
        const account = accountRow(row.business_id, integration.account_ref);
        if (!account) continue;
        const destination = destinationFromPayInfo(row);
        const missing = missingFields(account.provider_code, integration.rail, destination);
        if (missing.length > 0) {
          markPayment(row, integration.id, "needs_details", `faltan campos: ${missing.join(", ")}`);
          continue;
        }
        const outcome = tryPay(orchestrator, row, integration, null, "automation");
        if (debug) {
          console.log(
            `[p2p] ${row.order_number} ok=${outcome.ok} code=${outcome.code ?? ""} error=${outcome.error ?? ""}`,
          );
        }
        if (outcome.ok) paid += 1;
      }
    }
    return paid;
  }
}

export const p2pPayments = new P2pPayments();
