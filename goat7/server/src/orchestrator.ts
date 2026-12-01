import { createHash, createPrivateKey, randomInt, sign, timingSafeEqual } from "node:crypto";
import { all, audit, json, newId, nowIso, one, run, tx } from "./db.ts";
import { logEmailCode } from "./mail.ts";
import { config } from "./config.ts";
import { parseAmount } from "./amount.ts";
import { charge, creditsView, topUp } from "./credits.ts";
import { verifyTotp } from "./totp.ts";
import {
  BANK_CATALOG,
  BANK_PACKAGES,
  androidSecretsForProvider,
  buildSteps,
  bankByProvider,
  railDef,
  railFieldsFor,
  railsForProvider,
  veBanks,
  webSecretsForProvider,
  type StepSpec,
  type WebSecretSpec,
} from "./rails.ts";
import {
  EVENTS,
  type AccountsAvailable,
  type ExecutionFinished,
  type Profile,
  type QueueConfirmRequired,
  type QueueStatus,
  type RailDef,
  type StepResult,
} from "./protocol.ts";

export interface Identity {
  userId: string;
  businessId: string;
  email: string;
  role: string;
}

export interface Transport {
  sendToDevice(fingerprint: string, event: string, data: unknown): boolean;
  sendToAccount(accountRef: string, event: string, data: unknown): boolean;
  sendToBusiness(businessId: string, event: string, data: unknown): void;
  pickDevice(businessId: string, preferred?: string | null): string | null;
  deviceOnline(businessId: string, fingerprint: string): boolean;
}

export type OpResult<T = undefined> =
  | { ok: true; value: T }
  | { ok: false; code: string; errors: string | string[]; event?: string };

export type PaymentInitiate = {
  accountRef: string;
  amount: string;
  executionRail: string;
  dryRun: boolean;
  twoFactorCode?: string;
  [key: string]: string | boolean | undefined;
};

interface BusinessRow {
  id: string;
  name: string;
  plan_name: string | null;
  plan_status: string;
  plan_end: string | null;
  credit_balance: number;
  credit_low: number;
  fee_minor: number;
  payments_enabled: number;
  twofa_method: string | null;
  thresholds: string;
}

interface AccountRow {
  account_ref: string;
  business_id: string;
  provider_code: string;
  bank_label: string;
  channel: string;
  rails: string;
  device_fingerprint: string | null;
}

interface OrderRow {
  external_id: string;
  business_id: string;
  account_ref: string;
  amount: string;
  currency: string;
  destination_account: string;
  destination_holder: string | null;
  destination_document: string | null;
  destination_bank_code: string | null;
  execution_rail: string;
  status: string;
  failure_code: string | null;
  reference: string | null;
}

interface ExecutionRow {
  id: string;
  order_id: string;
  account_ref: string;
  device_fingerprint: string | null;
  channel: string;
  status: string;
  dry_run: number;
  current_seq: number;
  retry_at: string | null;
  busy_retries: number;
  provider_payment_id: string | null;
}

interface StepRow {
  id: string;
  execution_id: string;
  seq: number;
  kind: string;
  special: string | null;
  payload: string;
  status: string;
  result: string | null;
  dispatched_at: string | null;
}

function businessOf(businessId: string): BusinessRow {
  const row = one<BusinessRow>("SELECT * FROM businesses WHERE id = ?", businessId);
  if (!row) throw new Error(`business inexistente: ${businessId}`);
  return row;
}

function signingPem(raw: string): string {
  const value = raw.trim();
  if (!value) throw new Error("clave de firma vacia");
  if (value.startsWith("-----BEGIN")) return value;
  return Buffer.from(value, "base64").toString("utf8");
}

/**
 * Sobre de firma de orden (fase 1b). La cadena canonica es byte-exacta y la comparte el agente:
 * `v1|externalId|amount|currency|destinationAccount|destinationBankCode|executionRail|signedAt`.
 * Sin `ORDER_SIGNING_KEY` el micro no firma y el agente solo registra el motivo.
 */
function orderEnvelope(order: OrderRow): Record<string, unknown> | undefined {
  if (!config.orderSigningKey) return undefined;
  const signedAt = nowIso();
  const canonical = [
    "v1",
    order.external_id,
    order.amount,
    order.currency,
    order.destination_account,
    order.destination_bank_code ?? "",
    order.execution_rail,
    signedAt,
  ].join("|");
  const key = createPrivateKey(signingPem(config.orderSigningKey));
  const signature = sign("sha256", Buffer.from(canonical, "utf8"), key).toString("base64");
  return { canonical, signature, signedAt };
}

function accountOf(businessId: string, accountRef: string): AccountRow | undefined {
  return one<AccountRow>(
    "SELECT * FROM accounts WHERE account_ref = ? AND business_id = ?",
    accountRef,
    businessId,
  );
}

function parseRails(raw: string): RailDef[] {
  return json<RailDef[]>(raw, []);
}

function accountView(row: AccountRow): AccountsAvailable["accounts"][number] {
  return {
    accountRef: row.account_ref,
    providerCode: row.provider_code,
    bankLabel: row.bank_label,
    channel: row.channel,
    rails: parseRails(row.rails).map((rail) => rail.code),
    ...(row.device_fingerprint ? { deviceFingerprint: row.device_fingerprint } : {}),
  };
}

interface StepPayload {
  args?: Record<string, unknown>;
  expected?: Record<string, unknown>;
  primitives?: unknown[];
  when?: { readKey: string; truthy?: boolean };
  retryOnFailure?: number;
  retryAttempts?: number;
}

function stepPayload(step: StepRow): StepPayload {
  return json<StepPayload>(step.payload, {});
}

function executionReads(executionId: string): Record<string, unknown> {
  const rows = all<{ result: string | null }>(
    "SELECT result FROM steps WHERE execution_id = ? AND status = 'completed' AND result IS NOT NULL",
    executionId,
  );
  const reads: Record<string, unknown> = {};
  for (const row of rows) {
    const parsed = json<{ reads?: Record<string, unknown> }>(row.result ?? "", {});
    Object.assign(reads, parsed.reads ?? {});
  }
  return reads;
}

