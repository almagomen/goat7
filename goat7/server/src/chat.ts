import { config } from "./config.ts";
import { all, json as parseJson, newId, nowIso, one, run, tx } from "./db.ts";

export type MessageType = "TEXT" | "IMAGE" | "FILE" | "SYSTEM";
export type MessageStatus = "pending" | "sent" | "unconfirmed" | "failed" | "received";
export type Sender = "self" | "counterpart" | "system";

export interface ChatMessageView {
  id: string;
  accountId: string;
  orderNumber: string;
  sender: Sender;
  content: string;
  messageType: MessageType;
  status: MessageStatus;
  error: string | null;
  externalId: string | null;
  createdAt: string;
  isSelf: boolean;
}

export interface ChatThreadView {
  id: string;
  accountId: string;
  orderNumber: string;
  counterpart: string | null;
  lastMessageAt: string | null;
  lastMessage: string | null;
  unread: number;
  orderStatus: string | null;
  paymentStatus: string | null;
}

export interface SendTextInput {
  accountId: string;
  orderNumber: string;
  content: string;
  agentUuid?: string | null;
}

export interface SendImageInput {
  accountId: string;
  orderNumber: string;
  content: string;
  imageBase64: string;
}

export interface SendResult {
  status: "sent" | "unconfirmed" | "failed";
  externalId?: string | null;
  code?: string;
  error?: string;
}

export interface ChatTransport {
  readonly name: string;
  sendText(input: SendTextInput): Promise<SendResult>;
  sendImage(input: SendImageInput): Promise<SendResult>;
}

export class ChatError extends Error {
  code: string;
  status: number;

  constructor(message: string, code = "CHAT_ERROR", status = 400) {
    super(message);
    this.name = "ChatError";
    this.code = code;
    this.status = status;
  }
}

interface ThreadRow {
  id: string;
  business_id: string;
  account_id: string;
  order_number: string;
  counterpart: string | null;
  last_message_at: string | null;
  last_message_preview: string | null;
  unread: number;
  created_at: string;
  updated_at: string;
  order_status: string | null;
  payment_status: string | null;
}

interface MessageRow {
  id: string;
  business_id: string;
  account_id: string;
  order_number: string;
  external_id: string | null;
  sender: string;
  content: string;
  message_type: string;
  status: string;
  error: string | null;
  created_at: string;
}

interface OutboxRow {
  id: string;
  business_id: string;
  account_id: string;
  order_number: string;
  message_id: string;
  kind: string;
  payload: string;
  idempotency_key: string;
  status: string;
  attempts: number;
  next_at: string;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

function pickString(source: Record<string, unknown> | null, keys: string[]): string | null {
  if (!source) return null;
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value) return value;
    if (typeof value === "number") return String(value);
  }
  return null;
}

const localTransport: ChatTransport = {
  name: "local",
  async sendText(): Promise<SendResult> {
    return { status: "sent", externalId: newId("ext") };
  },
  async sendImage(): Promise<SendResult> {
    return { status: "sent", externalId: newId("ext") };
  },
};

const agentTransport: ChatTransport = {
  name: "agent",
  async sendText(): Promise<SendResult> {
    return { status: "failed", code: "AGENT_MODE", error: "el agente procesa la cola" };
  },
  async sendImage(): Promise<SendResult> {
    return { status: "failed", code: "AGENT_MODE", error: "el agente procesa la cola" };
  },
};

