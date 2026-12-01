import { config } from "./config.ts";
import { all, newId, nowIso, one, run } from "./db.ts";

export type DeliveryChannel = "email" | "whatsapp";

export interface DeliveryResult {
  ok: boolean;
  error?: string;
  permanent?: boolean;
}

interface OutboxRow {
  id: string;
  notification_id: string;
  user_id: string;
  channel: string;
  destination: string;
  subject: string;
  body: string;
  status: string;
  attempts: number;
  next_at: string;
  last_error: string | null;
  sent_at: string | null;
  created_at: string;
}

export interface OutboxView {
  id: string;
  notificationId: string;
  userId: string;
  channel: string;
  destination: string;
  subject: string;
  status: string;
  attempts: number;
  nextAt: string;
  lastError: string | null;
  sentAt: string | null;
  createdAt: string;
}

function outboxView(row: OutboxRow): OutboxView {
  return {
    id: row.id,
    notificationId: row.notification_id,
    userId: row.user_id,
    channel: row.channel,
    destination: row.destination,
    subject: row.subject,
    status: row.status,
    attempts: row.attempts,
    nextAt: row.next_at,
    lastError: row.last_error,
    sentAt: row.sent_at,
    createdAt: row.created_at,
  };
}

export function channelConfigured(channel: DeliveryChannel): boolean {
  if (channel === "email") {
    if (config.emailProvider === "resend") {
      return Boolean(config.emailApiKey && config.emailFrom);
    }
    if (config.emailProvider === "webhook") {
      return Boolean(config.emailApiUrl);
    }
    return false;
  }
  return Boolean(config.whatsappApiUrl);
}