function whenAllows(when: StepPayload["when"], reads: Record<string, unknown>): boolean {
  if (!when) return true;
  const value = reads[when.readKey];
  return when.truthy === false ? !value : Boolean(value);
}

function thresholdsOf(business: BusinessRow): Record<string, number> {
  return json<Record<string, number>>(business.thresholds, {});
}

const PAYMENT_CODE_TTL_MIN = 10;
const PAYMENT_CODE_MAX_ATTEMPTS = 5;

function hashPaymentCode(businessId: string, code: string): string {
  return createHash("sha256").update(`${businessId}:${code}`, "utf8").digest("hex");
}

type PaymentCodeCheck = "ok" | "invalid" | "expired" | "missing" | "locked";

function verifyPaymentCode(businessId: string, code: string): PaymentCodeCheck {
  const row = one<{ code_hash: string; expires_at: string; attempts: number }>(
    "SELECT code_hash, expires_at, attempts FROM payment_email_codes WHERE business_id = ?",
    businessId,
  );
  if (!row) return "missing";
  if (row.expires_at <= nowIso()) {
    run("DELETE FROM payment_email_codes WHERE business_id = ?", businessId);
    return "expired";
  }
  if (row.attempts >= PAYMENT_CODE_MAX_ATTEMPTS) {
    run("DELETE FROM payment_email_codes WHERE business_id = ?", businessId);
    return "locked";
  }
  const expected = Buffer.from(row.code_hash, "hex");
  const actual = Buffer.from(hashPaymentCode(businessId, code), "hex");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    run(
      "UPDATE payment_email_codes SET attempts = attempts + 1 WHERE business_id = ?",
      businessId,
    );
    return "invalid";
  }
  run("DELETE FROM payment_email_codes WHERE business_id = ?", businessId);
  return "ok";
}

function twoFactorOf(business: BusinessRow): AccountsAvailable["paymentTwoFactor"] {
  const method = business.twofa_method === "totp" || business.twofa_method === "email"
    ? business.twofa_method
    : null;
  return {
    manualPaymentsEnabled: business.payments_enabled === 1,
    thresholds: thresholdsOf(business),
    method,
  };
}

export class Orchestrator {
  private readonly transport: Transport;
  private readonly offlineSince = new Map<string, number>();

  constructor(transport: Transport) {
    this.transport = transport;
  }

  accounts(identity: Identity): AccountsAvailable {
    return this.accountsFor(identity.businessId);
  }

  accountsFor(businessId: string): AccountsAvailable {
    const business = businessOf(businessId);
    const rows = all<AccountRow>(
      "SELECT * FROM accounts WHERE business_id = ? ORDER BY created_at ASC",
      businessId,
    );
    const railFields: AccountsAvailable["railFields"] = {};
    const byProvider: AccountsAvailable["railFieldsByProvider"] = {};
    for (const row of rows) {
      for (const rail of parseRails(row.rails)) {
        railFields[rail.code] = {
          label: rail.label,
          currency: rail.currency,
          fields: rail.fields,
        };
        byProvider[row.provider_code] ??= {};
        byProvider[row.provider_code]![rail.code] = {
          label: rail.label,
          currency: rail.currency,
          fields: railFieldsFor(row.provider_code, rail.code),
        };
      }
    }
    return {
      accounts: rows.map(accountView),
      veBanks: veBanks(),
      railFields,
      railFieldsByProvider: byProvider,
      paymentTwoFactor: twoFactorOf(business),
      bankPackages: BANK_PACKAGES.slice(),
    };
  }

  profile(identity: Identity): Profile {
    const business = businessOf(identity.businessId);
    const owner = identity.role === "owner" || identity.role === "admin";
    return {
      user: { id: identity.userId, email: identity.email, role: identity.role },
      plan: business.plan_name
        ? {
            name: business.plan_name,
            status: business.plan_status,
            endDate: business.plan_end,
          }
        : null,
      credits: owner ? creditsView(identity.businessId, "VES") : null,
      paymentTwoFactor: twoFactorOf(business),
    };
  }

  /** `payment.2fa.request`: con método email emite un código nuevo y lo entrega por EMAIL_CODE_FILE. */
  requestPaymentCode(identity: Identity): { status: string; remainingSeconds?: number } {
    const business = businessOf(identity.businessId);
    if (business.twofa_method !== "email") {
      return { status: business.twofa_method === "totp" ? "totp_enabled" : "unavailable" };
    }
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    run("DELETE FROM payment_email_codes WHERE business_id = ?", business.id);
    run(
      `INSERT INTO payment_email_codes (business_id, code_hash, expires_at, attempts, created_at)
       VALUES (?, ?, ?, 0, ?)`,
      business.id,
      hashPaymentCode(business.id, code),
      new Date(Date.now() + PAYMENT_CODE_TTL_MIN * 60_000).toISOString(),
      nowIso(),
    );
    logEmailCode(identity.email, code);
    audit("payment.2fa.email_code", {}, identity.businessId, identity.email);
    return { status: "email_sent", remainingSeconds: PAYMENT_CODE_TTL_MIN * 60 };
  }