function httpTransport(base: string, token: string): ChatTransport {
  const call = async (path: string, body: unknown): Promise<SendResult> => {
    try {
      const response = await fetch(base + path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
      const text = await response.text();
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = text ? (JSON.parse(text) as Record<string, unknown>) : null;
      } catch {
        parsed = null;
      }
      const data =
        parsed && typeof parsed.data === "object" && parsed.data !== null
          ? (parsed.data as Record<string, unknown>)
          : null;
      if (response.ok) {
        return { status: "sent", externalId: pickString(data, ["id", "message_id", "messageId", "uuid"]) };
      }
      if (response.status === 202) {
        return {
          status: "unconfirmed",
          externalId: pickString(data, ["id", "message_id", "messageId", "uuid"]),
        };
      }
      const failure =
        parsed && typeof parsed.error === "object" && parsed.error !== null
          ? (parsed.error as Record<string, unknown>)
          : parsed;
      return {
        status: "failed",
        code: pickString(failure, ["code"]) ?? `HTTP_${response.status}`,
        error: pickString(failure, ["message"]) ?? `HTTP ${response.status}`,
      };
    } catch (error) {
      return {
        status: "failed",
        code: "TRANSPORT",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };

  return {
    name: "http",
    sendText: (input) =>
      call("/binance/chat/send-text", {
        order_number: input.orderNumber,
        content: input.content,
        account_id: input.accountId,
        message_type: "TEXT",
        ...(input.agentUuid ? { agent_uuid: input.agentUuid } : {}),
      }),
    sendImage: (input) =>
      call("/binance/chat/send-image", {
        order_number: input.orderNumber,
        content: input.content,
        account_id: input.accountId,
        image_data: input.imageBase64,
      }),
  };
}

function transportFor(): ChatTransport {
  const mode = config.chatTransport || (config.chatBridgeUrl ? "http" : "local");
  if (mode === "http") {
    if (!config.chatBridgeUrl) {
      throw new ChatError("CHAT_TRANSPORT=http sin CHAT_BRIDGE_URL", "CONFIG", 500);
    }
    return httpTransport(config.chatBridgeUrl, config.chatBridgeToken);
  }
  if (mode === "agent") return agentTransport;
  if (mode !== "local") {
    throw new ChatError(`CHAT_TRANSPORT desconocido: ${mode}`, "CONFIG", 500);
  }
  return localTransport;
}

function previewOf(content: string, type: MessageType): string {
  const prefix = type === "IMAGE" ? "[imagen] " : type === "FILE" ? "[archivo] " : "";
  const text = `${prefix}${content}`.replace(/\s+/g, " ").trim();
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

function viewOf(row: MessageRow): ChatMessageView {
  return {
    id: row.id,
    accountId: row.account_id,
    orderNumber: row.order_number,
    sender: (row.sender as Sender) ?? "self",
    content: row.content,
    messageType: (row.message_type as MessageType) ?? "TEXT",
    status: (row.status as MessageStatus) ?? "sent",
    error: row.error,
    externalId: row.external_id,
    createdAt: row.created_at,
    isSelf: row.sender !== "counterpart",
  };
}

function backoffIso(attempts: number): string {
  const delay = Math.min(300_000, 5_000 * 2 ** Math.max(0, attempts - 1));
  return new Date(Date.now() + delay).toISOString();
}

export interface AgentChatTask {
  outboxId: string;
  messageId: string;
  accountId: string;
  orderNumber: string;
  kind: string;
  content: string;
  imageBase64: string | null;
  attempts: number;
  createdAt: string;
}

export interface AgentResultInput {
  status: "sent" | "unconfirmed" | "failed";
  externalId?: string | null;
  error?: string | null;
  permanent?: boolean;
}

export class ChatService {
  readonly mode: string =
    config.chatTransport || (config.chatBridgeUrl ? "http" : "local");
  readonly transport: ChatTransport = transportFor();

  ensureThread(
    businessId: string,
    accountId: string,
    orderNumber: string,
    counterpart?: string | null,
  ): string {
    const existing = one<{ id: string }>(
      "SELECT id FROM chat_threads WHERE account_id = ? AND order_number = ?",
      accountId,
      orderNumber,
    );
    if (existing) {
      if (counterpart) {
        run(
          "UPDATE chat_threads SET counterpart = COALESCE(?, counterpart), updated_at = ? WHERE id = ?",
          counterpart,
          nowIso(),
          existing.id,
        );
      }
      return existing.id;
    }
    const id = newId("thr");
    const now = nowIso();
    run(
      `INSERT INTO chat_threads
        (id, business_id, account_id, order_number, counterpart, last_message_at,
         last_message_preview, unread, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, NULL, 0, ?, ?)`,
      id,
      businessId,
      accountId,
      orderNumber,
      counterpart ?? null,
      now,
      now,
    );
    return id;
  }

  threads(businessId: string, accountId?: string | null): ChatThreadView[] {
    const rows = all<ThreadRow>(
      `SELECT t.*, o.status AS order_status, o.payment_status AS payment_status
         FROM chat_threads t
         LEFT JOIN binance_orders o
           ON o.account_id = t.account_id AND o.order_number = t.order_number
        WHERE t.business_id = ?${accountId ? " AND t.account_id = ?" : ""}
        ORDER BY COALESCE(t.last_message_at, t.created_at) DESC
        LIMIT 200`,
      ...(accountId ? [businessId, accountId] : [businessId]),
    );
    return rows.map((row) => ({
      id: row.id,
      accountId: row.account_id,
      orderNumber: row.order_number,
      counterpart: row.counterpart,
      lastMessageAt: row.last_message_at,
      lastMessage: row.last_message_preview,
      unread: row.unread,
      orderStatus: row.order_status,
      paymentStatus: row.payment_status,
    }));
  }

  messages(businessId: string, accountId: string, orderNumber: string, limit = 100): ChatMessageView[] {
    const rows = all<MessageRow>(
      `SELECT * FROM (
         SELECT * FROM chat_messages
          WHERE business_id = ? AND account_id = ? AND order_number = ?
          ORDER BY created_at DESC
          LIMIT ?
       ) ORDER BY created_at ASC`,
      businessId,
      accountId,
      orderNumber,
      Math.max(1, Math.min(500, limit)),
    );
    return rows.map(viewOf);
  }

  enqueue(input: {
    businessId: string;
    accountId: string;
    orderNumber: string;
    content: string;
    messageType?: MessageType;
    imageBase64?: string | null;
    idempotencyKey?: string | null;
    sender?: Sender;
  }): ChatMessageView {
    const content = input.content.trim();
    const messageType = input.messageType ?? "TEXT";
    if (!content && messageType !== "IMAGE") {
      throw new ChatError("mensaje vacío", "EMPTY_MESSAGE", 422);
    }
    if (messageType === "IMAGE" && !input.imageBase64) {
      throw new ChatError("falta image_data", "MISSING_IMAGE", 422);
    }
    const key = input.idempotencyKey ?? `msg:${newId("idem")}`;
    const existing = one<{ message_id: string }>(
      "SELECT message_id FROM chat_outbox WHERE idempotency_key = ?",
      key,
    );
    if (existing) {
      const row = one<MessageRow>("SELECT * FROM chat_messages WHERE id = ?", existing.message_id);
      if (row) return viewOf(row);
    }

    const messageId = newId("msg");
    const outboxId = newId("out");
    const now = nowIso();
    const sender = input.sender ?? "self";
    const status: MessageStatus = sender === "self" ? "pending" : "sent";

    tx(() => {
      this.ensureThread(input.businessId, input.accountId, input.orderNumber);
      run(
        `INSERT INTO chat_messages
          (id, business_id, account_id, order_number, external_id, sender, content,
           message_type, status, error, created_at)
         VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, ?)`,
        messageId,
        input.businessId,
        input.accountId,
        input.orderNumber,
        sender,
        content,
        messageType,
        status,
        now,
      );
      if (sender === "self") {
        run(
          `INSERT INTO chat_outbox
            (id, business_id, account_id, order_number, message_id, kind, payload,
             idempotency_key, status, attempts, next_at, last_error, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, NULL, ?, ?)`,
          outboxId,
          input.businessId,
          input.accountId,
          input.orderNumber,
          messageId,
          messageType === "IMAGE" ? "image" : "text",
          JSON.stringify({ content, imageBase64: input.imageBase64 ?? null }),
          key,
          now,
          now,
          now,
        );
      }
      run(
        `UPDATE chat_threads
            SET last_message_at = ?, last_message_preview = ?, updated_at = ?
          WHERE account_id = ? AND order_number = ?`,
        now,
        previewOf(content, messageType),
        now,
        input.accountId,
        input.orderNumber,
      );
    });

    const row = one<MessageRow>("SELECT * FROM chat_messages WHERE id = ?", messageId);
    if (!row) throw new ChatError("no se pudo guardar el mensaje", "DB", 500);
    return viewOf(row);
  }

  receive(input: {
    businessId: string;
    accountId: string;
    orderNumber: string;
    content: string;
    externalId?: string | null;
    messageType?: MessageType;
    sender?: Sender;
    createdAt?: string;
  }): ChatMessageView | null {
    if (input.externalId) {
      const seen = one<{ id: string }>(
        `SELECT id FROM chat_messages
          WHERE account_id = ? AND order_number = ? AND external_id = ?`,
        input.accountId,
        input.orderNumber,
        input.externalId,
      );
      if (seen) return null;
    }
    const id = newId("msg");
    const now = input.createdAt ?? nowIso();
    const messageType = input.messageType ?? "TEXT";
    tx(() => {
      this.ensureThread(input.businessId, input.accountId, input.orderNumber);
      run(
        `INSERT INTO chat_messages
          (id, business_id, account_id, order_number, external_id, sender, content,
           message_type, status, error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'received', NULL, ?)`,
        id,
        input.businessId,
        input.accountId,
        input.orderNumber,
        input.externalId ?? null,
        input.sender ?? "counterpart",
        input.content,
        messageType,
        now,
      );
      run(
        `UPDATE chat_threads
            SET last_message_at = ?, last_message_preview = ?, unread = unread + 1, updated_at = ?
          WHERE account_id = ? AND order_number = ?`,
        now,
        previewOf(input.content, messageType),
        now,
        input.accountId,
        input.orderNumber,
      );
    });
    const row = one<MessageRow>("SELECT * FROM chat_messages WHERE id = ?", id);
    return row ? viewOf(row) : null;
  }

  markRead(businessId: string, accountId: string, orderNumber: string): void {
    run(
      `UPDATE chat_threads SET unread = 0, updated_at = ?
        WHERE business_id = ? AND account_id = ? AND order_number = ?`,
      nowIso(),
      businessId,
      accountId,
      orderNumber,
    );
  }

  async flush(businessId?: string): Promise<number> {
    if (this.mode === "agent") return 0;
    const now = nowIso();
    const due = all<OutboxRow>(
      `SELECT * FROM chat_outbox
        WHERE status IN ('queued', 'sending') AND next_at <= ?${businessId ? " AND business_id = ?" : ""}
        ORDER BY created_at ASC
        LIMIT 20`,
      ...(businessId ? [now, businessId] : [now]),
    );
    let sent = 0;
    for (const row of due) {
      const claimed = run(
        "UPDATE chat_outbox SET status = 'sending', updated_at = ? WHERE id = ? AND status <> 'sent'",
        nowIso(),
        row.id,
      );
      if (claimed.changes === 0) continue;
      const payload = parseJson<{ content: string; imageBase64: string | null }>(row.payload, {
        content: "",
        imageBase64: null,
      });
      let result: SendResult;
      try {
        result =
          row.kind === "image"
            ? await this.transport.sendImage({
                accountId: row.account_id,
                orderNumber: row.order_number,
                content: payload.content,
                imageBase64: payload.imageBase64 ?? "",
              })
            : await this.transport.sendText({
                accountId: row.account_id,
                orderNumber: row.order_number,
                content: payload.content,
              });
      } catch (error) {
        result = {
          status: "failed",
          code: "TRANSPORT",
          error: error instanceof Error ? error.message : String(error),
        };
      }

      const attempts = row.attempts + 1;
      if (result.status === "sent") {
        run(
          `UPDATE chat_outbox
              SET status = 'sent', attempts = ?, last_error = NULL, updated_at = ?
            WHERE id = ?`,
          attempts,
          nowIso(),
          row.id,
        );
        run(
          `UPDATE chat_messages SET status = 'sent', external_id = ?, error = NULL
            WHERE id = ?`,
          result.externalId ?? null,
          row.message_id,
        );
        sent += 1;
        continue;
      }

      if (result.status === "unconfirmed") {
        run(
          `UPDATE chat_outbox
              SET status = 'unconfirmed', attempts = ?, last_error = NULL, updated_at = ?
            WHERE id = ?`,
          attempts,
          nowIso(),
          row.id,
        );
        run(
          `UPDATE chat_messages SET status = 'unconfirmed', external_id = ?, error = NULL
            WHERE id = ?`,
          result.externalId ?? null,
          row.message_id,
        );
        continue;
      }

      const exhausted = attempts >= config.chatMaxAttempts;
      const errorText = `${result.code ?? "FAILED"}: ${result.error ?? ""}`.trim();
      run(
        `UPDATE chat_outbox
            SET status = ?, attempts = ?, next_at = ?, last_error = ?, updated_at = ?
          WHERE id = ?`,
        exhausted ? "failed" : "queued",
        attempts,
        exhausted ? row.next_at : backoffIso(attempts),
        errorText,
        nowIso(),
        row.id,
      );
      run(
        `UPDATE chat_messages SET status = ?, error = ? WHERE id = ?`,
        exhausted ? "failed" : "pending",
        errorText,
        row.message_id,
      );
    }
    return sent;
  }

  pendingCount(businessId: string): number {
    const row = one<{ total: number }>(
      `SELECT COUNT(*) AS total FROM chat_outbox
        WHERE business_id = ? AND status IN ('queued', 'sending')`,
      businessId,
    );
    return row?.total ?? 0;
  }

  viewers(businessId: string, accountId: string): Array<Record<string, unknown>> {
    const rows = all<{ order_number: string; unread: number; last_message_at: string | null }>(
      `SELECT order_number, unread, last_message_at FROM chat_threads
        WHERE business_id = ? AND account_id = ?
        ORDER BY COALESCE(last_message_at, created_at) DESC
        LIMIT 100`,
      businessId,
      accountId,
    );
    return rows.map((row) => ({
      orderNumber: row.order_number,
      unread: row.unread,
      lastMessageAt: row.last_message_at,
    }));
  }

  unreadTotal(businessId: string): number {
    const row = one<{ total: number }>(
      "SELECT COALESCE(SUM(unread), 0) AS total FROM chat_threads WHERE business_id = ?",
      businessId,
    );
    return row?.total ?? 0;
  }

  pendingForAgent(businessId: string, limit = 5): AgentChatTask[] {
    const rows = all<OutboxRow>(
      `SELECT * FROM chat_outbox
        WHERE business_id = ? AND status IN ('queued', 'sending') AND next_at <= ?
        ORDER BY created_at ASC
        LIMIT ?`,
      businessId,
      nowIso(),
      Math.max(1, Math.min(100, limit)),
    );
    return rows.map((row) => {
      const payload = parseJson<{ content: string; imageBase64: string | null }>(row.payload, {
        content: "",
        imageBase64: null,
      });
      return {
        outboxId: row.id,
        messageId: row.message_id,
        accountId: row.account_id,
        orderNumber: row.order_number,
        kind: row.kind,
        content: payload.content,
        imageBase64: payload.imageBase64,
        attempts: row.attempts,
        createdAt: row.created_at,
      };
    });
  }

  applyAgentResult(businessId: string, outboxId: string, input: AgentResultInput): void {
    const row = one<OutboxRow>(
      "SELECT * FROM chat_outbox WHERE id = ? AND business_id = ?",
      outboxId,
      businessId,
    );
    if (!row) throw new ChatError("envío inexistente", "OUTBOX_NOT_FOUND", 404);
    const attempts = row.attempts + 1;
    const now = nowIso();
    const errorText = input.error ? String(input.error).slice(0, 500) : null;

    if (input.status === "sent") {
      run(
        `UPDATE chat_outbox
            SET status = 'sent', attempts = ?, last_error = NULL, updated_at = ?
          WHERE id = ?`,
        attempts,
        now,
        row.id,
      );
      run(
        `UPDATE chat_messages SET status = 'sent', external_id = ?, error = NULL
          WHERE id = ?`,
        input.externalId ?? null,
        row.message_id,
      );
      return;
    }

    if (input.status === "unconfirmed") {
      run(
        `UPDATE chat_outbox
            SET status = 'unconfirmed', attempts = ?, last_error = NULL, updated_at = ?
          WHERE id = ?`,
        attempts,
        now,
        row.id,
      );
      run(
        `UPDATE chat_messages SET status = 'unconfirmed', external_id = ?, error = NULL
          WHERE id = ?`,
        input.externalId ?? null,
        row.message_id,
      );
      return;
    }

    const exhausted = input.permanent === true || attempts >= config.chatMaxAttempts;
    run(
      `UPDATE chat_outbox
          SET status = ?, attempts = ?, next_at = ?, last_error = ?, updated_at = ?
        WHERE id = ?`,
      exhausted ? "failed" : "queued",
      attempts,
      exhausted ? row.next_at : backoffIso(attempts),
      errorText ?? "FAILED",
      now,
      row.id,
    );
    run(
      `UPDATE chat_messages SET status = ?, error = ? WHERE id = ?`,
      exhausted ? "failed" : "pending",
      errorText ?? "FAILED",
      row.message_id,
    );
  }

  receiptForOrder(
    businessId: string,
    accountId: string,
    orderNumber: string,
    receipt: string | null,
  ): ChatMessageView | null {
    if (!config.autoReceipt) return null;
    const content = receipt
      ? `Pago realizado. Comprobante: ${receipt}`
      : "Pago realizado. Adjunto comprobante.";
    return this.enqueue({
      businessId,
      accountId,
      orderNumber,
      content,
      idempotencyKey: `receipt:${accountId}:${orderNumber}`,
    });
  }
}

export const chatService = new ChatService();