export function enqueueDelivery(
  notificationId: string,
  userId: string,
  channel: DeliveryChannel,
  destination: string | null,
  subject: string,
  body: string,
): string | null {
  if (!destination || !channelConfigured(channel)) return null;
  const id = newId("out");
  const now = nowIso();
  const result = run(
    `INSERT OR IGNORE INTO notification_outbox
       (id, notification_id, user_id, channel, destination, subject, body, status, next_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
    id,
    notificationId,
    userId,
    channel,
    destination,
    subject.slice(0, 200),
    body.slice(0, 4_000),
    now,
    now,
  );
  return result.changes > 0 ? id : null;
}

async function post(
  url: string,
  token: string,
  payload: Record<string, unknown>,
): Promise<DeliveryResult> {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
    if (response.ok) return { ok: true };
    const text = await response.text().catch(() => "");
    const permanent =
      response.status >= 400 &&
      response.status < 500 &&
      response.status !== 408 &&
      response.status !== 429;
    return {
      ok: false,
      error: `HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ""}`,
      permanent,
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function sendEmailMessage(
  destination: string,
  subject: string,
  body: string,
): Promise<DeliveryResult> {
  if (config.emailProvider === "resend") {
    return post(config.emailApiUrl, config.emailApiKey, {
      from: config.emailFrom,
      to: [destination],
      subject,
      text: body,
    });
  }
  return post(config.emailApiUrl, config.emailApiToken, {
    channel: "email",
    from: config.emailFrom || undefined,
    to: destination,
    subject,
    text: body,
  });
}

async function sendEmail(row: OutboxRow): Promise<DeliveryResult> {
  return sendEmailMessage(row.destination, row.subject, row.body);
}

export async function sendEmailNow(
  destination: string,
  subject: string,
  body: string,
): Promise<DeliveryResult> {
  if (!channelConfigured("email")) {
    return { ok: false, error: "PROVIDER_NOT_CONFIGURED", permanent: true };
  }
  return sendEmailMessage(destination, subject, body);
}

async function sendWhatsapp(row: OutboxRow): Promise<DeliveryResult> {
  return post(config.whatsappApiUrl, config.whatsappToken, {
    channel: "whatsapp",
    to: row.destination,
    text: `${row.subject}\n\n${row.body}`.trim(),
  });
}

function send(row: OutboxRow): Promise<DeliveryResult> {
  if (row.channel === "email") return sendEmail(row);
  if (row.channel === "whatsapp") return sendWhatsapp(row);
  return Promise.resolve({ ok: false, error: `canal desconocido: ${row.channel}`, permanent: true });
}

export async function dispatchDeliveries(limit = 20): Promise<{
  sent: number;
  failed: number;
  retried: number;
  skipped: number;
}> {
  const rows = all<OutboxRow>(
    `SELECT * FROM notification_outbox
      WHERE status = 'queued' AND next_at <= ?
      ORDER BY created_at
      LIMIT ?`,
    nowIso(),
    Math.max(1, Math.min(100, limit)),
  );
  let sent = 0;
  let failed = 0;
  let retried = 0;
  let skipped = 0;
  for (const row of rows) {
    const channel = row.channel as DeliveryChannel;
    if (!channelConfigured(channel)) {
      run(
        `UPDATE notification_outbox
            SET status = 'failed', last_error = 'PROVIDER_NOT_CONFIGURED', attempts = attempts + 1
          WHERE id = ?`,
        row.id,
      );
      skipped += 1;
      continue;
    }
    const outcome = await send(row);
    if (outcome.ok) {
      run(
        `UPDATE notification_outbox
            SET status = 'sent', sent_at = ?, last_error = NULL
          WHERE id = ?`,
        nowIso(),
        row.id,
      );
      sent += 1;
      continue;
    }
    const attempts = row.attempts + 1;
    const giveUp = outcome.permanent || attempts >= config.notifyMaxAttempts;
    if (giveUp) {
      run(
        `UPDATE notification_outbox
            SET status = 'failed', attempts = ?, last_error = ?
          WHERE id = ?`,
        attempts,
        outcome.error ?? "error de envío",
        row.id,
      );
      failed += 1;
      continue;
    }
    const delay = Math.max(100, config.notifyRetryMs) * attempts;
    run(
      `UPDATE notification_outbox
          SET attempts = ?, last_error = ?, next_at = ?
        WHERE id = ?`,
      attempts,
      outcome.error ?? "error de envío",
      new Date(Date.now() + delay).toISOString(),
      row.id,
    );
    retried += 1;
  }
  return { sent, failed, retried, skipped };
}

export function startNotificationDelivery(): NodeJS.Timeout {
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void dispatchDeliveries()
      .catch((error) => {
        if (process.env.NOTIFY_DEBUG === "1") console.error("[notify] delivery error", error);
      })
      .finally(() => {
        busy = false;
      });
  }, Math.max(100, config.notifyDeliveryMs));
  timer.unref();
  return timer;
}

export function outboxForAdmin(filter: {
  status?: string | null;
  channel?: string | null;
  userId?: string | null;
  limit?: number;
}): OutboxView[] {
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter.status) {
    clauses.push("status = ?");
    params.push(filter.status);
  }
  if (filter.channel) {
    clauses.push("channel = ?");
    params.push(filter.channel);
  }
  if (filter.userId) {
    clauses.push("user_id = ?");
    params.push(filter.userId);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const limit = Math.min(500, Math.max(1, Math.floor(filter.limit ?? 100)));
  return all<OutboxRow>(
    `SELECT * FROM notification_outbox ${where} ORDER BY created_at DESC LIMIT ?`,
    ...params,
    limit,
  ).map(outboxView);
}

export function outboxSummary(): Array<{ channel: string; status: string; total: number }> {
  return all<{ channel: string; status: string; total: number }>(
    `SELECT channel, status, COUNT(*) AS total
       FROM notification_outbox
      GROUP BY channel, status
      ORDER BY channel, status`,
  );
}

export function pendingDeliveries(): number {
  return (
    one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM notification_outbox WHERE status = 'queued'",
    )?.n ?? 0
  );
}