  announceDevices(identity: Identity, devices: Array<Record<string, unknown>>, capabilities: string[] = []): void {
    tx(() => {
      run("UPDATE devices SET online = 0 WHERE business_id = ?", identity.businessId);
      for (const device of devices) {
        const fingerprint = String(device.fingerprint ?? "");
        if (!fingerprint) continue;
        const existing = one<{ fingerprint: string }>(
          "SELECT fingerprint FROM devices WHERE fingerprint = ?",
          fingerprint,
        );
        if (existing) {
          run(
            `UPDATE devices SET business_id = ?, serial = ?, label = ?, alias = ?, device_type = ?,
               online = ?, packages = ?, capabilities = ?, last_seen = ? WHERE fingerprint = ?`,
            identity.businessId,
            String(device.serial ?? ""),
            String(device.label ?? ""),
            String(device.alias ?? ""),
            String(device.deviceType ?? ""),
            device.online ? 1 : 0,
            JSON.stringify(device.packages ?? []),
            JSON.stringify(capabilities),
            nowIso(),
            fingerprint,
          );
        } else {
          run(
            `INSERT INTO devices
              (fingerprint, business_id, serial, label, alias, device_type, online, packages, capabilities, last_seen, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            fingerprint,
            identity.businessId,
            String(device.serial ?? ""),
            String(device.label ?? ""),
            String(device.alias ?? ""),
            String(device.deviceType ?? ""),
            device.online ? 1 : 0,
            JSON.stringify(device.packages ?? []),
            JSON.stringify(capabilities),
            nowIso(),
            nowIso(),
          );
        }
      }
    });
    audit("devices.announce", { devices, capabilities }, identity.businessId, identity.email);
    this.transport.sendToBusiness(identity.businessId, EVENTS.accountsAvailable, this.accounts(identity));
    this.sendCredentialsNeeded(identity.businessId);
    this.sendQueueStatus(identity.businessId);
    this.resume(identity.businessId);
  }

  /** Slots de secreto de las cuentas web del negocio. `null` si no hay ninguna. */
  webCredentials(businessId: string): { secrets: Array<WebSecretSpec & { accountRef: string }> } | null {
    const rows = all<{ account_ref: string; provider_code: string }>(
      "SELECT account_ref, provider_code FROM accounts WHERE business_id = ? AND channel = 'BROWSER' ORDER BY created_at ASC",
      businessId,
    );
    const secrets = rows.flatMap((row) =>
      webSecretsForProvider(row.provider_code).map((spec) => ({ ...spec, accountRef: row.account_ref })),
    );
    return secrets.length > 0 ? { secrets } : null;
  }

  /** Slots de secreto de las cuentas Android del negocio, con el teléfono si ya está fijado. */
  androidCredentials(
    businessId: string,
  ): { secrets: Array<WebSecretSpec & { deviceFingerprint?: string }> } | null {
    const rows = all<{ provider_code: string; device_fingerprint: string | null }>(
      `SELECT provider_code, device_fingerprint FROM accounts
        WHERE business_id = ? AND channel = 'ANDROID' ORDER BY created_at ASC`,
      businessId,
    );
    const secrets = rows.flatMap((row) =>
      androidSecretsForProvider(row.provider_code).map((spec) => ({
        ...spec,
        ...(row.device_fingerprint ? { deviceFingerprint: row.device_fingerprint } : {}),
      })),
    );
    return secrets.length > 0 ? { secrets } : null;
  }

  sendCredentialsNeeded(businessId: string): void {
    const web = this.webCredentials(businessId)?.secrets ?? [];
    const android = this.androidCredentials(businessId)?.secrets ?? [];
    const secrets = [...web, ...android];
    if (secrets.length > 0) {
      this.transport.sendToBusiness(businessId, EVENTS.credentialsNeeded, { secrets });
    }
  }

  pushAccounts(businessId: string): void {
    this.transport.sendToBusiness(businessId, EVENTS.accountsAvailable, this.accountsFor(businessId));
  }

  initiate(
    identity: Identity,
    data: PaymentInitiate,
    options: { automated?: boolean } = {},
  ): OpResult<{ executionId: string; orderId: string }> {
    const business = businessOf(identity.businessId);
    if (business.payments_enabled !== 1) {
      return { ok: false, code: "DISABLED", errors: "los pagos desde la app estan apagados", event: EVENTS.paymentInitiate };
    }
    if (business.plan_status !== "trial" && business.plan_status !== "active") {
      return { ok: false, code: "PLAN_INACTIVE", errors: "el plan no esta activo", event: EVENTS.paymentInitiate };
    }
    if (business.plan_end && business.plan_end < nowIso()) {
      return { ok: false, code: "PLAN_INACTIVE", errors: "el plan vencio", event: EVENTS.paymentInitiate };
    }

    const account = accountOf(identity.businessId, data.accountRef);
    if (!account) {
      return { ok: false, code: "ACCOUNT_NOT_FOUND", errors: "cuenta inexistente", event: EVENTS.paymentInitiate };
    }
    const rail = parseRails(account.rails).find((item) => item.code === data.executionRail);
    if (!rail) {
      return { ok: false, code: "RAIL_NOT_ALLOWED", errors: "riel no disponible para esta cuenta", event: EVENTS.paymentInitiate };
    }

    const parsed = parseAmount(data.amount, rail.currency);
    if (!parsed.ok) {
      return { ok: false, code: "VALIDATION", errors: parsed.error, event: EVENTS.paymentInitiate };
    }

    const destination: Record<string, string> = {};
    const missing: string[] = [];
    for (const field of railFieldsFor(account.provider_code, rail.code)) {
      const value = data[field.key];
      if (typeof value === "string" && value.trim()) {
        destination[field.key] = value.trim();
      } else if (field.required) {
        missing.push(field.key);
      }
    }
    if (missing.length > 0) {
      return {
        ok: false,
        code: "VALIDATION",
        errors: `faltan campos: ${missing.join(", ")}`,
        event: EVENTS.paymentInitiate,
      };
    }

    const thresholds = thresholdsOf(business);
    const threshold = thresholds[rail.currency];
    const amountNumber = Number(parsed.canonical);
    const needsCode = threshold === undefined || amountNumber >= threshold;
    if (needsCode && !options.automated) {
      if (!data.twoFactorCode) {
        return {
          ok: false,
          code: "TWO_FACTOR_REQUIRED",
          errors: "este pago pide tu codigo de verificacion",
          event: EVENTS.paymentInitiate,
        };
      }
      if (business.twofa_method === "email") {
        const check = verifyPaymentCode(business.id, data.twoFactorCode);
        if (check === "invalid") {
          return {
            ok: false,
            code: "INVALID_2FA",
            errors: "codigo invalido o vencido",
            event: EVENTS.paymentInitiate,
          };
        }
        if (check !== "ok") {
          return {
            ok: false,
            code: "TWO_FACTOR_REQUIRED",
            errors: "pedi un codigo nuevo por email",
            event: EVENTS.paymentInitiate,
          };
        }
      } else if (business.twofa_method !== "totp") {
        return {
          ok: false,
          code: "TWO_FACTOR_UNAVAILABLE",
          errors: "no pudimos validar el codigo",
          event: EVENTS.paymentInitiate,
        };
      } else {
        const user = one<{ totp_secret: string | null }>("SELECT totp_secret FROM users WHERE id = ?", identity.userId);
        if (!user?.totp_secret) {
          return {
            ok: false,
            code: "TWO_FACTOR_UNAVAILABLE",
            errors: "no hay semilla TOTP configurada",
            event: EVENTS.paymentInitiate,
          };
        }
        if (!verifyTotp(user.totp_secret, data.twoFactorCode)) {
          return { ok: false, code: "INVALID_2FA", errors: "codigo invalido o vencido", event: EVENTS.paymentInitiate };
        }
      }
    }

    const fee = business.fee_minor;
    if (fee > 0 && !data.dryRun && business.credit_balance < fee) {
      return {
        ok: false,
        code: "INSUFFICIENT_CREDITS",
        errors: "no hay creditos suficientes",
        event: EVENTS.paymentInitiate,
      };
    }

    const orderId = newId("ord");
    const executionId = newId("exe");
    const reference = orderId.slice(-8).toUpperCase();
    const steps = buildSteps(rail, {
      providerCode: account.provider_code,
      accountRef: account.account_ref,
      amount: parsed.canonical,
      currency: rail.currency,
      dryRun: data.dryRun,
      orderRef: reference,
      destination,
    });

    if (fee > 0 && !data.dryRun) {
      const reserved = charge(identity.businessId, fee, orderId, identity.email);
      if (!reserved.ok) {
        return {
          ok: false,
          code: "INSUFFICIENT_CREDITS",
          errors: "no hay creditos suficientes",
          event: EVENTS.paymentInitiate,
        };
      }
    }

    try {
      tx(() => {
        run(
          `INSERT INTO orders
            (external_id, business_id, account_ref, amount, currency, destination_account, destination_holder,
             destination_document, destination_bank_code, execution_rail, status, reference, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`,
          orderId,
          identity.businessId,
          account.account_ref,
          parsed.canonical,
          rail.currency,
          destination.destinationAccount ?? "",
          destination.destinationHolder ?? null,
          destination.destinationDocument ?? null,
          destination.destinationBankCode ?? null,
          rail.code,
          reference,
          nowIso(),
          nowIso(),
        );
        run(
          `INSERT INTO executions
            (id, order_id, account_ref, device_fingerprint, channel, status, dry_run, current_seq, created_at)
           VALUES (?, ?, ?, ?, ?, 'queued', ?, 0, ?)`,
          executionId,
          orderId,
          account.account_ref,
          account.device_fingerprint,
          account.channel,
          data.dryRun ? 1 : 0,
          nowIso(),
        );
        steps.forEach((step, index) => {
          run(
            `INSERT INTO steps (id, execution_id, seq, kind, special, payload, status)
             VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
            newId("stp"),
            executionId,
            index + 1,
            step.kind,
            step.special ?? null,
            JSON.stringify({
              args: step.args,
              expected: step.expected,
              primitives: step.primitives,
              ...(step.when ? { when: step.when } : {}),
              ...(step.retryOnFailure ? { retryOnFailure: step.retryOnFailure } : {}),
            }),
          );
        });
      });
    } catch (error) {
      if (fee > 0 && !data.dryRun) {
        topUp(identity.businessId, fee, `devolucion alta fallida ${orderId}`, "system", orderId);
      }
      throw error;
    }

    audit("payment.initiate", { orderId, executionId, data, automated: options.automated === true }, identity.businessId, identity.email);
    this.startOrQueue(executionId);
    this.sendQueueStatus(identity.businessId);
    return { ok: true, value: { executionId, orderId } };
  }

