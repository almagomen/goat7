import type { IncomingMessage, ServerResponse } from "node:http";
import { adminAuthorized, verifySession } from "./auth.ts";
import { config } from "./config.ts";
import { all } from "./db.ts";
import {
  SubscriptionError,
  cancelSubscription,
  confirmInvoice,
  createInvoice,
  failInvoice,
  invoiceById,
  invoiceByReference,
  invoicesFor,
  listPlans,
  markPaidByProvider,
  paymentView,
  resumeSubscription,
  setBusinessPlan,
  subscriptionRow,
  subscriptionView,
  subscriptionsForBusiness,
  sweepSubscriptions,
  updateInvoiceMeta,
  upsertPlan,
} from "./subscriptions.ts";
import {
  defaultProvider,
  parseBinancePayEvent,
  parseStripeEvent,
  startProviderCheckout,
  verifyBinancePaySignature,
  verifyStripeSignature,
} from "./billing.ts";
import { notifyBusiness } from "./account.ts";

const MAX_BODY = 1_000_000;

function notifyInvoicePaid(invoiceId: string): void {
  try {
    const invoice = invoiceById(invoiceId);
    if (!invoice) return;
    notifyBusiness(
      invoice.business_id,
      "billing",
      "Pago confirmado",
      `Factura ${invoice.reference} por ${(invoice.amount_minor / 100).toFixed(2)} ${invoice.currency} confirmada.`,
      { invoiceId: invoice.id, reference: invoice.reference, planCode: invoice.plan_code },
    );
  } catch {
    /* la notificación no debe romper el cobro */
  }
}

interface Session {
  businessId: string;
  userId: string;
  email: string;
}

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
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > MAX_BODY) throw new SubscriptionError("body demasiado grande", "VALIDATION", 413);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readBody(req);
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SubscriptionError("JSON inválido", "VALIDATION", 400);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new SubscriptionError("body debe ser un objeto JSON", "VALIDATION", 400);
  }
  return parsed as Record<string, unknown>;
}

function bearer(req: IncomingMessage): string {
  const raw = req.headers.authorization;
  if (!raw) return "";
  return raw.startsWith("Bearer ") ? raw.slice(7) : raw;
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
  if (error instanceof SubscriptionError) {
    json(res, error.status, { error: { code: error.code, message: error.message } });
    return;
  }
  json(res, 500, {
    error: { code: "BILLING_ERROR", message: error instanceof Error ? error.message : String(error) },
  });
}

function optionalString(value: unknown, max = 200): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  return value.trim().slice(0, max);
}

function optionalNumber(value: unknown, field: string): number | null {
  if (value === undefined || value === null || value === "") return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new SubscriptionError(`campo ${field} inválido`, "VALIDATION", 422);
  }
  return Math.trunc(parsed);
}

