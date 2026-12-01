import { randomUUID } from "node:crypto";
import { config } from "./config.ts";
import { all, json, newId, nowIso, one, run, tx } from "./db.ts";
import { balanceOf, creditsView, ledger, topUp } from "./credits.ts";
import { formatMinor } from "./amount.ts";

export class SubscriptionError extends Error {
  code: string;
  status: number;

  constructor(message: string, code: string, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export interface PlanRow {
  code: string;
  name: string;
  description: string | null;
  price_minor: number;
  currency: string;
  interval: string;
  initial_credits_minor: number;
  monthly_credits_minor: number;
  credits_per_order_minor: number;
  credits_per_otc_message_minor: number;
  max_credits_minor: number;
  max_binance_accounts: number;
  max_positioning_bots: number;
  max_operators: number;
  max_kyc_levels: number;
  features: string;
  payment_fees: string;
  is_active: number;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface SubscriptionRow {
  id: string;
  business_id: string;
  plan_code: string;
  status: string;
  payment_status: string;
  provider: string | null;
  start_at: string;
  end_at: string | null;
  trial_ends_at: string | null;
  cancel_at_period_end: number;
  credits_per_order_minor: number;
  credits_per_otc_message_minor: number;
  max_credits_minor: number;
  payment_fees: string;
  welcome_bonus_granted: number;
  last_payment_at: string | null;
  next_payment_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface PaymentRow {
  id: string;
  business_id: string;
  subscription_id: string;
  plan_code: string;
  reference: string;
  provider: string;
  provider_payment_id: string | null;
  amount_minor: number;
  currency: string;
  status: string;
  period_start: string | null;
  period_end: string | null;
  meta: string;
  created_at: string;
  paid_at: string | null;
}

interface BusinessRow {
  id: string;
  plan_name: string | null;
  plan_status: string;
  plan_end: string | null;
  credit_balance: number;
}

export type EntitlementKind = "binanceAccounts" | "positioningBots" | "operators";

export type EntitlementCheck =
  | { ok: true }
  | { ok: false; code: string; message: string };

export interface Entitlements {
  active: boolean;
  status: string;
  planCode: string;
  planName: string;
  limits: {
    binanceAccounts: number;
    positioningBots: number;
    operators: number;
    kycLevels: number;
  };
  usage: {
    binanceAccounts: number;
    positioningBots: number;
    operators: number;
    kycLevels: number;
  };
  features: Record<string, unknown>;
}

const VENDOR_FEES = {
  buy_auto: { fee_type: "PERCENTAGE", percentage: 0.1, cap_to_fixed: true, fixed_amount: 300 },
  sell_auto: { fee_type: "PERCENTAGE", percentage: 0.1, cap_to_fixed: true, fixed_amount: 75000 },
  buy_manual: { fee_type: "PERCENTAGE", percentage: 0, cap_to_fixed: true, fixed_amount: 0 },
  sell_manual: { fee_type: "PERCENTAGE", percentage: 0, cap_to_fixed: true, fixed_amount: 0 },
};

const BASIC_FEATURES = {
  p2p: {
    basic_dashboard: true,
    order_management: true,
    centralized_chats: true,
    multi_account: false,
    advanced_dashboard: false,
    advanced_order_management: false,
    multi_user_chats: false,
    basic_exports: false,
    advanced_exports: false,
  },
  kyc: {
    auto_session_generation: true,
    unlimited_verifications: true,
    advanced_rules: false,
    link_validation: false,
    manual_validation: false,
    unlimited_client_storage: false,
  },
  ai: { kyc_ai_flow: false, full_ai_agent: false, auto_responses: false },
  notifications: { email: false, whatsapp: false, auto_messages: true },
  support: { level: "basic", response_hours: 48 },
};

const PRO_FEATURES = {
  p2p: {
    basic_dashboard: true,
    order_management: true,
    centralized_chats: true,
    multi_account: true,
    advanced_dashboard: true,
    advanced_order_management: true,
    multi_user_chats: true,
    basic_exports: true,
    advanced_exports: true,
  },
  kyc: {
    auto_session_generation: true,
    unlimited_verifications: true,
    advanced_rules: true,
    link_validation: true,
    manual_validation: true,
    unlimited_client_storage: true,
  },
  ai: { kyc_ai_flow: true, full_ai_agent: true, auto_responses: true },
  notifications: { email: true, whatsapp: true, auto_messages: true },
  support: { level: "priority", response_hours: 8 },
};

const DEFAULT_PLANS = [
  {
    code: "basico",
    name: "Plan Básico",
    description: "Para arbitradores individuales",
    priceMinor: 9_900,
    currency: "USD",
    initialCreditsMinor: 2_500_000,
    monthlyCreditsMinor: 0,
    creditsPerOrderMinor: 10_000,
    creditsPerOtcMessageMinor: 1_500,
    maxCreditsMinor: 0,
    maxBinanceAccounts: 1,
    maxPositioningBots: 3,
    maxOperators: 1,
    maxKycLevels: 1,
    features: BASIC_FEATURES,
    paymentFees: VENDOR_FEES,
    sortOrder: 1,
  },
  {
    code: "pro",
    name: "Plan Pro",
    description: "Para equipos y varias cuentas",
    priceMinor: 24_900,
    currency: "USD",
    initialCreditsMinor: 10_000_000,
    monthlyCreditsMinor: 2_500_000,
    creditsPerOrderMinor: 10_000,
    creditsPerOtcMessageMinor: 1_500,
    maxCreditsMinor: 0,
    maxBinanceAccounts: 3,
    maxPositioningBots: 10,
    maxOperators: 5,
    maxKycLevels: 3,
    features: PRO_FEATURES,
    paymentFees: VENDOR_FEES,
    sortOrder: 2,
  },
] as const;

function addMonthIso(iso: string): string {
  const date = new Date(iso);
  date.setMonth(date.getMonth() + 1);
  return date.toISOString();
}

function daysLeft(end: string | null): number {
  if (!end) return 0;
  const delta = new Date(end).getTime() - Date.now();
  if (!Number.isFinite(delta) || delta <= 0) return 0;
  return Math.ceil(delta / 86_400_000);
}

function planRow(code: string): PlanRow | undefined {
  return one<PlanRow>("SELECT * FROM plans WHERE code = ?", code);
}

export function planByCode(code: string): PlanRow {
  const row = planRow(code);
  if (!row) throw new SubscriptionError(`plan inexistente: ${code}`, "PLAN_NOT_FOUND", 404);
  return row;
}

export function seedPlans(): void {
  for (const plan of DEFAULT_PLANS) {
    const now = nowIso();
    run(
      `INSERT INTO plans
        (code, name, description, price_minor, currency, interval, initial_credits_minor,
         monthly_credits_minor, credits_per_order_minor, credits_per_otc_message_minor,
         max_credits_minor, max_binance_accounts, max_positioning_bots, max_operators,
         max_kyc_levels, features, payment_fees, is_active, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'month', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
       ON CONFLICT(code) DO NOTHING`,
      plan.code,
      plan.name,
      plan.description,
      plan.priceMinor,
      plan.currency,
      plan.initialCreditsMinor,
      plan.monthlyCreditsMinor,
      plan.creditsPerOrderMinor,
      plan.creditsPerOtcMessageMinor,
      plan.maxCreditsMinor,
      plan.maxBinanceAccounts,
      plan.maxPositioningBots,
      plan.maxOperators,
      plan.maxKycLevels,
      JSON.stringify(plan.features),
      JSON.stringify(plan.paymentFees),
      plan.sortOrder,
      now,
      now,
    );
  }
}

export function planView(row: PlanRow): Record<string, unknown> {
  return {
    code: row.code,
    name: row.name,
    description: row.description,
    price: formatMinor(row.price_minor, row.currency),
    priceMinor: row.price_minor,
    currency: row.currency,
    interval: row.interval,
    initialCredits: formatMinor(row.initial_credits_minor, "VES"),
    monthlyCredits: formatMinor(row.monthly_credits_minor, "VES"),
    creditsPerOrder: formatMinor(row.credits_per_order_minor, "VES"),
    creditsPerOtcMessage: formatMinor(row.credits_per_otc_message_minor, "VES"),
    maxCredits: formatMinor(row.max_credits_minor, "VES"),
    limits: {
      binanceAccounts: row.max_binance_accounts,
      positioningBots: row.max_positioning_bots,
      operators: row.max_operators,
      kycLevels: row.max_kyc_levels,
    },
    features: json(row.features, {}),
    paymentFees: json(row.payment_fees, {}),
    isActive: Boolean(row.is_active),
    sortOrder: row.sort_order,
  };
}

export function listPlans(includeInactive = false): Array<Record<string, unknown>> {
  const rows = includeInactive
    ? all<PlanRow>("SELECT * FROM plans ORDER BY sort_order, code")
    : all<PlanRow>("SELECT * FROM plans WHERE is_active = 1 ORDER BY sort_order, code");
  return rows.map(planView);
}

export function subscriptionRow(businessId: string): SubscriptionRow | undefined {
  return one<SubscriptionRow>("SELECT * FROM subscriptions WHERE business_id = ?", businessId);
}

export function ensureSubscription(businessId: string): SubscriptionRow {
  const existing = subscriptionRow(businessId);
  if (existing) return existing;
  const business = one<BusinessRow>(
    "SELECT id, plan_name, plan_status, plan_end, credit_balance FROM businesses WHERE id = ?",
    businessId,
  );
  if (!business) throw new SubscriptionError("negocio inexistente", "BUSINESS_NOT_FOUND", 404);

  const fallback = planRow(config.trialPlanCode) ?? planRow("basico") ?? one<PlanRow>("SELECT * FROM plans ORDER BY sort_order LIMIT 1");
  if (!fallback) throw new SubscriptionError("no hay planes configurados", "PLAN_NOT_FOUND", 500);

  const now = nowIso();
  const alreadyActive = business.plan_status === "active";
  const status = alreadyActive ? "active" : "trial";
  const end = alreadyActive
    ? business.plan_end
    : business.plan_end && business.plan_end > now
      ? business.plan_end
      : new Date(Date.now() + config.trialDays * 86_400_000).toISOString();
  const id = newId("sub");
  run(
    `INSERT INTO subscriptions
      (id, business_id, plan_code, status, payment_status, provider, start_at, end_at, trial_ends_at,
       cancel_at_period_end, credits_per_order_minor, credits_per_otc_message_minor, max_credits_minor,
       payment_fees, welcome_bonus_granted, last_payment_at, next_payment_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, 0, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
    id,
    businessId,
    fallback.code,
    status,
    alreadyActive ? "paid" : "pending",
    now,
    end,
    alreadyActive ? null : end,
    fallback.credits_per_order_minor,
    fallback.credits_per_otc_message_minor,
    fallback.max_credits_minor,
    fallback.payment_fees,
    alreadyActive ? 1 : 0,
    now,
    now,
  );
  run(
    "UPDATE businesses SET plan_name = ?, plan_status = ?, plan_end = ? WHERE id = ?",
    fallback.name,
    status,
    end,
    businessId,
  );
  if (!alreadyActive && config.trialCreditsMinor > 0) {
    const granted = one<{ id: string }>(
      "SELECT id FROM credit_ledger WHERE business_id = ? AND reason = 'trial.bonus' LIMIT 1",
      businessId,
    );
    if (!granted) topUp(businessId, config.trialCreditsMinor, "trial.bonus", "system");
  }
  run(
    "INSERT INTO audit (id, business_id, actor, action, data, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    newId("aud"),
    businessId,
    "system",
    "subscription.created",
    JSON.stringify({ plan: fallback.code, status, end }),
    now,
  );
  const created = subscriptionRow(businessId);
  if (!created) throw new SubscriptionError("no se pudo crear la suscripción", "SUBSCRIPTION_ERROR", 500);
  return created;
}

export function ensureAllSubscriptions(): void {
  const businesses = all<{ id: string }>(
    "SELECT id FROM businesses WHERE id NOT IN (SELECT business_id FROM subscriptions)",
  );
  for (const business of businesses) {
    try {
      ensureSubscription(business.id);
    } catch (error) {
      console.error("[billing] no se pudo crear la suscripción", business.id, error);
    }
  }
}

export function entitlements(businessId: string): Entitlements {
  const sub = ensureSubscription(businessId);
  const plan = planByCode(sub.plan_code);
  const accounts = one<{ n: number }>(
    "SELECT COUNT(*) AS n FROM binance_accounts WHERE business_id = ? AND is_active = 1",
    businessId,
  );
  const bots = one<{ n: number }>(
    `SELECT COUNT(*) AS n FROM ads
      WHERE business_id = ? AND status NOT IN ('ended', 'cancelled', 'failed')`,
    businessId,
  );
  const operators = one<{ n: number }>(
    "SELECT COUNT(*) AS n FROM users WHERE business_id = ? AND role <> 'owner' AND active = 1",
    businessId,
  );
  const kycLevels = one<{ n: number }>(
    `SELECT COUNT(DISTINCT level) AS n FROM kyc_submissions
      WHERE business_id = ? AND status = 'approved'`,
    businessId,
  );
  const active =
    (sub.status === "trial" || sub.status === "active") &&
    (!sub.end_at || sub.end_at >= nowIso());
  return {
    active,
    status: sub.status,
    planCode: plan.code,
    planName: plan.name,
    limits: {
      binanceAccounts: plan.max_binance_accounts,
      positioningBots: plan.max_positioning_bots,
      operators: plan.max_operators,
      kycLevels: plan.max_kyc_levels,
    },
    usage: {
      binanceAccounts: accounts?.n ?? 0,
      positioningBots: bots?.n ?? 0,
      operators: operators?.n ?? 0,
      kycLevels: kycLevels?.n ?? 0,
    },
    features: json(plan.features, {}),
  };
}

export function checkEntitlement(businessId: string, kind: EntitlementKind): EntitlementCheck {
  const view = entitlements(businessId);
  if (!view.active) {
    return {
      ok: false,
      code: "PLAN_INACTIVE",
      message: "el plan está vencido; activá uno para seguir operando",
    };
  }
  const used = view.usage[kind];
  const limit = view.limits[kind];
  if (used >= limit) {
    return {
      ok: false,
      code: "PLAN_LIMIT_REACHED",
      message: `el ${view.planName} permite ${limit} ${kind === "binanceAccounts" ? "cuenta(s) de Binance" : kind === "positioningBots" ? "anuncio(s) activo(s)" : "operador(es)"}`,
    };
  }
  return { ok: true };
}

export function paymentView(row: PaymentRow): Record<string, unknown> {
  return {
    id: row.id,
    reference: row.reference,
    planCode: row.plan_code,
    provider: row.provider,
    providerPaymentId: row.provider_payment_id,
    status: row.status,
    amount: formatMinor(row.amount_minor, row.currency),
    amountMinor: row.amount_minor,
    currency: row.currency,
    periodStart: row.period_start,
    periodEnd: row.period_end,
    createdAt: row.created_at,
    paidAt: row.paid_at,
    meta: json(row.meta, {}),
  };
}

export function invoicesFor(businessId: string, limit = 50): Array<Record<string, unknown>> {
  const rows = all<PaymentRow>(
    "SELECT * FROM plan_payments WHERE business_id = ? ORDER BY created_at DESC LIMIT ?",
    businessId,
    Math.max(1, Math.min(200, limit)),
  );
  return rows.map(paymentView);
}

export function subscriptionView(businessId: string): Record<string, unknown> {
  const sub = ensureSubscription(businessId);
  const plan = planByCode(sub.plan_code);
  const credits = creditsView(businessId, "VES");
  return {
    subscription: {
      id: sub.id,
      planCode: plan.code,
      planName: plan.name,
      status: sub.status,
      paymentStatus: sub.payment_status,
      provider: sub.provider,
      startAt: sub.start_at,
      endAt: sub.end_at,
      trialEndsAt: sub.trial_ends_at,
      daysLeft: daysLeft(sub.end_at),
      cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
      creditsPerOrder: formatMinor(sub.credits_per_order_minor, "VES"),
      creditsPerOtcMessage: formatMinor(sub.credits_per_otc_message_minor, "VES"),
      maxCredits: formatMinor(sub.max_credits_minor, "VES"),
      welcomeBonusGranted: Boolean(sub.welcome_bonus_granted),
      paymentFees: json(sub.payment_fees, {}),
      lastPaymentAt: sub.last_payment_at,
      nextPaymentAt: sub.next_payment_at,
      createdAt: sub.created_at,
    },
    plan: planView(plan),
    plans: listPlans(),
    credits: {
      ...credits,
      balanceMinor: balanceOf(businessId),
      ledger: ledger(businessId, 30),
    },
    entitlements: entitlements(businessId),
    invoices: invoicesFor(businessId),
    providers: {
      manual: true,
      stripe: Boolean(config.stripeSecretKey),
      binancePay: Boolean(config.binancePayApiKey && config.binancePayApiSecret),
    },
  };
}

export function summary(businessId: string): Record<string, unknown> {
  const sub = ensureSubscription(businessId);
  const plan = planByCode(sub.plan_code);
  return {
    planCode: plan.code,
    planName: plan.name,
    status: sub.status,
    paymentStatus: sub.payment_status,
    startAt: sub.start_at,
    endAt: sub.end_at,
    trialEndsAt: sub.trial_ends_at,
    daysLeft: daysLeft(sub.end_at),
    cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
    creditsPerOrder: formatMinor(sub.credits_per_order_minor, "VES"),
    creditsPerOtcMessage: formatMinor(sub.credits_per_otc_message_minor, "VES"),
  };
}

export function createInvoice(
  businessId: string,
  planCode: string,
  provider: string,
): { invoice: PaymentRow; plan: PlanRow } {
  const plan = planByCode(planCode);
  if (!plan.is_active) throw new SubscriptionError("plan inactivo", "PLAN_INACTIVE", 409);
  if (!["manual", "stripe", "binance"].includes(provider)) {
    throw new SubscriptionError("proveedor de pago inválido", "VALIDATION", 422);
  }
  const sub = ensureSubscription(businessId);
  const now = nowIso();
  const periodStart = now;
  const periodEnd = addMonthIso(now);
  const id = newId("pay");
  const reference = `S5-${randomUUID().replaceAll("-", "").slice(0, 10).toUpperCase()}`;
  run(
    `INSERT INTO plan_payments
      (id, business_id, subscription_id, plan_code, reference, provider, provider_payment_id,
       amount_minor, currency, status, period_start, period_end, meta, created_at, paid_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, 'pending', ?, ?, '{}', ?, NULL)`,
    id,
    businessId,
    sub.id,
    plan.code,
    reference,
    provider,
    plan.price_minor,
    plan.currency,
    periodStart,
    periodEnd,
    now,
  );
  const invoice = one<PaymentRow>("SELECT * FROM plan_payments WHERE id = ?", id);
  if (!invoice) throw new SubscriptionError("no se pudo crear la factura", "INVOICE_ERROR", 500);
  return { invoice, plan };
}

export function invoiceById(invoiceId: string): PaymentRow | undefined {
  return one<PaymentRow>("SELECT * FROM plan_payments WHERE id = ?", invoiceId);
}

export function invoiceByReference(reference: string): PaymentRow | undefined {
  return one<PaymentRow>("SELECT * FROM plan_payments WHERE reference = ?", reference);
}

export function updateInvoiceMeta(invoiceId: string, patch: Record<string, unknown>): void {
  const invoice = invoiceById(invoiceId);
  if (!invoice) return;
  const current = json<Record<string, unknown>>(invoice.meta, {});
  run(
    "UPDATE plan_payments SET meta = ? WHERE id = ?",
    JSON.stringify({ ...current, ...patch }),
    invoiceId,
  );
}

export function failInvoice(invoiceId: string, message: string): void {
  run(
    "UPDATE plan_payments SET status = 'failed', meta = ? WHERE id = ? AND status = 'pending'",
    JSON.stringify({ error: message.slice(0, 500) }),
    invoiceId,
  );
}

export function confirmInvoice(
  invoiceId: string,
  providerPaymentId: string | null,
  actor: string,
): Record<string, unknown> {
  const invoice = invoiceById(invoiceId);
  if (!invoice) throw new SubscriptionError("factura inexistente", "INVOICE_NOT_FOUND", 404);
  if (invoice.status === "paid") return paymentView(invoice);

  const sub = one<SubscriptionRow>("SELECT * FROM subscriptions WHERE id = ?", invoice.subscription_id);
  if (!sub) throw new SubscriptionError("suscripción inexistente", "SUBSCRIPTION_NOT_FOUND", 404);
  const plan = planByCode(invoice.plan_code);
  const now = nowIso();
  const periodEnd = invoice.period_end ?? addMonthIso(now);
  const initialGrant = sub.welcome_bonus_granted === 0;

  tx(() => {
    run(
      `UPDATE plan_payments
          SET status = 'paid', paid_at = ?, provider_payment_id = COALESCE(?, provider_payment_id)
        WHERE id = ?`,
      now,
      providerPaymentId,
      invoice.id,
    );
    run(
      `UPDATE subscriptions
          SET plan_code = ?, status = 'active', payment_status = 'paid', provider = ?,
              end_at = ?, cancel_at_period_end = 0,
              credits_per_order_minor = ?, credits_per_otc_message_minor = ?, max_credits_minor = ?,
              payment_fees = ?, welcome_bonus_granted = 1,
              last_payment_at = ?, next_payment_at = ?, updated_at = ?
        WHERE id = ?`,
      plan.code,
      invoice.provider,
      periodEnd,
      plan.credits_per_order_minor,
      plan.credits_per_otc_message_minor,
      plan.max_credits_minor,
      plan.payment_fees,
      now,
      periodEnd,
      now,
      sub.id,
    );
    run(
      "UPDATE businesses SET plan_name = ?, plan_status = 'active', plan_end = ? WHERE id = ?",
      plan.name,
      periodEnd,
      invoice.business_id,
    );
    run(
      "INSERT INTO audit (id, business_id, actor, action, data, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      newId("aud"),
      invoice.business_id,
      actor,
      "subscription.paid",
      JSON.stringify({ invoiceId: invoice.id, plan: plan.code, provider: invoice.provider, providerPaymentId }),
      now,
    );
  });

  const grant = initialGrant ? plan.initial_credits_minor : plan.monthly_credits_minor;
  if (grant > 0) {
    topUp(
      invoice.business_id,
      grant,
      initialGrant ? "plan.initial" : "plan.monthly",
      "billing",
      null,
    );
  }
  const paid = invoiceById(invoice.id);
  if (!paid) throw new SubscriptionError("factura perdida", "INVOICE_ERROR", 500);
  return paymentView(paid);
}

export function markPaidByProvider(
  provider: string,
  providerPaymentId: string,
  invoiceId: string | null,
): Record<string, unknown> {
  let invoice: PaymentRow | undefined;
  if (invoiceId) invoice = invoiceById(invoiceId);
  if (!invoice) {
    invoice = one<PaymentRow>(
      "SELECT * FROM plan_payments WHERE provider = ? AND provider_payment_id = ?",
      provider,
      providerPaymentId,
    );
  }
  if (!invoice) throw new SubscriptionError("factura no encontrada", "INVOICE_NOT_FOUND", 404);
  if (invoice.provider !== provider) {
    throw new SubscriptionError("el pago no corresponde al proveedor", "PROVIDER_MISMATCH", 409);
  }
  return confirmInvoice(invoice.id, providerPaymentId, `webhook:${provider}`);
}

export function cancelSubscription(businessId: string, atPeriodEnd = true): Record<string, unknown> {
  const sub = ensureSubscription(businessId);
  if (sub.status !== "trial" && sub.status !== "active") {
    throw new SubscriptionError("la suscripción no está activa", "SUBSCRIPTION_INACTIVE", 409);
  }
  const now = nowIso();
  if (atPeriodEnd) {
    run(
      "UPDATE subscriptions SET cancel_at_period_end = 1, updated_at = ? WHERE id = ?",
      now,
      sub.id,
    );
    run(
      "INSERT INTO audit (id, business_id, actor, action, data, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      newId("aud"),
      businessId,
      "owner",
      "subscription.cancel.scheduled",
      JSON.stringify({ endAt: sub.end_at }),
      now,
    );
  } else {
    run(
      "UPDATE subscriptions SET status = 'cancelled', cancel_at_period_end = 0, end_at = ?, updated_at = ? WHERE id = ?",
      now,
      now,
      sub.id,
    );
    run("UPDATE businesses SET plan_status = 'cancelled', plan_end = ? WHERE id = ?", now, businessId);
    run(
      "INSERT INTO audit (id, business_id, actor, action, data, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      newId("aud"),
      businessId,
      "owner",
      "subscription.cancelled",
      "{}",
      now,
    );
  }
  return subscriptionView(businessId);
}

export function resumeSubscription(businessId: string): Record<string, unknown> {
  const sub = ensureSubscription(businessId);
  if (sub.status !== "active" && sub.status !== "trial") {
    throw new SubscriptionError("la suscripción ya venció; activá un plan", "SUBSCRIPTION_INACTIVE", 409);
  }
  if (sub.end_at && sub.end_at <= nowIso()) {
    throw new SubscriptionError("la suscripción ya venció; activá un plan", "SUBSCRIPTION_EXPIRED", 409);
  }
  run(
    "UPDATE subscriptions SET cancel_at_period_end = 0, updated_at = ? WHERE id = ?",
    nowIso(),
    sub.id,
  );
  run(
    "INSERT INTO audit (id, business_id, actor, action, data, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    newId("aud"),
    businessId,
    "owner",
    "subscription.cancel.resumed",
    "{}",
    nowIso(),
  );
  return subscriptionView(businessId);
}

export function sweepSubscriptions(): number {
  const now = nowIso();
  const expired = all<SubscriptionRow>(
    "SELECT * FROM subscriptions WHERE status IN ('trial', 'active') AND end_at IS NOT NULL AND end_at < ?",
    now,
  );
  for (const sub of expired) {
    run("UPDATE subscriptions SET status = 'expired', updated_at = ? WHERE id = ?", now, sub.id);
    run("UPDATE businesses SET plan_status = 'expired' WHERE id = ?", sub.business_id);
    run(
      "INSERT INTO audit (id, business_id, actor, action, data, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      newId("aud"),
      sub.business_id,
      "system",
      "subscription.expired",
      JSON.stringify({ plan: sub.plan_code, endAt: sub.end_at }),
      now,
    );
  }
  return expired.length;
}

export function setBusinessPlan(
  businessId: string,
  planCode: string,
  options: { status?: string; days?: number; grantCredits?: boolean } = {},
): Record<string, unknown> {
  const plan = planByCode(planCode);
  const sub = ensureSubscription(businessId);
  const status = options.status ?? "active";
  if (!["trial", "active", "expired", "cancelled"].includes(status)) {
    throw new SubscriptionError("estado inválido", "VALIDATION", 422);
  }
  const now = nowIso();
  const end =
    status === "expired" || status === "cancelled"
      ? now
      : new Date(Date.now() + Math.max(1, options.days ?? 30) * 86_400_000).toISOString();
  run(
    `UPDATE subscriptions
        SET plan_code = ?, status = ?, payment_status = ?, end_at = ?,
            credits_per_order_minor = ?, credits_per_otc_message_minor = ?, max_credits_minor = ?,
            payment_fees = ?, updated_at = ?
      WHERE id = ?`,
    plan.code,
    status,
    status === "active" ? "paid" : sub.payment_status,
    end,
    plan.credits_per_order_minor,
    plan.credits_per_otc_message_minor,
    plan.max_credits_minor,
    plan.payment_fees,
    now,
    sub.id,
  );
  run(
    "UPDATE businesses SET plan_name = ?, plan_status = ?, plan_end = ? WHERE id = ?",
    plan.name,
    status,
    end,
    businessId,
  );
  if (options.grantCredits) {
    const granted = one<{ id: string }>(
      "SELECT id FROM credit_ledger WHERE business_id = ? AND reason = ? LIMIT 1",
      businessId,
      `admin.plan.${plan.code}`,
    );
    if (!granted) {
      topUp(businessId, plan.initial_credits_minor, `admin.plan.${plan.code}`, "admin");
      run("UPDATE subscriptions SET welcome_bonus_granted = 1 WHERE id = ?", sub.id);
    }
  }
  run(
    "INSERT INTO audit (id, business_id, actor, action, data, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    newId("aud"),
    businessId,
    "admin",
    "subscription.admin.set",
    JSON.stringify({ plan: plan.code, status, end }),
    now,
  );
  return subscriptionView(businessId);
}

export function upsertPlan(input: Record<string, unknown>): Record<string, unknown> {
  const code = String(input.code ?? "").trim().toLowerCase();
  if (!/^[a-z0-9_-]{2,40}$/.test(code)) {
    throw new SubscriptionError("código de plan inválido", "VALIDATION", 422);
  }
  const existing = planRow(code);
  const number = (key: string, fallback: number): number => {
    const value = input[key];
    if (value === undefined || value === null || value === "") return fallback;
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) {
      throw new SubscriptionError(`campo ${key} inválido`, "VALIDATION", 422);
    }
    return Math.trunc(parsed);
  };
  const name = String(input.name ?? existing?.name ?? "").trim();
  if (!name) throw new SubscriptionError("nombre requerido", "VALIDATION", 422);
  const now = nowIso();
  const values = {
    name,
    description: input.description === undefined ? existing?.description ?? null : String(input.description ?? "").slice(0, 500),
    priceMinor: number("priceMinor", existing?.price_minor ?? 0),
    currency: String(input.currency ?? existing?.currency ?? "USD").toUpperCase().slice(0, 8),
    initialCreditsMinor: number("initialCreditsMinor", existing?.initial_credits_minor ?? 0),
    monthlyCreditsMinor: number("monthlyCreditsMinor", existing?.monthly_credits_minor ?? 0),
    creditsPerOrderMinor: number("creditsPerOrderMinor", existing?.credits_per_order_minor ?? 0),
    creditsPerOtcMessageMinor: number("creditsPerOtcMessageMinor", existing?.credits_per_otc_message_minor ?? 0),
    maxCreditsMinor: number("maxCreditsMinor", existing?.max_credits_minor ?? 0),
    maxBinanceAccounts: number("maxBinanceAccounts", existing?.max_binance_accounts ?? 1),
    maxPositioningBots: number("maxPositioningBots", existing?.max_positioning_bots ?? 1),
    maxOperators: number("maxOperators", existing?.max_operators ?? 1),
    maxKycLevels: number("maxKycLevels", existing?.max_kyc_levels ?? 0),
    features: input.features === undefined ? existing?.features ?? "{}" : JSON.stringify(input.features),
    paymentFees: input.paymentFees === undefined ? existing?.payment_fees ?? "{}" : JSON.stringify(input.paymentFees),
    isActive: input.isActive === undefined ? existing?.is_active ?? 1 : input.isActive ? 1 : 0,
    sortOrder: number("sortOrder", existing?.sort_order ?? 99),
  };
  run(
    `INSERT INTO plans
      (code, name, description, price_minor, currency, interval, initial_credits_minor,
       monthly_credits_minor, credits_per_order_minor, credits_per_otc_message_minor,
       max_credits_minor, max_binance_accounts, max_positioning_bots, max_operators,
       max_kyc_levels, features, payment_fees, is_active, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'month', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(code) DO UPDATE SET
       name = excluded.name,
       description = excluded.description,
       price_minor = excluded.price_minor,
       currency = excluded.currency,
       initial_credits_minor = excluded.initial_credits_minor,
       monthly_credits_minor = excluded.monthly_credits_minor,
       credits_per_order_minor = excluded.credits_per_order_minor,
       credits_per_otc_message_minor = excluded.credits_per_otc_message_minor,
       max_credits_minor = excluded.max_credits_minor,
       max_binance_accounts = excluded.max_binance_accounts,
       max_positioning_bots = excluded.max_positioning_bots,
       max_operators = excluded.max_operators,
       max_kyc_levels = excluded.max_kyc_levels,
       features = excluded.features,
       payment_fees = excluded.payment_fees,
       is_active = excluded.is_active,
       sort_order = excluded.sort_order,
       updated_at = excluded.updated_at`,
    code,
    values.name,
    values.description,
    values.priceMinor,
    values.currency,
    values.initialCreditsMinor,
    values.monthlyCreditsMinor,
    values.creditsPerOrderMinor,
    values.creditsPerOtcMessageMinor,
    values.maxCreditsMinor,
    values.maxBinanceAccounts,
    values.maxPositioningBots,
    values.maxOperators,
    values.maxKycLevels,
    values.features,
    values.paymentFees,
    values.isActive,
    values.sortOrder,
    now,
    now,
  );
  return planView(planByCode(code));
}

export function subscriptionsForBusiness(businessId: string): Record<string, unknown> | null {
  const sub = subscriptionRow(businessId);
  if (!sub) return null;
  const plan = planByCode(sub.plan_code);
  return {
    ...sub,
    plan: planView(plan),
    invoices: invoicesFor(businessId),
  };
}

let started = false;
let timer: ReturnType<typeof setInterval> | null = null;

export function startSubscriptions(): void {
  if (started) return;
  started = true;
  seedPlans();
  ensureAllSubscriptions();
  sweepSubscriptions();
  timer = setInterval(() => {
    try {
      sweepSubscriptions();
    } catch (error) {
      console.error("[billing] sweep", error);
    }
  }, config.billingSweepMs);
  timer.unref();
}

export function stopSubscriptions(): void {
  if (timer) clearInterval(timer);
  timer = null;
  started = false;
}