  onStepResult(identity: Identity, result: StepResult): void {
    const step = one<StepRow>(
      "SELECT * FROM steps WHERE id = ? AND execution_id = ?",
      result.stepId,
      result.executionId,
    );
    if (!step) return;
    if (step.status === "completed" || step.status === "failed") return;
    const execution = one<ExecutionRow>("SELECT * FROM executions WHERE id = ?", result.executionId);
    if (!execution || execution.status !== "running") return;

    const busyType = result.ok ? "" : (result.error?.type ?? "");
    if (busyType === "DeviceBusy") {
      const retries = Number(execution.busy_retries ?? 0) + 1;
      if (retries > config.busyRetryMax) {
        run(
          "UPDATE steps SET status = 'failed', result = ?, completed_at = ? WHERE id = ?",
          JSON.stringify(result),
          nowIso(),
          step.id,
        );
        this.finish(execution, "failed", "DeviceBusy");
        return;
      }
      const retryAt = new Date(Date.now() + config.busyRetryMs).toISOString();
      run("UPDATE steps SET dispatched_at = NULL WHERE id = ?", step.id);
      run(
        "UPDATE executions SET status = 'queued', retry_at = ?, busy_retries = ? WHERE id = ?",
        retryAt,
        retries,
        execution.id,
      );
      audit(
        "step.busy.retry",
        { executionId: execution.id, stepId: step.id, retries, retryAt },
        identity.businessId,
        identity.email,
      );
      return;
    }

    const payload = stepPayload(step);

    // Un paso puede pedir un reintento propio (login de BDV). No se marca fallido ni se toca la
    // cola: se limpia `dispatched_at` y se vuelve a mandar el mismo paso.
    if (!result.ok && step.kind !== "receipt") {
      const maxRetries = Number(payload.retryOnFailure ?? 0);
      const used = Number(payload.retryAttempts ?? 0);
      if (maxRetries > used) {
        run(
          "UPDATE steps SET payload = ?, dispatched_at = NULL WHERE id = ?",
          JSON.stringify({ ...payload, retryAttempts: used + 1 }),
          step.id,
        );
        audit(
          "step.retry",
          { executionId: execution.id, stepId: step.id, attempt: used + 1 },
          identity.businessId,
          identity.email,
        );
        this.dispatch(execution.id);
        return;
      }
    }

    run(
      "UPDATE steps SET status = ?, result = ?, completed_at = ? WHERE id = ?",
      result.ok ? "completed" : "failed",
      JSON.stringify(result),
      nowIso(),
      step.id,
    );
    if (result.ok) {
      run(
        "UPDATE executions SET busy_retries = 0, retry_at = NULL WHERE id = ?",
        execution.id,
      );
    }

    // El comprobante es evidencia: si falla la captura, el pago ya salio y no se revierte.
    if (step.kind === "receipt") {
      const fresh = one<ExecutionRow>("SELECT * FROM executions WHERE id = ?", execution.id) ?? execution;
      this.finish(fresh, "completed", null, fresh.provider_payment_id ?? null);
      return;
    }

    if (!result.ok) {
      const code = result.error?.type ?? "step_failed";
      this.finish(execution, "failed", code);
      return;
    }

    if (step.kind === "confirm") {
      if (execution.dry_run === 1) {
        this.finish(execution, "completed", null);
        return;
      }
      if (result.terminalStatus === "failed") {
        const reason = result.failureReason ?? "confirm_failed";
        this.finish(execution, reason === "already_sent" ? "already_sent" : "failed", reason);
        return;
      }
      const next = one<StepRow>(
        "SELECT * FROM steps WHERE execution_id = ? AND seq = ?",
        execution.id,
        step.seq + 1,
      );
      if (next?.kind === "receipt") {
        run(
          `UPDATE executions
              SET current_seq = ?, provider_payment_id = COALESCE(?, provider_payment_id)
            WHERE id = ?`,
          next.seq,
          result.providerPaymentId ?? null,
          execution.id,
        );
        this.dispatch(execution.id);
        return;
      }
      this.finish(execution, "completed", null, result.providerPaymentId ?? null);
      return;
    }

    const nextSeq = step.seq + 1;
    const next = one<StepRow>(
      "SELECT * FROM steps WHERE execution_id = ? AND seq = ?",
      execution.id,
      nextSeq,
    );
    if (!next) {
      this.finish(execution, "completed", null);
      return;
    }
    run("UPDATE executions SET current_seq = ? WHERE id = ?", nextSeq, execution.id);
    this.dispatch(execution.id);
  }

