import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { config } from "./config.ts";
import { formatMinor } from "./amount.ts";
import type { PaymentRow, PlanRow } from "./subscriptions.ts";
import { SubscriptionError } from "./subscriptions.ts";

export interface CheckoutResult {
  provider: string;
  url: string | null;
  instructions: string | null;
  payload: Record<string, unknown>;
}

export interface StripeEvent {
  type: string;
  invoiceId: string | null;
  providerPaymentId: string | null;
}

export interface BinancePayEvent {
  status: string;
  reference: string | null;
  providerPaymentId: string | null;
}

function stripeConfigured(): boolean {
  return Boolean(config.stripeSecretKey);
}

function binancePayConfigured(): boolean {
  return Boolean(config.binancePayApiKey && config.binancePayApiSecret);
}

export function defaultProvider(): string {
  if (stripeConfigured()) return "stripe";
  if (binancePayConfigured()) return "binance";
  return "manual";
}

function appendQuery(base: string, key: string, value: string): string {
  const url = new URL(base);
  url.searchParams.set(key, value);
  return url.toString();
}

async function stripePost(path: string, form: URLSearchParams): Promise<Record<string, any>> {
  const response = await fetch(`https://api.stripe.com/v1${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${config.stripeSecretKey}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: form.toString(),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  let payload: Record<string, any> = {};
  try {
    payload = text ? (JSON.parse(text) as Record<string, any>) : {};
  } catch {
    payload = { raw: text.slice(0, 500) };
  }
  if (!response.ok) {
    const message = payload?.error?.message ?? `Stripe HTTP ${response.status}`;
    throw new SubscriptionError(String(message), "PROVIDER_ERROR", 502);
  }
  return payload;
}

async function stripeCheckout(invoice: PaymentRow, plan: PlanRow): Promise<CheckoutResult> {
  if (!stripeConfigured()) {
    throw new SubscriptionError("Stripe no está configurado", "PROVIDER_NOT_CONFIGURED", 503);
  }
  const form = new URLSearchParams({
    mode: "payment",
    success_url: appendQuery(`${config.panelUrl}/app`, "billing", "success"),
    cancel_url: appendQuery(`${config.panelUrl}/app`, "billing", "cancel"),
    client_reference_id: invoice.id,
    "metadata[invoice_id]": invoice.id,
    "metadata[business_id]": invoice.business_id,
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": plan.currency.toLowerCase(),
    "line_items[0][price_data][unit_amount]": String(invoice.amount_minor),
    "line_items[0][price_data][product_data][name]": plan.name,
  });
  if (plan.description) {
    form.set("line_items[0][price_data][product_data][description]", plan.description);
  }
  const session = await stripePost("/checkout/sessions", form);
  const url = typeof session.url === "string" ? session.url : null;
  if (!url) throw new SubscriptionError("Stripe no devolvió la URL de pago", "PROVIDER_ERROR", 502);
  return {
    provider: "stripe",
    url,
    instructions: null,
    payload: { sessionId: session.id ?? null },
  };
}

function binancePaySignature(timestamp: string, nonce: string, body: string): string {
  return createHmac("sha512", config.binancePayApiSecret)
    .update(`${timestamp}\n${nonce}\n${body}\n`)
    .digest("hex")
    .toUpperCase();
}

async function binancePayCheckout(invoice: PaymentRow, plan: PlanRow): Promise<CheckoutResult> {
  if (!binancePayConfigured()) {
    throw new SubscriptionError("Binance Pay no está configurado", "PROVIDER_NOT_CONFIGURED", 503);
  }
  const body = JSON.stringify({
    env: { terminalType: "WEB" },
    merchantTradeNo: invoice.reference,
    orderAmount: (invoice.amount_minor / 100).toFixed(2),
    currency: plan.currency,
    goods: {
      goodsType: "01",
      goodsCategory: "Z000",
      referenceGoodsId: plan.code,
      goodsName: plan.name,
    },
    returnUrl: appendQuery(`${config.panelUrl}/app`, "billing", "success"),
    cancelUrl: appendQuery(`${config.panelUrl}/app`, "billing", "cancel"),
  });
  const timestamp = String(Date.now());
  const nonce = randomUUID();
  const signature = binancePaySignature(timestamp, nonce, body);
  const response = await fetch("https://bapi.binance.com/sapi/v1/pay/orders", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "BinancePay-Timestamp": timestamp,
      "BinancePay-Nonce": nonce,
      "BinancePay-Certificate-SN": config.binancePayApiKey,
      "BinancePay-Signature": signature,
    },
    body,
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  let payload: Record<string, any> = {};
  try {
    payload = text ? (JSON.parse(text) as Record<string, any>) : {};
  } catch {
    payload = { raw: text.slice(0, 500) };
  }
  if (!response.ok || payload.status !== "SUCCESS") {
    const message = payload?.errorMessage ?? payload?.message ?? `Binance Pay HTTP ${response.status}`;
    throw new SubscriptionError(String(message), "PROVIDER_ERROR", 502);
  }
  const data = payload.data ?? {};
  const url = data.checkoutUrl ?? data.universalUrl ?? data.deeplink ?? null;
  return {
    provider: "binance",
    url: typeof url === "string" ? url : null,
    instructions: url ? null : "Abrí Binance y pagá la orden pendiente con el código de comercio.",
    payload: { prepayId: data.prepayId ?? null, expireTime: data.expireTime ?? null },
  };
}

export async function startProviderCheckout(
  invoice: PaymentRow,
  plan: PlanRow,
): Promise<CheckoutResult> {
  if (invoice.provider === "manual") {
    return {
      provider: "manual",
      url: null,
      instructions: `Transferí ${formatMinor(invoice.amount_minor, invoice.currency)} ${invoice.currency} y un operador confirma el pago. Referencia: ${invoice.reference}.`,
      payload: { reference: invoice.reference },
    };
  }
  if (invoice.provider === "stripe") return stripeCheckout(invoice, plan);
  if (invoice.provider === "binance") return binancePayCheckout(invoice, plan);
  throw new SubscriptionError("proveedor de pago inválido", "VALIDATION", 422);
}

function safeEqualHex(received: string, expected: string): boolean {
  const left = Buffer.from(received, "hex");
  const right = Buffer.from(expected, "hex");
  if (left.length !== right.length || left.length === 0) return false;
  return timingSafeEqual(left, right);
}

export function verifyStripeSignature(raw: string, header: string | undefined): boolean {
  if (!config.stripeWebhookSecret) {
    throw new SubscriptionError(
      "webhook de Stripe no configurado",
      "PROVIDER_NOT_CONFIGURED",
      503,
    );
  }
  if (!header) return false;
  let timestamp = "";
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const [key, value] = part.split("=", 2);
    if (key === "t") timestamp = value ?? "";
    if (key === "v1" && value) signatures.push(value);
  }
  if (!timestamp || signatures.length === 0) return false;
  const expected = createHmac("sha256", config.stripeWebhookSecret)
    .update(`${timestamp}.${raw}`)
    .digest("hex");
  return signatures.some((signature) => safeEqualHex(signature, expected));
}

export function verifyBinancePaySignature(
  raw: string,
  headers: Record<string, string | string[] | undefined>,
): boolean {
  if (!binancePayConfigured()) {
    throw new SubscriptionError(
      "webhook de Binance Pay no configurado",
      "PROVIDER_NOT_CONFIGURED",
      503,
    );
  }
  const timestamp = String(headers["binancepay-timestamp"] ?? "");
  const nonce = String(headers["binancepay-nonce"] ?? "");
  const signature = String(headers["binancepay-signature"] ?? "");
  if (!timestamp || !nonce || !signature) return false;
  const age = Math.abs(Date.now() - Number(timestamp));
  if (!Number.isFinite(age) || age > 5 * 60_000) return false;
  const expected = binancePaySignature(timestamp, nonce, raw);
  return safeEqualHex(signature, expected);
}

export function parseStripeEvent(raw: string): StripeEvent {
  let payload: Record<string, any>;
  try {
    payload = JSON.parse(raw) as Record<string, any>;
  } catch {
    throw new SubscriptionError("evento de Stripe inválido", "VALIDATION", 400);
  }
  const type = String(payload.type ?? "");
  const session = payload.data?.object ?? {};
  if (type !== "checkout.session.completed" && type !== "checkout.session.async_payment_succeeded") {
    return { type, invoiceId: null, providerPaymentId: null };
  }
  const invoiceId =
    (typeof session.client_reference_id === "string" && session.client_reference_id) ||
    (typeof session.metadata?.invoice_id === "string" && session.metadata.invoice_id) ||
    null;
  const providerPaymentId =
    (typeof session.payment_intent === "string" && session.payment_intent) ||
    (typeof session.id === "string" && session.id) ||
    null;
  return { type, invoiceId, providerPaymentId };
}

export function parseBinancePayEvent(raw: string): BinancePayEvent {
  let payload: Record<string, any>;
  try {
    payload = JSON.parse(raw) as Record<string, any>;
  } catch {
    throw new SubscriptionError("evento de Binance Pay inválido", "VALIDATION", 400);
  }
  const data = payload.data ?? {};
  return {
    status: String(payload.bizStatus ?? payload.status ?? ""),
    reference:
      (typeof data.merchantTradeNo === "string" && data.merchantTradeNo) ||
      (typeof payload.merchantTradeNo === "string" && payload.merchantTradeNo) ||
      null,
    providerPaymentId:
      (typeof data.transactionId === "string" && data.transactionId) ||
      (typeof payload.transactionId === "string" && payload.transactionId) ||
      null,
  };
}
