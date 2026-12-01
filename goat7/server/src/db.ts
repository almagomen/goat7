import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { config } from "./config.ts";

export type Param = string | number | bigint | null | Uint8Array;
export type Row = Record<string, unknown>;

const MIGRATIONS: string[] = [
  `
  CREATE TABLE businesses (
    id              TEXT PRIMARY KEY,
    name            TEXT NOT NULL,
    plan_name       TEXT,
    plan_status     TEXT NOT NULL DEFAULT 'trial',
    plan_end        TEXT,
    credit_balance  INTEGER NOT NULL DEFAULT 0,
    credit_low      INTEGER NOT NULL DEFAULT 0,
    fee_minor       INTEGER NOT NULL DEFAULT 0,
    payments_enabled INTEGER NOT NULL DEFAULT 1,
    twofa_method    TEXT,
    thresholds      TEXT NOT NULL DEFAULT '{}',
    created_at      TEXT NOT NULL
  );

  CREATE TABLE users (
    id            TEXT PRIMARY KEY,
    business_id   TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    email         TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role          TEXT NOT NULL DEFAULT 'owner',
    totp_secret   TEXT,
    created_at    TEXT NOT NULL
  );

  CREATE TABLE device_tokens (
    id              TEXT PRIMARY KEY,
    user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    label           TEXT,
    access_hash     TEXT NOT NULL UNIQUE,
    access_expires  TEXT NOT NULL,
    refresh_hash    TEXT NOT NULL UNIQUE,
    refresh_expires TEXT NOT NULL,
    revoked_at      TEXT,
    created_at      TEXT NOT NULL
  );

  CREATE TABLE devices (
    fingerprint  TEXT PRIMARY KEY,
    business_id  TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    serial       TEXT,
    label        TEXT,
    alias        TEXT,
    device_type  TEXT,
    online       INTEGER NOT NULL DEFAULT 0,
    packages     TEXT NOT NULL DEFAULT '[]',
    capabilities TEXT NOT NULL DEFAULT '[]',
    last_seen    TEXT,
    created_at   TEXT NOT NULL
  );

  CREATE TABLE accounts (
    account_ref        TEXT PRIMARY KEY,
    business_id        TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    provider_code      TEXT NOT NULL,
    bank_label         TEXT NOT NULL,
    channel            TEXT NOT NULL DEFAULT 'ANDROID',
    rails              TEXT NOT NULL DEFAULT '[]',
    device_fingerprint TEXT REFERENCES devices(fingerprint),
    created_at         TEXT NOT NULL
  );

  CREATE TABLE orders (
    external_id           TEXT PRIMARY KEY,
    business_id           TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    account_ref           TEXT NOT NULL REFERENCES accounts(account_ref),
    amount                TEXT NOT NULL,
    currency              TEXT NOT NULL,
    destination_account   TEXT NOT NULL,
    destination_holder    TEXT,
    destination_document  TEXT,
    destination_bank_code TEXT,
    execution_rail        TEXT NOT NULL,
    status                TEXT NOT NULL,
    failure_code          TEXT,
    reference             TEXT,
    created_at            TEXT NOT NULL,
    updated_at            TEXT NOT NULL
  );

  CREATE TABLE executions (
    id                 TEXT PRIMARY KEY,
    order_id           TEXT NOT NULL REFERENCES orders(external_id) ON DELETE CASCADE,
    account_ref        TEXT NOT NULL,
    device_fingerprint TEXT,
    channel            TEXT NOT NULL,
    status             TEXT NOT NULL,
    dry_run            INTEGER NOT NULL DEFAULT 0,
    current_seq        INTEGER NOT NULL DEFAULT 0,
    created_at         TEXT NOT NULL,
    finished_at        TEXT
  );

  CREATE TABLE steps (
    id             TEXT PRIMARY KEY,
    execution_id   TEXT NOT NULL REFERENCES executions(id) ON DELETE CASCADE,
    seq            INTEGER NOT NULL,
    kind           TEXT NOT NULL,
    special        TEXT,
    payload        TEXT NOT NULL,
    status         TEXT NOT NULL,
    result         TEXT,
    dispatched_at  TEXT,
    completed_at   TEXT,
    UNIQUE (execution_id, seq)
  );

  CREATE TABLE credit_ledger (
    id          TEXT PRIMARY KEY,
    business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    delta_minor INTEGER NOT NULL,
    reason      TEXT NOT NULL,
    order_id    TEXT,
    actor       TEXT,
    created_at  TEXT NOT NULL
  );

  CREATE TABLE audit (
    id          TEXT PRIMARY KEY,
    business_id TEXT,
    actor       TEXT,
    action      TEXT NOT NULL,
    data        TEXT NOT NULL,
    created_at  TEXT NOT NULL
  );

  CREATE INDEX idx_orders_business ON orders(business_id, created_at);
  CREATE INDEX idx_executions_account ON executions(account_ref, status);
  CREATE INDEX idx_steps_execution ON steps(execution_id, seq);
  CREATE INDEX idx_ledger_business ON credit_ledger(business_id, created_at);
  `,
  `
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE pending_2fa (
    token_hash TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    attempts   INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE TABLE desktop_codes (
    code_hash    TEXT PRIMARY KEY,
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    challenge    TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    state        TEXT,
    expires_at   TEXT NOT NULL,
    used_at      TEXT,
    created_at   TEXT NOT NULL
  );

  CREATE INDEX idx_sessions_user ON sessions(user_id);
  CREATE INDEX idx_desktop_codes_expiry ON desktop_codes(expires_at);
  `,
  `
  ALTER TABLE executions ADD COLUMN held_until TEXT;
  CREATE INDEX idx_executions_held ON executions(status, held_until);
  `,
  `
  CREATE TABLE IF NOT EXISTS email_codes (
    id         TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_hash  TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    attempts   INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_email_codes_user ON email_codes(user_id, created_at);
  `,
  `
  ALTER TABLE executions ADD COLUMN held_reason TEXT;
  `,
  `
  ALTER TABLE executions ADD COLUMN retry_at TEXT;
  ALTER TABLE executions ADD COLUMN busy_retries INTEGER NOT NULL DEFAULT 0;
  `,
  `
  CREATE TABLE IF NOT EXISTS payment_email_codes (
    business_id TEXT PRIMARY KEY,
    code_hash   TEXT NOT NULL,
    expires_at  TEXT NOT NULL,
    attempts    INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL
  );
  `,
  `
  CREATE TABLE IF NOT EXISTS support_reports (
    id                  TEXT PRIMARY KEY,
    business_id         TEXT,
    order_external_id   TEXT,
    device_fingerprint  TEXT,
    agent_version       TEXT,
    source              TEXT,
    contact_email       TEXT,
    message             TEXT NOT NULL,
    status              TEXT NOT NULL DEFAULT 'open',
    created_at          TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_support_created ON support_reports(created_at);
  CREATE INDEX IF NOT EXISTS idx_support_business ON support_reports(business_id, created_at);
  `,
  `
  ALTER TABLE executions ADD COLUMN provider_payment_id TEXT;
  `,
  `
  CREATE TABLE IF NOT EXISTS binance_accounts (
    id             TEXT PRIMARY KEY,
    business_id    TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    exchange       TEXT NOT NULL DEFAULT 'BINANCE',
    name           TEXT NOT NULL,
    username       TEXT,
    currency       TEXT NOT NULL DEFAULT 'USDT',
    api_key_enc    TEXT NOT NULL,
    api_secret_enc TEXT NOT NULL,
    key_permissions TEXT NOT NULL DEFAULT '{}',
    is_active      INTEGER NOT NULL DEFAULT 1,
    bot_allowed    INTEGER NOT NULL DEFAULT 0,
    last_polled_at TEXT,
    last_error     TEXT,
    poll_failures  INTEGER NOT NULL DEFAULT 0,
    next_poll_at   TEXT,
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_binance_accounts_business
    ON binance_accounts(business_id, is_active);

  CREATE TABLE IF NOT EXISTS binance_orders (
    id             TEXT PRIMARY KEY,
    account_id     TEXT NOT NULL REFERENCES binance_accounts(id) ON DELETE CASCADE,
    business_id    TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    order_number   TEXT NOT NULL,
    trade_type     TEXT,
    asset          TEXT,
    fiat           TEXT,
    amount         TEXT,
    price          TEXT,
    total_price    TEXT,
    status         TEXT,
    pay_method     TEXT,
    counterpart    TEXT,
    commission     TEXT,
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL,
    raw            TEXT NOT NULL,
    UNIQUE (account_id, order_number)
  );

  CREATE INDEX IF NOT EXISTS idx_binance_orders_business
    ON binance_orders(business_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_binance_orders_account
    ON binance_orders(account_id, created_at);

  CREATE TABLE IF NOT EXISTS binance_order_events (
    id           TEXT PRIMARY KEY,
    account_id   TEXT NOT NULL REFERENCES binance_accounts(id) ON DELETE CASCADE,
    business_id  TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    order_number TEXT NOT NULL,
    event        TEXT NOT NULL,
    data         TEXT,
    created_at   TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_binance_events_order
    ON binance_order_events(account_id, order_number, created_at);
  `,
  `
  ALTER TABLE binance_orders ADD COLUMN pay_info TEXT;
  ALTER TABLE binance_orders ADD COLUMN detail_json TEXT;
  ALTER TABLE binance_orders ADD COLUMN execution_id TEXT;
  ALTER TABLE binance_orders ADD COLUMN payment_status TEXT;
  ALTER TABLE binance_orders ADD COLUMN payment_error TEXT;
  ALTER TABLE binance_orders ADD COLUMN paid_at TEXT;
  ALTER TABLE binance_orders ADD COLUMN integration_id TEXT;
  ALTER TABLE binance_orders ADD COLUMN receipt TEXT;

  CREATE TABLE IF NOT EXISTS bank_integrations (
    id                  TEXT PRIMARY KEY,
    business_id         TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    binance_account_id  TEXT NOT NULL REFERENCES binance_accounts(id) ON DELETE CASCADE,
    account_ref         TEXT NOT NULL REFERENCES accounts(account_ref) ON DELETE CASCADE,
    pay_method          TEXT NOT NULL,
    pay_method_key      TEXT NOT NULL,
    rail                TEXT NOT NULL,
    currency            TEXT NOT NULL,
    auto_pay            INTEGER NOT NULL DEFAULT 0,
    is_active           INTEGER NOT NULL DEFAULT 1,
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL,
    UNIQUE (binance_account_id, pay_method_key)
  );

  CREATE INDEX IF NOT EXISTS idx_bank_integrations_business
    ON bank_integrations(business_id, is_active);

  CREATE TABLE IF NOT EXISTS bank_limits (
    id             TEXT PRIMARY KEY,
    business_id    TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    integration_id TEXT NOT NULL REFERENCES bank_integrations(id) ON DELETE CASCADE,
    currency       TEXT NOT NULL,
    daily_limit    TEXT,
    weekly_limit   TEXT,
    per_order_limit TEXT,
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL,
    UNIQUE (integration_id)
  );

  CREATE TABLE IF NOT EXISTS bank_pauses (
    id             TEXT PRIMARY KEY,
    business_id    TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    integration_id TEXT REFERENCES bank_integrations(id) ON DELETE CASCADE,
    reason         TEXT,
    until          TEXT,
    created_at     TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_bank_pauses_business
    ON bank_pauses(business_id, created_at);
  `,
  `
  ALTER TABLE binance_orders ADD COLUMN released_at TEXT;

  CREATE TABLE IF NOT EXISTS chat_threads (
    id                   TEXT PRIMARY KEY,
    business_id          TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    account_id           TEXT NOT NULL REFERENCES binance_accounts(id) ON DELETE CASCADE,
    order_number         TEXT NOT NULL,
    counterpart          TEXT,
    last_message_at      TEXT,
    last_message_preview TEXT,
    unread               INTEGER NOT NULL DEFAULT 0,
    created_at           TEXT NOT NULL,
    updated_at           TEXT NOT NULL,
    UNIQUE (account_id, order_number)
  );

  CREATE INDEX IF NOT EXISTS idx_chat_threads_business
    ON chat_threads(business_id, last_message_at);

  CREATE TABLE IF NOT EXISTS chat_messages (
    id           TEXT PRIMARY KEY,
    business_id  TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    account_id   TEXT NOT NULL,
    order_number TEXT NOT NULL,
    external_id  TEXT,
    sender       TEXT NOT NULL,
    content      TEXT NOT NULL,
    message_type TEXT NOT NULL DEFAULT 'TEXT',
    status       TEXT NOT NULL DEFAULT 'sent',
    error        TEXT,
    created_at   TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_chat_messages_thread
    ON chat_messages(account_id, order_number, created_at);

  CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_messages_external
    ON chat_messages(account_id, order_number, external_id)
    WHERE external_id IS NOT NULL;

  CREATE TABLE IF NOT EXISTS chat_outbox (
    id              TEXT PRIMARY KEY,
    business_id     TEXT NOT NULL,
    account_id      TEXT NOT NULL,
    order_number    TEXT NOT NULL,
    message_id      TEXT NOT NULL,
    kind            TEXT NOT NULL,
    payload         TEXT NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE,
    status          TEXT NOT NULL DEFAULT 'queued',
    attempts        INTEGER NOT NULL DEFAULT 0,
    next_at         TEXT NOT NULL,
    last_error      TEXT,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_chat_outbox_due
    ON chat_outbox(status, next_at);

  CREATE TABLE IF NOT EXISTS order_actions (
    id           TEXT PRIMARY KEY,
    business_id  TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    account_id   TEXT NOT NULL REFERENCES binance_accounts(id) ON DELETE CASCADE,
    order_number TEXT NOT NULL,
    action       TEXT NOT NULL,
    payload      TEXT,
    status       TEXT NOT NULL DEFAULT 'queued',
    attempts     INTEGER NOT NULL DEFAULT 0,
    next_at      TEXT NOT NULL,
    last_error   TEXT,
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    UNIQUE (account_id, order_number, action)
  );

  CREATE INDEX IF NOT EXISTS idx_order_actions_status
    ON order_actions(status, next_at);
  `,
  `
  ALTER TABLE binance_orders ADD COLUMN binance_marked_at TEXT;
  `,
  `
  CREATE TABLE IF NOT EXISTS ads (
    id            TEXT PRIMARY KEY,
    business_id   TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    account_id    TEXT NOT NULL REFERENCES binance_accounts(id) ON DELETE CASCADE,
    adv_no        TEXT,
    trade_type    TEXT NOT NULL DEFAULT 'SELL',
    asset         TEXT NOT NULL DEFAULT 'USDT',
    fiat          TEXT NOT NULL DEFAULT 'VES',
    price         TEXT NOT NULL,
    min_amount    TEXT,
    max_amount    TEXT,
    total_amount  TEXT,
    available     TEXT,
    pay_methods   TEXT NOT NULL DEFAULT '[]',
    status        TEXT NOT NULL DEFAULT 'pending',
    auto_price    INTEGER NOT NULL DEFAULT 0,
    margin_pct    TEXT,
    price_floor   TEXT,
    price_ceiling TEXT,
    remarks       TEXT,
    last_synced_at TEXT,
    price_updated_at TEXT,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_ads_business
    ON ads(business_id, status);

  CREATE INDEX IF NOT EXISTS idx_ads_account
    ON ads(account_id, status);

  CREATE TABLE IF NOT EXISTS ad_actions (
    id           TEXT PRIMARY KEY,
    business_id  TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    account_id   TEXT NOT NULL REFERENCES binance_accounts(id) ON DELETE CASCADE,
    ad_id        TEXT NOT NULL REFERENCES ads(id) ON DELETE CASCADE,
    action       TEXT NOT NULL,
    payload      TEXT NOT NULL DEFAULT '{}',
    status       TEXT NOT NULL DEFAULT 'queued',
    attempts     INTEGER NOT NULL DEFAULT 0,
    next_at      TEXT NOT NULL,
    last_error   TEXT,
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_ad_actions_status
    ON ad_actions(status, next_at);

  CREATE INDEX IF NOT EXISTS idx_ad_actions_ad
    ON ad_actions(ad_id, action, status);

  CREATE TABLE IF NOT EXISTS price_refs (
    business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    asset       TEXT NOT NULL,
    fiat        TEXT NOT NULL,
    price       TEXT NOT NULL,
    source      TEXT NOT NULL DEFAULT 'manual',
    updated_at  TEXT NOT NULL,
    PRIMARY KEY (business_id, asset, fiat)
  );

  CREATE TABLE IF NOT EXISTS message_templates (
    id          TEXT PRIMARY KEY,
    business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    account_id  TEXT NOT NULL REFERENCES binance_accounts(id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    event       TEXT NOT NULL,
    body        TEXT NOT NULL,
    enabled     INTEGER NOT NULL DEFAULT 1,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL,
    UNIQUE (business_id, account_id, event)
  );

  CREATE INDEX IF NOT EXISTS idx_message_templates_business
    ON message_templates(business_id, event, enabled);
  `,
  `
  CREATE TABLE IF NOT EXISTS plans (
    code                         TEXT PRIMARY KEY,
    name                         TEXT NOT NULL,
    description                  TEXT,
    price_minor                  INTEGER NOT NULL DEFAULT 0,
    currency                     TEXT NOT NULL DEFAULT 'USD',
    interval                     TEXT NOT NULL DEFAULT 'month',
    initial_credits_minor        INTEGER NOT NULL DEFAULT 0,
    monthly_credits_minor        INTEGER NOT NULL DEFAULT 0,
    credits_per_order_minor      INTEGER NOT NULL DEFAULT 0,
    credits_per_otc_message_minor INTEGER NOT NULL DEFAULT 0,
    max_credits_minor            INTEGER NOT NULL DEFAULT 0,
    max_binance_accounts         INTEGER NOT NULL DEFAULT 1,
    max_positioning_bots         INTEGER NOT NULL DEFAULT 1,
    max_operators                INTEGER NOT NULL DEFAULT 1,
    max_kyc_levels               INTEGER NOT NULL DEFAULT 0,
    features                     TEXT NOT NULL DEFAULT '{}',
    payment_fees                 TEXT NOT NULL DEFAULT '{}',
    is_active                    INTEGER NOT NULL DEFAULT 1,
    sort_order                   INTEGER NOT NULL DEFAULT 0,
    created_at                   TEXT NOT NULL,
    updated_at                   TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS subscriptions (
    id                          TEXT PRIMARY KEY,
    business_id                 TEXT NOT NULL UNIQUE REFERENCES businesses(id) ON DELETE CASCADE,
    plan_code                   TEXT NOT NULL REFERENCES plans(code),
    status                      TEXT NOT NULL DEFAULT 'trial',
    payment_status              TEXT NOT NULL DEFAULT 'pending',
    provider                    TEXT,
    start_at                    TEXT NOT NULL,
    end_at                      TEXT,
    trial_ends_at               TEXT,
    cancel_at_period_end        INTEGER NOT NULL DEFAULT 0,
    credits_per_order_minor     INTEGER NOT NULL DEFAULT 0,
    credits_per_otc_message_minor INTEGER NOT NULL DEFAULT 0,
    max_credits_minor           INTEGER NOT NULL DEFAULT 0,
    payment_fees                TEXT NOT NULL DEFAULT '{}',
    welcome_bonus_granted       INTEGER NOT NULL DEFAULT 0,
    last_payment_at             TEXT,
    next_payment_at             TEXT,
    created_at                  TEXT NOT NULL,
    updated_at                  TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_subscriptions_status
    ON subscriptions(status, end_at);

  CREATE TABLE IF NOT EXISTS plan_payments (
    id                  TEXT PRIMARY KEY,
    business_id         TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    subscription_id     TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
    plan_code           TEXT NOT NULL,
    reference           TEXT NOT NULL UNIQUE,
    provider            TEXT NOT NULL,
    provider_payment_id TEXT,
    amount_minor        INTEGER NOT NULL,
    currency            TEXT NOT NULL,
    status              TEXT NOT NULL DEFAULT 'pending',
    period_start        TEXT,
    period_end          TEXT,
    meta                TEXT NOT NULL DEFAULT '{}',
    created_at          TEXT NOT NULL,
    paid_at             TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_plan_payments_business
    ON plan_payments(business_id, created_at);

  CREATE UNIQUE INDEX IF NOT EXISTS idx_plan_payments_provider
    ON plan_payments(provider, provider_payment_id)
    WHERE provider_payment_id IS NOT NULL;
  `,
  `
  ALTER TABLE users ADD COLUMN active INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE users ADD COLUMN disabled_at TEXT;
  ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE users ADD COLUMN totp_pending_secret TEXT;
  ALTER TABLE users ADD COLUMN totp_pending_expires TEXT;
  ALTER TABLE users ADD COLUMN recovery_codes TEXT NOT NULL DEFAULT '[]';

  ALTER TABLE sessions ADD COLUMN ip TEXT;
  ALTER TABLE sessions ADD COLUMN user_agent TEXT;
  ALTER TABLE sessions ADD COLUMN label TEXT;
  ALTER TABLE sessions ADD COLUMN last_seen_at TEXT;

  CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_audit_business ON audit(business_id, created_at);
  `,
  `
  ALTER TABLE users ADD COLUMN first_name TEXT;
  ALTER TABLE users ADD COLUMN last_name TEXT;
  ALTER TABLE users ADD COLUMN phone TEXT;
  ALTER TABLE users ADD COLUMN country TEXT;
  ALTER TABLE users ADD COLUMN timezone TEXT;
  ALTER TABLE users ADD COLUMN last_login_at TEXT;

  CREATE TABLE IF NOT EXISTS notifications (
    id          TEXT PRIMARY KEY,
    business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind        TEXT NOT NULL DEFAULT 'system',
    title       TEXT NOT NULL,
    body        TEXT,
    data        TEXT NOT NULL DEFAULT '{}',
    read_at     TEXT,
    created_at  TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_notifications_user
    ON notifications(user_id, read_at, created_at);

  CREATE INDEX IF NOT EXISTS idx_notifications_business
    ON notifications(business_id, created_at);

  CREATE TABLE IF NOT EXISTS notification_preferences (
    user_id    TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    prefs      TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS kyc_submissions (
    id              TEXT PRIMARY KEY,
    business_id     TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    level           INTEGER NOT NULL,
    status          TEXT NOT NULL DEFAULT 'pending',
    legal_name      TEXT NOT NULL,
    document_type   TEXT NOT NULL,
    document_number TEXT NOT NULL,
    country         TEXT,
    phone           TEXT,
    address         TEXT,
    source_of_funds TEXT,
    notes           TEXT,
    reviewer        TEXT,
    review_notes    TEXT,
    submitted_at    TEXT NOT NULL,
    reviewed_at     TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_kyc_business
    ON kyc_submissions(business_id, status, submitted_at);

  CREATE UNIQUE INDEX IF NOT EXISTS idx_kyc_active_level
    ON kyc_submissions(business_id, level)
    WHERE status IN ('pending', 'approved');
  `,
  `
  CREATE TABLE IF NOT EXISTS notification_outbox (
    id              TEXT PRIMARY KEY,
    notification_id TEXT NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
    user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    channel         TEXT NOT NULL,
    destination     TEXT NOT NULL,
    subject         TEXT NOT NULL,
    body            TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'queued',
    attempts        INTEGER NOT NULL DEFAULT 0,
    next_at         TEXT NOT NULL,
    last_error      TEXT,
    sent_at         TEXT,
    created_at      TEXT NOT NULL,
    UNIQUE (notification_id, channel)
  );

  CREATE INDEX IF NOT EXISTS idx_notification_outbox_due
    ON notification_outbox(status, next_at);

  CREATE INDEX IF NOT EXISTS idx_notification_outbox_user
    ON notification_outbox(user_id, created_at);
  `,
  `
  ALTER TABLE kyc_submissions ADD COLUMN document_file TEXT;
  ALTER TABLE kyc_submissions ADD COLUMN document_name TEXT;
  ALTER TABLE kyc_submissions ADD COLUMN document_mime TEXT;
  ALTER TABLE kyc_submissions ADD COLUMN document_size INTEGER;
  ALTER TABLE kyc_submissions ADD COLUMN document_sha256 TEXT;
  `,
  `
  CREATE TABLE IF NOT EXISTS business_offline_state (
    business_id   TEXT PRIMARY KEY REFERENCES businesses(id) ON DELETE CASCADE,
    offline_since INTEGER NOT NULL,
    updated_at    TEXT NOT NULL
  );
  `,
];