  private startOrQueue(executionId: string): void {
    const execution = one<ExecutionRow>("SELECT * FROM executions WHERE id = ?", executionId);
    if (!execution || execution.status !== "queued") return;
    if (execution.retry_at && execution.retry_at > nowIso()) return;
    const active = one<{ id: string }>(
      "SELECT id FROM executions WHERE account_ref = ? AND status = 'running' LIMIT 1",
      execution.account_ref,
    );
    if (active) return;
    run(
      `UPDATE executions
          SET status = 'running',
              current_seq = CASE WHEN current_seq = 0 THEN 1 ELSE current_seq END,
              retry_at = NULL
        WHERE id = ?`,
      execution.id,
    );
    this.dispatch(execution.id);
  }

  private dispatch(executionId: string): void {
    const execution = one<ExecutionRow>("SELECT * FROM executions WHERE id = ?", executionId);
    if (!execution || execution.status !== "running") return;
    let seq = execution.current_seq;
    let step = one<StepRow>(
      "SELECT * FROM steps WHERE execution_id = ? AND seq = ?",
      execution.id,
      seq,
    );
    // Pasos condicionados a una lectura previa (login si no hay sesion, cuenta a debitar si esta
    // vacia). Se saltan sin mandarlos y se sigue con el proximo.
    while (step) {
      const gate = stepPayload(step).when;
      if (whenAllows(gate, executionReads(execution.id))) break;
      run("UPDATE steps SET status = 'skipped', completed_at = ? WHERE id = ?", nowIso(), step.id);
      seq += 1;
      run("UPDATE executions SET current_seq = ? WHERE id = ?", seq, execution.id);
      step = one<StepRow>("SELECT * FROM steps WHERE execution_id = ? AND seq = ?", execution.id, seq);
    }
    if (!step) {
      this.finish(execution, "completed", null);
      return;
    }
    if (step.dispatched_at) return;

    const order = one<OrderRow>("SELECT * FROM orders WHERE external_id = ?", execution.order_id);
    if (!order) return;
    const account = one<AccountRow>("SELECT * FROM accounts WHERE account_ref = ?", execution.account_ref);
    if (!account) return;

    const isWeb = execution.channel === "BROWSER";
    let device: string | null = null;
    if (!isWeb) {
      device =
        execution.device_fingerprint ??
        account.device_fingerprint ??
        this.transport.pickDevice(order.business_id, null);
      if (!device) {
        this.hold(execution);
        return;
      }
    }

    const payload = json<{ args?: Record<string, unknown>; expected?: Record<string, unknown>; primitives?: unknown[] }>(
      step.payload,
      {},
    );
    const data = {
      executionId: execution.id,
      stepId: step.id,
      ...(step.special ? { special: step.special } : {}),
      ...(payload.args ? { args: payload.args } : {}),
      ...(payload.expected ? { expected: payload.expected } : {}),
      ...(payload.primitives ? { primitives: payload.primitives } : {}),
      ...(step.kind === "confirm"
        ? {
            orderSignature: orderEnvelope(order),
            orderMeta: {
              externalId: order.external_id,
              amount: order.amount,
              currency: order.currency,
              destinationAccount: order.destination_account,
              destinationBankCode: order.destination_bank_code ?? "",
              executionRail: order.execution_rail,
            },
          }
        : {}),
      dryRun: execution.dry_run === 1,
      ...(isWeb
        ? { accountRef: execution.account_ref, channel: "BROWSER" }
        : { deviceFingerprint: device }),
      timeoutMs: config.stepTimeoutMs,
    };
    const sent = isWeb
      ? this.transport.sendToAccount(execution.account_ref, EVENTS.stepExecute, data)
      : this.transport.sendToDevice(device as string, EVENTS.stepExecute, data);
    if (!sent) {
      this.hold(execution);
      return;
    }
    run("UPDATE steps SET dispatched_at = ? WHERE id = ?", nowIso(), step.id);
  }

