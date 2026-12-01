function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`env ${name} no es un numero: ${raw}`);
  return value;
}

function bool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  return raw === "1" || raw.toLowerCase() === "true";
}

export const config = {
  host: process.env.HOST ?? "127.0.0.1",
  port: num("PORT", 8787),
  nodeEnv: (process.env.NODE_ENV ?? "development").toLowerCase(),
  isProduction:
    (process.env.NODE_ENV ?? "").toLowerCase() === "production" || bool("STRICT_PROD", false),
  panelUrl: process.env.PANEL_URL ?? `http://127.0.0.1:${num("PORT", 8787)}`,
  corsOrigins: (process.env.CORS_ORIGINS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean),
  dbPath: process.env.DB_PATH ?? "./data/goat7.db",
  adminToken: process.env.ADMIN_TOKEN ?? "dev-admin-token",
  accessTtlMin: num("ACCESS_TTL_MIN", 60),
  refreshTtlDays: num("REFRESH_TTL_DAYS", 30),
  stepTimeoutMs: num("STEP_TIMEOUT_MS", 120_000),
  offlineThresholdMs: num("OFFLINE_THRESHOLD_MS", 30_000),
  queueHoldTtlMs: num("QUEUE_HOLD_TTL_MS", 15 * 60_000),
  queueSweepMs: num("QUEUE_SWEEP_MS", 30_000),
  busyRetryMs: num("BUSY_RETRY_MS", 5_000),
  busyRetryMax: num("BUSY_RETRY_MAX", 60),
  minAgentVersion: process.env.MIN_AGENT_VERSION ?? "",
  defaultFeeMinor: num("DEFAULT_FEE_MINOR", 0),
  paymentsEnabled: bool("PAYMENTS_ENABLED", true),
  emailCodeFile: process.env.EMAIL_CODE_FILE ?? "./data/email-codes.log",
  emailCodeCooldownSec: num("EMAIL_CODE_COOLDOWN_SEC", 30),
  emailCodeTtlMin: num("EMAIL_CODE_TTL_MIN", 10),
  kycDir: process.env.KYC_DIR ?? "./data/kyc",
  kycMaxBytes: num("KYC_MAX_BYTES", 3_000_000),
  updateDir: process.env.UPDATE_DIR ?? "./data/updates",
  updateSigningKey: process.env.UPDATE_SIGNING_KEY ?? "",
  updatePublicKey: process.env.UPDATE_PUBLIC_KEY ?? "",
  orderSigningKey: process.env.ORDER_SIGNING_KEY ?? "",
  binanceBaseUrl: process.env.BINANCE_BASE_URL ?? "https://api.binance.com",
  binanceMasterKey: process.env.BINANCE_MASTER_KEY ?? "",
  binancePollMs: num("BINANCE_POLL_MS", 30_000),
  binanceRecvWindow: num("BINANCE_RECV_WINDOW", 5_000),
  binanceAgentSapi: bool("BINANCE_AGENT_SAPI", false),
  skipBalanceCheck: bool("SKIP_BALANCE_CHECK", false),
  egressIp: process.env.EGRESS_IP ?? "",
  p2pAutomationMs: num("P2P_AUTOMATION_MS", 15_000),
  systemPaymentLimit: process.env.SYSTEM_PAYMENT_LIMIT ?? "",
  chatBridgeUrl: (process.env.CHAT_BRIDGE_URL ?? "").replace(/\/+$/, ""),
  chatBridgeToken: process.env.CHAT_BRIDGE_TOKEN ?? "",
  chatTransport: process.env.CHAT_TRANSPORT ?? "",
  chatOutboxMs: num("CHAT_OUTBOX_MS", 3_000),
  chatMaxAttempts: num("CHAT_MAX_ATTEMPTS", 6),
  autoReceipt: bool("AUTO_RECEIPT", true),
  autoMarkPaid: bool("AUTO_MARK_PAID", false),
  autoMessages: bool("AUTO_MESSAGES", true),
  adsAutomationMs: num("ADS_AUTOMATION_MS", 60_000),
  adsPriceCooldownMs: num("ADS_PRICE_COOLDOWN_MS", 15 * 60_000),
  adActionMaxAttempts: num("AD_ACTION_MAX_ATTEMPTS", 6),
  trialDays: num("TRIAL_DAYS", 7),
  trialPlanCode: process.env.TRIAL_PLAN_CODE ?? "basico",
  trialCreditsMinor: num("TRIAL_CREDITS_MINOR", 500_000),
  billingAutoApprove: bool("BILLING_AUTO_APPROVE", false),
  billingSweepMs: num("BILLING_SWEEP_MS", 60_000),
  notifyDeliveryMs: num("NOTIFY_DELIVERY_MS", 5_000),
  notifyRetryMs: num("NOTIFY_RETRY_MS", 30_000),
  notifyMaxAttempts: num("NOTIFY_MAX_ATTEMPTS", 5),
  emailProvider: (process.env.EMAIL_PROVIDER ?? "").toLowerCase(),
  emailApiUrl: process.env.EMAIL_API_URL ?? "https://api.resend.com/emails",
  emailApiKey: process.env.EMAIL_API_KEY ?? "",
  emailApiToken: process.env.EMAIL_API_TOKEN ?? process.env.EMAIL_API_KEY ?? "",
  emailFrom: process.env.EMAIL_FROM ?? "",
  whatsappApiUrl: process.env.WHATSAPP_API_URL ?? "",
  whatsappToken: process.env.WHATSAPP_TOKEN ?? "",
  stripeSecretKey: process.env.STRIPE_SECRET_KEY ?? "",
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET ?? "",
  binancePayApiKey: process.env.BINANCE_PAY_API_KEY ?? "",
  binancePayApiSecret: process.env.BINANCE_PAY_API_SECRET ?? "",
  logLevel: process.env.LOG_LEVEL ?? "info",
} as const;

export type Config = typeof config;

export function validateProductionConfig(env: NodeJS.ProcessEnv = process.env): string[] {
  const isProd =
    (env.NODE_ENV ?? "").toLowerCase() === "production" ||
    env.STRICT_PROD === "1" ||
    (env.STRICT_PROD ?? "").toLowerCase() === "true";
  if (!isProd) return [];

  const issues: string[] = [];
  const adminToken = (env.ADMIN_TOKEN ?? "").trim();
  if (!adminToken || adminToken === "dev-admin-token" || adminToken.length < 24) {
    issues.push("ADMIN_TOKEN debe estar definido en producción con al menos 24 caracteres aleatorios");
  }
  if ((env.DEV_2FA_CODE ?? "").trim() !== "") {
    issues.push("DEV_2FA_CODE no puede estar activo en producción");
  }
  if ((env.DEV_EMAIL_CODE ?? "").trim() !== "") {
    issues.push("DEV_EMAIL_CODE no puede estar activo en producción");
  }
  if (env.SEED_DEMO === "1" || (env.SEED_DEMO ?? "").toLowerCase() === "true") {
    issues.push("SEED_DEMO no puede estar activo en producción");
  }
  if (env.BILLING_AUTO_APPROVE === "1" || (env.BILLING_AUTO_APPROVE ?? "").toLowerCase() === "true") {
    issues.push("BILLING_AUTO_APPROVE no puede estar activo en producción");
  }
  return issues;
}

export function assertProductionConfig(env: NodeJS.ProcessEnv = process.env): void {
  const issues = validateProductionConfig(env);
  if (issues.length > 0) {
    throw new Error(`Configuración insegura para producción:\n- ${issues.join("\n- ")}`);
  }
}