let instance: DatabaseSync | null = null;

export function openDb(path = config.dbPath): DatabaseSync {
  if (instance) return instance;
  const absolute = resolve(path);
  mkdirSync(dirname(absolute), { recursive: true });
  const db = new DatabaseSync(absolute);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY)");
  const applied = new Set(
    (db.prepare("SELECT version FROM schema_migrations").all() as Array<{ version: number }>).map(
      (r) => r.version,
    ),
  );
  MIGRATIONS.forEach((sql, index) => {
    const version = index + 1;
    if (applied.has(version)) return;
    db.exec("BEGIN");
    try {
      db.exec(sql);
      db.prepare("INSERT INTO schema_migrations (version) VALUES (?)").run(version);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
  instance = db;
  return db;
}

export function db(): DatabaseSync {
  return instance ?? openDb();
}

/** Cierra la conexión singleton. Necesario en Windows para poder borrar el archivo. */
export function closeDb(): void {
  if (!instance) return;
  try {
    instance.close();
  } finally {
    instance = null;
  }
}

export function all<T = Row>(sql: string, ...params: Param[]): T[] {
  return db().prepare(sql).all(...params) as T[];
}

export function one<T = Row>(sql: string, ...params: Param[]): T | undefined {
  return db().prepare(sql).get(...params) as T | undefined;
}

export function run(sql: string, ...params: Param[]): { changes: number; lastInsertRowid: number } {
  const result = db().prepare(sql).run(...params);
  return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) };
}

export function tx<T>(fn: () => T): T {
  const handle = db();
  handle.exec("BEGIN IMMEDIATE");
  try {
    const value = fn();
    handle.exec("COMMIT");
    return value;
  } catch (error) {
    handle.exec("ROLLBACK");
    throw error;
  }
}

export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll("-", "")}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function addMinutesIso(minutes: number): string {
  return new Date(Date.now() + minutes * 60_000).toISOString();
}

export function addDaysIso(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString();
}

export function json<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function audit(
  action: string,
  data: unknown,
  businessId: string | null = null,
  actor: string | null = null,
): void {
  run(
    "INSERT INTO audit (id, business_id, actor, action, data, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    newId("aud"),
    businessId,
    actor,
    action,
    JSON.stringify(data),
    nowIso(),
  );
}