  private hold(execution: ExecutionRow): void {
    const order = one<{ business_id: string }>(
      "SELECT business_id FROM orders WHERE external_id = ?",
      execution.order_id,
    );
    if (!order) return;
    const until = new Date(Date.now() + config.queueHoldTtlMs).toISOString();
    run(
      "UPDATE executions SET status = 'held', held_until = ?, held_reason = 'no_route' WHERE id = ? AND status = 'running'",
      until,
      execution.id,
    );
    audit("queue.hold", { executionId: execution.id, until }, order.business_id, "system");
  }

  private finish(
    execution: ExecutionRow,
    status: "completed" | "failed" | "already_sent",
    failureCode: string | null,
    providerPaymentId: string | null = null,
  ): void {
    const order = one<OrderRow>("SELECT * FROM orders WHERE external_id = ?", execution.order_id);
    if (!order) return;
    const business = businessOf(order.business_id);
    const dryRun = execution.dry_run === 1;
    const finalStatus = dryRun && status === "completed" ? "dry_run" : status;
    const orderStatus =
      finalStatus === "completed" ? "paid" : finalStatus === "already_sent" ? "already_sent" : finalStatus === "dry_run" ? "dry_run" : "failed";

    tx(() => {
      run(
        `UPDATE executions
            SET status = ?, finished_at = ?, provider_payment_id = COALESCE(?, provider_payment_id)
          WHERE id = ?`,
        finalStatus,
        nowIso(),
        providerPaymentId,
        execution.id,
      );
      run(
        "UPDATE orders SET status = ?, failure_code = ?, updated_at = ? WHERE external_id = ?",
        orderStatus,
        failureCode,
        nowIso(),
        order.external_id,
      );
      audit(
        "execution.finished",
        { executionId: execution.id, status: finalStatus, failureCode, providerPaymentId },
        business.id,
        "system",
      );
    });

    if (!dryRun && finalStatus === "failed" && business.fee_minor > 0) {
      topUp(
        business.id,
        business.fee_minor,
        `devolucion orden ${order.external_id}`,
        "system",
        order.external_id,
      );
    }

    const data: ExecutionFinished = {
      status: finalStatus,
      ...(failureCode ? { failureCode } : {}),
      reference: order.reference ?? order.external_id,
      currency: order.currency,
      amount: order.amount,
      ...(execution.device_fingerprint ? { deviceFingerprint: execution.device_fingerprint } : {}),
    };
    this.transport.sendToBusiness(business.id, EVENTS.executionFinished, data);
    this.sendQueueStatus(business.id);
    this.startNext(order.account_ref, business.id);
  }

  private startNext(accountRef: string, businessId: string): void {
    const next = one<{ id: string }>(
      `SELECT id FROM executions
        WHERE account_ref = ? AND status = 'queued'
          AND (retry_at IS NULL OR retry_at <= ?)
        ORDER BY created_at ASC LIMIT 1`,
      accountRef,
      nowIso(),
    );
    if (!next) return;
    audit("execution.start", { executionId: next.id }, businessId, "system");
    this.startOrQueue(next.id);
  }

  resume(businessId: string): void {
    this.releaseNoRoute(businessId);
    const rows = all<ExecutionRow>(
      "SELECT * FROM executions WHERE status = 'running' ORDER BY created_at ASC",
    );
    for (const execution of rows) {
      const order = one<OrderRow>("SELECT * FROM orders WHERE external_id = ?", execution.order_id);
      if (order?.business_id !== businessId) continue;
      this.dispatch(execution.id);
    }
  }