async function userRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): Promise<boolean> {
  if (path === "/api/v1/plans" && req.method === "GET") {
    if (!requireSession(req, res)) return true;
    json(res, 200, { message: "Planes", code: "success", status: 200, data: listPlans() });
    return true;
  }

  if (path === "/api/v1/subscription" && req.method === "GET") {
    const session = requireSession(req, res);
    if (!session) return true;
    json(res, 200, {
      message: "Suscripción",
      code: "success",
      status: 200,
      data: subscriptionView(session.businessId),
    });
    return true;
  }

  if (path === "/api/v1/subscription/invoices" && req.method === "GET") {
    const session = requireSession(req, res);
    if (!session) return true;
    json(res, 200, {
      message: "Facturas",
      code: "success",
      status: 200,
      data: invoicesFor(session.businessId),
    });
    return true;
  }

  if (path === "/api/v1/subscription/checkout" && req.method === "POST") {
    const session = requireSession(req, res);
    if (!session) return true;
    const body = await readJson(req);
    const current = subscriptionRow(session.businessId);
    const planCode = optionalString(body.planCode, 40) ?? current?.plan_code ?? config.trialPlanCode;
    const provider = (optionalString(body.provider, 20) ?? defaultProvider()).toLowerCase();
    const { invoice, plan } = createInvoice(session.businessId, planCode, provider);
    let checkout;
    try {
      checkout = await startProviderCheckout(invoice, plan);
    } catch (error) {
      failInvoice(invoice.id, error instanceof Error ? error.message : String(error));
      throw error;
    }
    updateInvoiceMeta(invoice.id, { checkout });
    if (invoice.provider === "manual" && config.billingAutoApprove) {
      const paid = confirmInvoice(invoice.id, `manual-${invoice.reference}`, "auto");
      notifyInvoicePaid(invoice.id);
      json(res, 200, {
        message: "Plan activado",
        code: "success",
        status: 200,
        data: {
          invoice: paid,
          checkout,
          subscription: subscriptionView(session.businessId),
        },
      });
      return true;
    }
    const fresh = invoiceById(invoice.id);
    json(res, 200, {
      message: "Factura creada",
      code: "success",
      status: 200,
      data: {
        invoice: fresh ? paymentView(fresh) : null,
        checkout,
        subscription: subscriptionView(session.businessId),
      },
    });
    return true;
  }

  if (path === "/api/v1/subscription/cancel" && req.method === "POST") {
    const session = requireSession(req, res);
    if (!session) return true;
    const body = await readJson(req);
    const atPeriodEnd = body.atPeriodEnd === undefined ? true : Boolean(body.atPeriodEnd);
    json(res, 200, {
      message: atPeriodEnd ? "Cancelación programada" : "Suscripción cancelada",
      code: "success",
      status: 200,
      data: cancelSubscription(session.businessId, atPeriodEnd),
    });
    return true;
  }

  if (path === "/api/v1/subscription/resume" && req.method === "POST") {
    const session = requireSession(req, res);
    if (!session) return true;
    json(res, 200, {
      message: "Suscripción reactivada",
      code: "success",
      status: 200,
      data: resumeSubscription(session.businessId),
    });
    return true;
  }

  if (path === "/api/v1/billing/webhook/stripe" && req.method === "POST") {
    const raw = await readBody(req);
    const header = req.headers["stripe-signature"];
    if (!verifyStripeSignature(raw, typeof header === "string" ? header : undefined)) {
      json(res, 400, { error: { code: "INVALID_SIGNATURE", message: "firma inválida" } });
      return true;
    }
    const event = parseStripeEvent(raw);
    if (!event.invoiceId) {
      json(res, 200, { received: true, ignored: event.type });
      return true;
    }
    markPaidByProvider("stripe", event.providerPaymentId ?? event.invoiceId, event.invoiceId);
    notifyInvoicePaid(event.invoiceId);
    json(res, 200, { received: true });
    return true;
  }

  if (path === "/api/v1/billing/webhook/binance-pay" && req.method === "POST") {
    const raw = await readBody(req);
    if (!verifyBinancePaySignature(raw, req.headers)) {
      json(res, 400, { error: { code: "INVALID_SIGNATURE", message: "firma inválida" } });
      return true;
    }
    const event = parseBinancePayEvent(raw);
    if (event.status !== "PAY_SUCCESS") {
      json(res, 200, { received: true, ignored: event.status });
      return true;
    }
    if (!event.reference) {
      json(res, 400, { error: { code: "VALIDATION", message: "falta merchantTradeNo" } });
      return true;
    }
    const invoice = invoiceByReference(event.reference);
    if (!invoice) {
      json(res, 200, { received: true, ignored: "invoice_not_found" });
      return true;
    }
    markPaidByProvider("binance", event.providerPaymentId ?? event.reference, invoice.id);
    notifyInvoicePaid(invoice.id);
    json(res, 200, { received: true });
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
  if (!path.startsWith("/admin")) return false;
  if (!adminAuthorized(req.headers.authorization)) {
    json(res, 401, { error: { code: "UNAUTHORIZED", message: "token admin inválido" } });
    return true;
  }

  if (path === "/admin/plans" && req.method === "GET") {
    json(res, 200, { plans: listPlans(true) });
    return true;
  }

  if (path === "/admin/plans" && req.method === "POST") {
    const body = await readJson(req);
    json(res, 200, { plan: upsertPlan(body) });
    return true;
  }

  if (path === "/admin/subscriptions" && req.method === "GET") {
    const businessId = url.searchParams.get("businessId");
    if (businessId) {
      const subscription = subscriptionsForBusiness(businessId);
      if (!subscription) {
        json(res, 404, { error: { code: "NOT_FOUND", message: "suscripción inexistente" } });
        return true;
      }
      json(res, 200, { subscription });
      return true;
    }
    const rows = all<Record<string, unknown>>(
      `SELECT s.*, b.name AS business_name
         FROM subscriptions s
         JOIN businesses b ON b.id = s.business_id
        ORDER BY s.created_at DESC
        LIMIT 200`,
    );
    json(res, 200, { subscriptions: rows });
    return true;
  }

  if (path === "/admin/subscriptions" && req.method === "POST") {
    const body = await readJson(req);
    const businessId = optionalString(body.businessId, 80);
    const planCode = optionalString(body.planCode, 40);
    if (!businessId || !planCode) {
      json(res, 400, { error: { code: "VALIDATION", message: "businessId y planCode requeridos" } });
      return true;
    }
    const status = optionalString(body.status, 20) ?? "active";
    const days = optionalNumber(body.days, "days");
    const grantCredits = body.grantCredits === true;
    const subscription = setBusinessPlan(businessId, planCode, {
      status,
      days: days ?? undefined,
      grantCredits,
    });
    json(res, 200, { subscription });
    return true;
  }

  if (path === "/admin/subscriptions/sweep" && req.method === "POST") {
    json(res, 200, { expired: sweepSubscriptions() });
    return true;
  }

  if (path === "/admin/invoices/confirm" && req.method === "POST") {
    const body = await readJson(req);
    const invoiceId = optionalString(body.invoiceId, 80);
    if (!invoiceId) {
      json(res, 400, { error: { code: "VALIDATION", message: "invoiceId requerido" } });
      return true;
    }
    const providerPaymentId = optionalString(body.providerPaymentId, 200);
    const invoice = confirmInvoice(invoiceId, providerPaymentId, "admin");
    notifyInvoicePaid(invoiceId);
    const existing = invoiceById(invoiceId);
    json(res, 200, {
      invoice,
      subscription: existing ? subscriptionView(existing.business_id) : null,
    });
    return true;
  }

  if (path === "/admin/invoices" && req.method === "GET") {
    const businessId = url.searchParams.get("businessId");
    if (!businessId) {
      json(res, 400, { error: { code: "VALIDATION", message: "falta businessId" } });
      return true;
    }
    json(res, 200, { invoices: invoicesFor(businessId, 200) });
    return true;
  }

  return false;
}

export async function handleBilling(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): Promise<boolean> {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (await userRoutes(req, res, path)) return true;
    if (await adminRoutes(req, res, path, url)) return true;
    return false;
  } catch (error) {
    fail(res, error);
    return true;
  }
}
