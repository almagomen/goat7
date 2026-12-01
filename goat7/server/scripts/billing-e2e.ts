import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const PORT = Number(process.env.MICRO_PORT ?? 18861);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = "billing-admin-token";
const EMAIL = "billing-e2e@goat7.local";
const PASSWORD = "billing1234";

let failures = 0;
let childLog = "";

function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    console.log(`PASS ${name}${detail ? ` — ${detail}` : ""}`);
  } else {
    failures += 1;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

async function request(
  path: string,
  options: { method?: string; token?: string; admin?: boolean; body?: unknown; raw?: string } = {},
): Promise<{ status: number; json: any; text: string }> {
  const headers: Record<string, string> = {};
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.admin) headers.authorization = `Bearer ${ADMIN}`;
  if (options.body !== undefined || options.raw !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${BASE}${path}`, {
    method: options.method ?? "GET",
    headers,
    body: options.raw !== undefined ? options.raw : options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json, text };
}

async function waitForHealth(timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${BASE}/health`);
      if (response.ok) return true;
    } catch {
      /* booting */
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

function bootMicro(dbPath: string): ChildProcess {
  const child = spawn(process.execPath, ["--experimental-strip-types", "src/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      SEED_DEMO: "0",
      PORT: String(PORT),
      DB_PATH: dbPath,
      BILLING_AUTO_APPROVE: "0",
      TRIAL_DAYS: "7",
      TRIAL_CREDITS_MINOR: "500000",
      ADS_AUTOMATION_MS: "60000",
      CHAT_OUTBOX_MS: "60000",
      LOG_LEVEL: "warn",
      ADMIN_TOKEN: ADMIN,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (chunk: Buffer) => {
    childLog += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    childLog += chunk.toString();
  });
  return child;
}

async function stop(child: ChildProcess | null): Promise<void> {
  if (!child) return;
  child.kill();
  await new Promise((resolve) => setTimeout(resolve, 400));
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "s5-billing-"));
  const dbPath = join(dir, "billing.db");
  const child = bootMicro(dbPath);
  let db: DatabaseSync | null = null;
  try {
    ok("micro arriba", await waitForHealth());

    const register = await request("/api/auth/register", {
      method: "POST",
      body: { email: EMAIL, password: PASSWORD, firstName: "Billing", lastName: "E2E" },
    });
    const token = register.json?.token as string | undefined;
    const businessId = register.json?.user?.businessId as string | undefined;
    ok("registro", register.status === 201 && Boolean(token) && Boolean(businessId));
    if (!token || !businessId) return;

    const me = await request("/api/v1/users/me", { token });
    ok(
      "users/me trae suscripción",
      me.status === 200 && me.json?.business?.subscription?.status === "trial",
      `status=${me.json?.business?.subscription?.status}`,
    );

    const noAuth = await request("/api/v1/plans");
    ok("planes exige sesión", noAuth.status === 401);

    const plans = await request("/api/v1/plans", { token });
    ok(
      "catálogo de planes",
      plans.status === 200 && (plans.json?.data ?? []).length === 2,
      `n=${(plans.json?.data ?? []).length}`,
    );

    const trial = await request("/api/v1/subscription", { token });
    const trialData = trial.json?.data;
    ok(
      "trial de 7 días",
      trial.status === 200 &&
        trialData?.subscription?.status === "trial" &&
        trialData?.subscription?.planCode === "basico" &&
        trialData?.subscription?.daysLeft === 7,
      `status=${trialData?.subscription?.status} days=${trialData?.subscription?.daysLeft}`,
    );
    ok(
      "créditos de prueba acreditados",
      trialData?.credits?.balanceMinor === 500_000,
      `balance=${trialData?.credits?.balanceMinor}`,
    );
    ok(
      "límites del plan básico",
      trialData?.entitlements?.limits?.binanceAccounts === 1 &&
        trialData?.entitlements?.limits?.positioningBots === 3 &&
        trialData?.entitlements?.active === true,
      JSON.stringify(trialData?.entitlements?.limits),
    );

    const checkout = await request("/api/v1/subscription/checkout", {
      method: "POST",
      token,
      body: { planCode: "pro", provider: "manual" },
    });
    const invoiceId = checkout.json?.data?.invoice?.id as string | undefined;
    ok(
      "checkout manual pendiente",
      checkout.status === 200 &&
        checkout.json?.data?.invoice?.status === "pending" &&
        typeof checkout.json?.data?.checkout?.instructions === "string",
      `status=${checkout.status} ref=${checkout.json?.data?.invoice?.reference}`,
    );
    if (!invoiceId) return;

    const confirmed = await request("/admin/invoices/confirm", {
      method: "POST",
      admin: true,
      body: { invoiceId },
    });
    ok(
      "admin confirma factura",
      confirmed.status === 200 && confirmed.json?.invoice?.status === "paid",
      `status=${confirmed.status}`,
    );

    const active = await request("/api/v1/subscription", { token });
    const activeData = active.json?.data;
    ok(
      "plan pro activo",
      activeData?.subscription?.status === "active" &&
        activeData?.subscription?.planCode === "pro" &&
        activeData?.plan?.code === "pro",
      `status=${activeData?.subscription?.status} plan=${activeData?.subscription?.planCode}`,
    );
    ok(
      "créditos iniciales del plan",
      activeData?.credits?.balanceMinor === 10_500_000,
      `balance=${activeData?.credits?.balanceMinor}`,
    );
    ok(
      "límites del plan pro",
      activeData?.entitlements?.limits?.binanceAccounts === 3 &&
        activeData?.entitlements?.limits?.positioningBots === 10,
      JSON.stringify(activeData?.entitlements?.limits),
    );

    db = new DatabaseSync(dbPath);
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare(
      `INSERT INTO binance_accounts
        (id, business_id, exchange, name, username, currency, api_key_enc, api_secret_enc,
         key_permissions, is_active, bot_allowed, last_polled_at, last_error, poll_failures,
         next_poll_at, created_at, updated_at)
       VALUES (?, ?, 'BINANCE', 'cuenta-e2e', 'e2e', 'USDT', 'x', 'x', '{"canTrade":true}', 1, 0, NULL, NULL, 0, NULL, ?, ?)`,
    ).run("bac_billing_e2e", businessId, new Date().toISOString(), new Date().toISOString());

    let lastAdStatus = 0;
    for (let index = 1; index <= 10; index += 1) {
      const ad = await request("/api/v1/ads", {
        method: "POST",
        token,
        body: {
          accountId: "bac_billing_e2e",
          tradeType: "SELL",
          asset: "USDT",
          fiat: "VES",
          price: String(40 + index),
          payMethods: ["Pago Movil"],
        },
      });
      lastAdStatus = ad.status;
    }
    ok("diez anuncios permitidos", lastAdStatus === 200, `last=${lastAdStatus}`);

    const overflow = await request("/api/v1/ads", {
      method: "POST",
      token,
      body: {
        accountId: "bac_billing_e2e",
        tradeType: "SELL",
        asset: "USDT",
        fiat: "VES",
        price: "55",
        payMethods: ["Pago Movil"],
      },
    });
    ok(
      "límite de anuncios bloquea el once",
      overflow.status === 403 && overflow.json?.error?.code === "PLAN_LIMIT_REACHED",
      `status=${overflow.status} code=${overflow.json?.error?.code}`,
    );

    const scheduled = await request("/api/v1/subscription/cancel", {
      method: "POST",
      token,
      body: { atPeriodEnd: true },
    });
    ok(
      "cancelación a fin de periodo",
      scheduled.status === 200 && scheduled.json?.data?.subscription?.cancelAtPeriodEnd === true,
    );
    const resumed = await request("/api/v1/subscription/resume", { method: "POST", token, body: {} });
    ok(
      "reanudación",
      resumed.status === 200 && resumed.json?.data?.subscription?.cancelAtPeriodEnd === false,
    );

    const past = new Date(Date.now() - 60_000).toISOString();
    db.prepare("UPDATE subscriptions SET end_at = ?, status = 'active' WHERE business_id = ?").run(past, businessId);
    const sweep = await request("/admin/subscriptions/sweep", { method: "POST", admin: true, body: {} });
    ok("sweep expira suscripciones", sweep.status === 200 && sweep.json?.expired === 1, `expired=${sweep.json?.expired}`);

    const expired = await request("/api/v1/subscription", { token });
    ok(
      "suscripción vencida",
      expired.json?.data?.subscription?.status === "expired" &&
        expired.json?.data?.entitlements?.active === false,
      `status=${expired.json?.data?.subscription?.status}`,
    );

    const blockedAd = await request("/api/v1/ads", {
      method: "POST",
      token,
      body: {
        accountId: "bac_billing_e2e",
        tradeType: "SELL",
        asset: "USDT",
        fiat: "VES",
        price: "60",
        payMethods: ["Pago Movil"],
      },
    });
    ok(
      "plan vencido bloquea anuncios",
      blockedAd.status === 403 && blockedAd.json?.error?.code === "PLAN_INACTIVE",
      `status=${blockedAd.status} code=${blockedAd.json?.error?.code}`,
    );

    const renew = await request("/api/v1/subscription/checkout", {
      method: "POST",
      token,
      body: { planCode: "pro", provider: "manual" },
    });
    const renewId = renew.json?.data?.invoice?.id as string | undefined;
    const renewConfirm = renewId
      ? await request("/admin/invoices/confirm", { method: "POST", admin: true, body: { invoiceId: renewId } })
      : null;
    ok(
      "renovación confirmada",
      renew.status === 200 && renewConfirm?.status === 200 && renewConfirm?.json?.invoice?.status === "paid",
    );
    const renewed = await request("/api/v1/subscription", { token });
    ok(
      "renovación acredita créditos mensuales",
      renewed.json?.data?.subscription?.status === "active" &&
        renewed.json?.data?.credits?.balanceMinor === 13_000_000,
      `balance=${renewed.json?.data?.credits?.balanceMinor}`,
    );

    const webhook = await request("/api/v1/billing/webhook/stripe", {
      method: "POST",
      raw: "{}",
    });
    ok(
      "webhook sin configurar se rechaza",
      webhook.status === 503 && webhook.json?.error?.code === "PROVIDER_NOT_CONFIGURED",
      `status=${webhook.status} code=${webhook.json?.error?.code}`,
    );

    const immediate = await request("/api/v1/subscription/cancel", {
      method: "POST",
      token,
      body: { atPeriodEnd: false },
    });
    ok(
      "cancelación inmediata",
      immediate.status === 200 && immediate.json?.data?.subscription?.status === "cancelled",
      `status=${immediate.json?.data?.subscription?.status}`,
    );
    const resumeExpired = await request("/api/v1/subscription/resume", { method: "POST", token, body: {} });
    ok(
      "no se reanuda una cancelada",
      resumeExpired.status === 409 && resumeExpired.json?.error?.code === "SUBSCRIPTION_INACTIVE",
      `status=${resumeExpired.status} code=${resumeExpired.json?.error?.code}`,
    );

    const ledger = await request(`/admin/ledger?businessId=${encodeURIComponent(businessId)}`, { admin: true });
    ok(
      "libro de créditos cuadra",
      ledger.status === 200 && ledger.json?.check?.ok === true,
      `balance=${ledger.json?.check?.balance} sum=${ledger.json?.check?.ledgerSum}`,
    );

    const adminPlans = await request("/admin/plans", { admin: true });
    ok(
      "admin lista planes",
      adminPlans.status === 200 && (adminPlans.json?.plans ?? []).length === 2,
      `n=${(adminPlans.json?.plans ?? []).length}`,
    );

    const upsert = await request("/admin/plans", {
      method: "POST",
      admin: true,
      body: {
        code: "equipo",
        name: "Plan Equipo",
        priceMinor: 49900,
        currency: "USD",
        initialCreditsMinor: 20000000,
        maxBinanceAccounts: 5,
        maxPositioningBots: 20,
        maxOperators: 10,
        maxKycLevels: 5,
        sortOrder: 3,
      },
    });
    ok(
      "admin crea plan",
      upsert.status === 200 && upsert.json?.plan?.code === "equipo" && upsert.json?.plan?.limits?.positioningBots === 20,
      `status=${upsert.status}`,
    );

    const setPlan = await request("/admin/subscriptions", {
      method: "POST",
      admin: true,
      body: { businessId, planCode: "equipo", status: "active", days: 30, grantCredits: true },
    });
    ok(
      "admin cambia plan",
      setPlan.status === 200 &&
        setPlan.json?.subscription?.subscription?.planCode === "equipo" &&
        setPlan.json?.subscription?.subscription?.status === "active",
      `status=${setPlan.status}`,
    );
  } finally {
    db?.close();
    await stop(child);
    rmSync(dir, { recursive: true, force: true });
  }
  if (failures) {
    console.log(`\nFAIL billing-e2e (${failures})`);
    if (childLog) console.log(childLog.slice(-4_000));
    process.exit(1);
  }
  console.log("\nPASS billing-e2e");
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