  sendQueueStatus(businessId: string): void {
    const pending = one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM executions WHERE status = 'queued' AND order_id IN (SELECT external_id FROM orders WHERE business_id = ?)",
      businessId,
    );
    const active = one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM executions WHERE status = 'running' AND order_id IN (SELECT external_id FROM orders WHERE business_id = ?)",
      businessId,
    );
    const waitingRows = all<{
      id: string;
      destination_holder: string | null;
      destination_account: string;
      currency: string;
      amount: string;
      reference: string | null;
    }>(
      `SELECT e.id, o.destination_holder, o.destination_account, o.currency, o.amount, o.reference
         FROM executions e JOIN orders o ON o.external_id = e.order_id
        WHERE e.status = 'queued' AND o.business_id = ?
        ORDER BY e.created_at ASC LIMIT 50`,
      businessId,
    );
    const data: QueueStatus = {
      pending: Number(pending?.n ?? 0),
      active: Number(active?.n ?? 0),
      waiting: waitingRows.map((row) => ({
        executionId: row.id,
        destinationHolder: row.destination_holder ?? row.destination_account,
        destinationAccount: row.destination_account,
        currency: row.currency,
        amount: row.amount,
        reference: row.reference ?? "",
      })),
    };
    this.transport.sendToBusiness(businessId, EVENTS.queueStatus, data);
  }

  onBusinessOffline(businessId: string): void {
    const existingRow = one<{ offline_since: number }>(
      "SELECT offline_since FROM business_offline_state WHERE business_id = ?",
      businessId,
    );
    if (this.offlineSince.has(businessId) || existingRow) return;
    const since = Date.now();
    this.offlineSince.set(businessId, since);
    run(
      `INSERT INTO business_offline_state (business_id, offline_since, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT (business_id) DO NOTHING`,
      businessId,
      since,
      nowIso(),
    );
    const until = new Date(since + config.queueHoldTtlMs).toISOString();
    const rows = all<{ id: string }>(
      `SELECT e.id
         FROM executions e JOIN orders o ON o.external_id = e.order_id
        WHERE o.business_id = ? AND (
          e.status = 'queued'
          OR (e.status = 'running' AND NOT EXISTS (
            SELECT 1 FROM steps s
             WHERE s.execution_id = e.id AND s.seq = e.current_seq AND s.dispatched_at IS NOT NULL
          ))
        )`,
      businessId,
    );
    for (const row of rows) {
      run(
        "UPDATE executions SET status = 'held', held_until = ?, held_reason = 'offline' WHERE id = ?",
        until,
        row.id,
      );
    }
    if (rows.length > 0) {
      audit("queue.offline.hold", { count: rows.length, until }, businessId, "system");
    }
  }

  onBusinessOnline(businessId: string): void {
    const persisted = one<{ offline_since: number }>(
      "SELECT offline_since FROM business_offline_state WHERE business_id = ?",
      businessId,
    );
    const since = this.offlineSince.get(businessId) ?? persisted?.offline_since;
    this.offlineSince.delete(businessId);
    run("DELETE FROM business_offline_state WHERE business_id = ?", businessId);
    const held = this.heldRows(businessId, "offline");
    if (held.length === 0) return;
    const outageMs = since ? Date.now() - since : config.offlineThresholdMs;
    if (outageMs >= config.offlineThresholdMs) {
      const data: QueueConfirmRequired = {
        items: held.map((row) => ({
          executionId: row.id,
          destinationHolder: row.destination_holder ?? row.destination_account,
          destinationAccount: row.destination_account,
          currency: row.currency,
          amount: row.amount,
          reference: row.reference ?? "",
          dryRun: row.dry_run === 1,
        })),
        offlineThresholdMs: config.offlineThresholdMs,
      };
      this.transport.sendToBusiness(businessId, EVENTS.queueConfirmRequired, data);
      audit("queue.confirm_required", { count: data.items.length, outageMs }, businessId, "system");
      return;
    }
    for (const row of held) this.releaseHeld(row.id);
    for (const row of held) this.startOrQueue(row.id);
    this.sendQueueStatus(businessId);
  }

  confirmQueue(
    identity: Identity,
    execute: string[],
    discard: string[],
  ): OpResult<{ executed: number; discarded: number }> {
    const executeSet = new Set(execute);
    const held = this.heldRows(identity.businessId, "offline");
    let executed = 0;
    let discarded = 0;
    for (const row of held) {
      if (executeSet.has(row.id)) {
        this.releaseHeld(row.id);
        this.startOrQueue(row.id);
        executed += 1;
      } else {
        const execution = one<ExecutionRow>("SELECT * FROM executions WHERE id = ?", row.id);
        if (execution) this.finish(execution, "failed", "operator_discarded");
        discarded += 1;
      }
    }
    audit(
      "queue.confirmed",
      { executed, discarded, requestedDiscard: discard.length },
      identity.businessId,
      identity.email,
    );
    this.sendQueueStatus(identity.businessId);
    return { ok: true, value: { executed, discarded } };
  }

  sweepHeld(): number {
    const rows = all<{ id: string }>(
      "SELECT id FROM executions WHERE status = 'held' AND held_until IS NOT NULL AND held_until <= ?",
      nowIso(),
    );
    for (const row of rows) {
      const execution = one<ExecutionRow>("SELECT * FROM executions WHERE id = ?", row.id);
      if (execution) this.finish(execution, "failed", "queue_expired");
    }
    return rows.length;
  }

  /** Reintenta los `DeviceBusy` cuando vence su espera. */
  sweepRetries(): number {
    const rows = all<{ id: string }>(
      `SELECT id FROM executions
        WHERE status = 'queued' AND retry_at IS NOT NULL AND retry_at <= ?
        ORDER BY created_at ASC LIMIT 200`,
      nowIso(),
    );
    for (const row of rows) this.startOrQueue(row.id);
    return rows.length;
  }

  private heldRows(
    businessId: string,
    reason: "offline" | null = null,
  ): Array<{
    id: string;
    destination_holder: string | null;
    destination_account: string;
    currency: string;
    amount: string;
    reference: string | null;
    dry_run: number;
  }> {
    const filter =
      reason === "offline" ? "AND (e.held_reason = 'offline' OR e.held_reason IS NULL)" : "";
    return all(
      `SELECT e.id, e.dry_run, o.destination_holder, o.destination_account, o.currency, o.amount, o.reference
         FROM executions e JOIN orders o ON o.external_id = e.order_id
        WHERE e.status = 'held' ${filter} AND o.business_id = ?
        ORDER BY e.created_at ASC LIMIT 500`,
      businessId,
    );
  }

  private releaseHeld(executionId: string): void {
    run(
      "UPDATE executions SET status = 'queued', held_until = NULL, held_reason = NULL WHERE id = ? AND status = 'held'",
      executionId,
    );
  }

  /**
   * Suelta los retenidos por falta de ruta (teléfono o cuenta web sin dueño) cuando la ruta
   * aparece. Los retenidos por caída (`offline`) no se tocan: esos piden confirmación del operador.
   */
  private releaseNoRoute(businessId: string): void {
    const rows = all<{ id: string }>(
      `SELECT e.id FROM executions e JOIN orders o ON o.external_id = e.order_id
        WHERE o.business_id = ? AND e.status = 'held' AND e.held_reason = 'no_route'`,
      businessId,
    );
    if (rows.length === 0) return;
    for (const row of rows) this.releaseHeld(row.id);
    for (const row of rows) this.startOrQueue(row.id);
    audit("queue.no_route.released", { count: rows.length }, businessId, "system");
  }

  setThresholds(identity: Identity, thresholds: Record<string, number>, code?: string): OpResult<Record<string, number>> {
    const business = businessOf(identity.businessId);
    const current = thresholdsOf(business);
    const raising = Object.entries(thresholds).some(([currency, value]) => value > (current[currency] ?? 0));
    if (raising) {
      if (!code) {
        return { ok: false, code: "TWO_FACTOR_REQUIRED", errors: "subir el umbral pide tu codigo", event: EVENTS.payment2faThresholdsSet };
      }
      if (business.twofa_method !== "totp") {
        return { ok: false, code: "UNAVAILABLE", errors: "no hay 2FA configurado", event: EVENTS.payment2faThresholdsSet };
      }
      const user = one<{ totp_secret: string | null }>("SELECT totp_secret FROM users WHERE id = ?", identity.userId);
      if (!user?.totp_secret || !verifyTotp(user.totp_secret, code)) {
        return { ok: false, code: "INVALID_2FA", errors: "codigo invalido o vencido", event: EVENTS.payment2faThresholdsSet };
      }
    }
    const next = { ...current, ...thresholds };
    run("UPDATE businesses SET thresholds = ? WHERE id = ?", JSON.stringify(next), identity.businessId);
    audit("payment.2fa.thresholds.set", next, identity.businessId, identity.email);
    this.transport.sendToBusiness(identity.businessId, EVENTS.payment2faThresholds, next);
    return { ok: true, value: next };
  }

  banks(identity: Identity): Array<Record<string, unknown>> {
    const devices = all<{ packages: string }>("SELECT packages FROM devices WHERE business_id = ?", identity.businessId);
    const installed = new Set<string>();
    for (const device of devices) {
      for (const pkg of json<string[]>(device.packages, [])) installed.add(pkg);
    }
    return BANK_CATALOG.map((bank) => ({
      providerCode: bank.providerCode,
      name: bank.name,
      appPackage: bank.appPackage,
      installedOn: installed.has(bank.appPackage) ? ["*"] : [],
    }));
  }

  createAccount(identity: Identity, providerCode: string, deviceFingerprint: string, label?: string): OpResult<{ accountRef: string }> {
    const bank = bankByProvider(providerCode);
    if (!bank) {
      return { ok: false, code: "BANK_NOT_ALLOWED", errors: "banco desconocido", event: EVENTS.bankAccountCreate };
    }
    const device = one<{ fingerprint: string }>(
      "SELECT fingerprint FROM devices WHERE fingerprint = ? AND business_id = ?",
      deviceFingerprint,
      identity.businessId,
    );
    if (!device) {
      return { ok: false, code: "DEVICE_NOT_ANNOUNCED", errors: "telefono no anunciado", event: EVENTS.bankAccountCreate };
    }
    const existing = one<{ account_ref: string }>(
      "SELECT account_ref FROM accounts WHERE device_fingerprint = ? AND provider_code = ?",
      deviceFingerprint,
      providerCode,
    );
    if (existing) {
      return { ok: false, code: "DEVICE_CONFLICT", errors: "telefono vinculado a otra cuenta", event: EVENTS.bankAccountCreate };
    }
    const accountRef = newId("acc");
    const rails = railsForProvider(providerCode)
      .map((code) => railDef(code))
      .filter((rail): rail is RailDef => Boolean(rail));
    run(
      `INSERT INTO accounts (account_ref, business_id, provider_code, bank_label, channel, rails, device_fingerprint, created_at)
       VALUES (?, ?, ?, ?, 'ANDROID', ?, ?, ?)`,
      accountRef,
      identity.businessId,
      providerCode,
      label ?? bank.name,
      JSON.stringify(rails),
      deviceFingerprint,
      nowIso(),
    );
    audit("bank-account.create", { accountRef, providerCode, deviceFingerprint }, identity.businessId, identity.email);
    this.transport.sendToBusiness(identity.businessId, EVENTS.bankAccountCreated, {
      accountRef,
      created: true,
      bankLabel: label ?? bank.name,
    });
    this.transport.sendToBusiness(identity.businessId, EVENTS.accountsAvailable, this.accounts(identity));
    this.sendCredentialsNeeded(identity.businessId);
    return { ok: true, value: { accountRef } };
  }

  moveAccount(identity: Identity, accountRef: string, deviceFingerprint: string): OpResult<{ moved: boolean }> {
    const account = accountOf(identity.businessId, accountRef);
    if (!account) {
      return { ok: false, code: "ACCOUNT_NOT_FOUND", errors: "cuenta inexistente", event: EVENTS.bankAccountMove };
    }
    const device = one<{ fingerprint: string }>(
      "SELECT fingerprint FROM devices WHERE fingerprint = ? AND business_id = ?",
      deviceFingerprint,
      identity.businessId,
    );
    if (!device) {
      return { ok: false, code: "DEVICE_NOT_ANNOUNCED", errors: "telefono no anunciado", event: EVENTS.bankAccountMove };
    }
    const moved = account.device_fingerprint !== deviceFingerprint;
    run("UPDATE accounts SET device_fingerprint = ? WHERE account_ref = ?", deviceFingerprint, accountRef);
    audit("bank-account.move", { accountRef, deviceFingerprint }, identity.businessId, identity.email);
    this.transport.sendToBusiness(identity.businessId, EVENTS.bankAccountMoved, {
      accountRef,
      providerCode: account.provider_code,
      bankLabel: account.bank_label,
      deviceFingerprint,
      moved,
    });
    if (moved) this.sendCredentialsNeeded(identity.businessId);
    return { ok: true, value: { moved } };
  }
}
