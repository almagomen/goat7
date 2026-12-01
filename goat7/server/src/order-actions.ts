import { config } from "./config.ts";
import { all, json as parseJson, newId, nowIso, one, run } from "./db.ts";
import { autoMessages } from "./auto-messages.ts";

export type OrderActionKind = "mark_paid" | "release_asset" | "cancel";

export interface ActionOutcome {
  ok: boolean;
  queued: boolean;
  status: string;
  code?: string;
  error?: string;
  order?: Record<string, unknown>;
}

export interface ActionCheck {
  ok: boolean;
  reason?: string;
  code?: string;
}

interface OrderRow {
  id: string;
  account_id: string;
  business_id: string;
  order_number: string;
  trade_type: string | null;
  status: string | null;
  payment_status: string | null;
  paid_at: string | null;
  released_at: string | null;
  binance_marked_at: string | null;
}

interface AccountRow {
  id: string;
  key_permissions: string;
}

export class OrderActionError extends Error {
  code: string;
  status: number;

  constructor(message: string, code = "ORDER_ACTION", status = 400) {
    super(message);
    this.name = "OrderActionError";
    this.code = code;
    this.status = status;
  }
}

function orderOf(businessId: string, accountId: string, orderNumber: string): OrderRow {
  const row = one<OrderRow>(
    `SELECT id, account_id, business_id, order_number, trade_type, status,
            payment_status, paid_at, released_at, binance_marked_at
       FROM binance_orders
      WHERE business_id = ? AND account_id = ? AND order_number = ?`,
    businessId,
    accountId,
    orderNumber,
  );
  if (!row) throw new OrderActionError("orden inexistente", "ORDER_NOT_FOUND", 404);
  return row;
}

function canTrade(businessId: string, accountId: string): boolean {
  const row = one<AccountRow>(
    "SELECT id, key_permissions FROM binance_accounts WHERE business_id = ? AND id = ?",
    businessId,
    accountId,
  );
  if (!row) throw new OrderActionError("cuenta inexistente", "ACCOUNT_NOT_FOUND", 404);
  const permissions = parseJson<{ canTrade?: boolean }>(row.key_permissions, {});
  return permissions.canTrade === true;
}

function event(
  businessId: string,
  accountId: string,
  orderNumber: string,
  name: string,
  data: unknown,
): void {
  run(
    `INSERT INTO binance_order_events
      (id, account_id, business_id, order_number, event, data, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    newId("boe"),
    accountId,
    businessId,
    orderNumber,
    name,
    JSON.stringify(data ?? {}),
    nowIso(),
  );
}

async function bridgeCall(
  path: string,
  body: unknown,
): Promise<{ status: number; parsed: Record<string, unknown> | null; error?: string }> {
  try {
    const response = await fetch(config.chatBridgeUrl + path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(config.chatBridgeToken ? { authorization: `Bearer ${config.chatBridgeToken}` } : {}),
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
    return { status: response.status, parsed };
  } catch (error) {
    return {
      status: 0,
      parsed: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function bridgeError(parsed: Record<string, unknown> | null, status: number): { code: string; message: string } {
  const failure =
    parsed && typeof parsed.error === "object" && parsed.error !== null
      ? (parsed.error as Record<string, unknown>)
      : parsed;
  const code = failure && typeof failure.code === "string" ? failure.code : `HTTP_${status}`;
  const message =
    failure && typeof failure.message === "string" ? failure.message : `el puente respondió ${status}`;
  return { code, message };
}

export class OrderActions {
  canMarkPaid(businessId: string, accountId: string, orderNumber: string): ActionCheck {
    const order = orderOf(businessId, accountId, orderNumber);
    if (String(order.trade_type ?? "").toUpperCase() !== "BUY") {
      return { ok: false, code: "ORDER_NOT_PAYABLE", reason: "la orden no es de compra" };
    }
    if (!["TRADING", "PENDING"].includes(String(order.status ?? "").toUpperCase())) {
      return { ok: false, code: "ORDER_NOT_PAYABLE", reason: `estado ${order.status ?? "—"}` };
    }
    if (order.binance_marked_at) {
      return { ok: false, code: "ORDER_NOT_PAYABLE", reason: "ya está marcada como pagada en Binance" };
    }
    if (!canTrade(businessId, accountId)) {
      return { ok: false, code: "KEY_TRADE_PERMISSION_REQUIRED", reason: "la clave no tiene permiso de trading" };
    }
    return { ok: true };
  }

  canRelease(businessId: string, accountId: string, orderNumber: string): ActionCheck {
    const order = orderOf(businessId, accountId, orderNumber);
    if (String(order.trade_type ?? "").toUpperCase() !== "SELL") {
      return { ok: false, code: "ORDER_NOT_RELEASABLE", reason: "la orden no es de venta" };
    }
    if (!["TRADING", "PENDING"].includes(String(order.status ?? "").toUpperCase())) {
      return { ok: false, code: "ORDER_NOT_RELEASABLE", reason: `estado ${order.status ?? "—"}` };
    }
    if (order.released_at) {
      return { ok: false, code: "ORDER_NOT_RELEASABLE", reason: "ya fue liberada" };
    }
    if (!canTrade(businessId, accountId)) {
      return { ok: false, code: "KEY_TRADE_PERMISSION_REQUIRED", reason: "la clave no tiene permiso de trading" };
    }
    return { ok: true };
  }

  canCancel(businessId: string, accountId: string, orderNumber: string): ActionCheck {
    const order = orderOf(businessId, accountId, orderNumber);
    if (!["TRADING", "PENDING"].includes(String(order.status ?? "").toUpperCase())) {
      return { ok: false, code: "ORDER_NOT_CANCELLABLE", reason: `estado ${order.status ?? "—"}` };
    }
    if (order.released_at) {
      return { ok: false, code: "ORDER_NOT_CANCELLABLE", reason: "la orden ya fue liberada" };
    }
    return { ok: true };
  }

  async request(
    businessId: string,
    accountId: string,
    orderNumber: string,
    action: OrderActionKind,
    payload: Record<string, unknown>,
    actor: string,
  ): Promise<ActionOutcome> {
    const check =
      action === "mark_paid"
        ? this.canMarkPaid(businessId, accountId, orderNumber)
        : action === "release_asset"
          ? this.canRelease(businessId, accountId, orderNumber)
          : this.canCancel(businessId, accountId, orderNumber);
    if (!check.ok) {
      throw new OrderActionError(check.reason ?? "no permitido", check.code ?? "ORDER_NOT_ACTIONABLE", 409);
    }

    if (!config.chatBridgeUrl) {
      this.queue(businessId, accountId, orderNumber, action, payload);
      event(businessId, accountId, orderNumber, `${action}_queued`, { actor });
      return {
        ok: false,
        queued: true,
        status: "queued",
        code: "NO_BRIDGE",
        error: "sin puente de exchange: la acción quedó en cola para el agente",
      };
    }

    const path =
      action === "mark_paid"
        ? `/binance-accounts/${encodeURIComponent(accountId)}/orders/${encodeURIComponent(orderNumber)}/mark-as-paid`
        : action === "release_asset"
          ? `/binance-accounts/${encodeURIComponent(accountId)}/orders/${encodeURIComponent(orderNumber)}/release-asset`
          : `/binance-accounts/${encodeURIComponent(accountId)}/orders/${encodeURIComponent(orderNumber)}/cancel`;

    const result = await bridgeCall(path, action === "cancel" ? payload : {});
    if (result.status === 200) {
      this.apply(businessId, accountId, orderNumber, action, payload, actor);
      return { ok: true, queued: false, status: "done" };
    }
    if (result.status === 202) {
      this.queue(businessId, accountId, orderNumber, action, payload);
      event(businessId, accountId, orderNumber, `${action}_accepted`, { actor });
      return { ok: true, queued: true, status: "unconfirmed" };
    }
    if (result.status === 0) {
      this.queue(businessId, accountId, orderNumber, action, payload);
      return {
        ok: false,
        queued: true,
        status: "queued",
        code: "BRIDGE_UNREACHABLE",
        error: result.error ?? "puente inalcanzable",
      };
    }
    const failure = bridgeError(result.parsed, result.status);
    event(businessId, accountId, orderNumber, `${action}_failed`, failure);
    return { ok: false, queued: false, status: "failed", code: failure.code, error: failure.message };
  }

  apply(
    businessId: string,
    accountId: string,
    orderNumber: string,
    action: OrderActionKind,
    payload: Record<string, unknown>,
    actor: string,
  ): void {
    const now = nowIso();
    if (action === "mark_paid") {
      run(
        `UPDATE binance_orders
            SET payment_status = 'paid', payment_error = NULL, paid_at = COALESCE(paid_at, ?),
                binance_marked_at = COALESCE(binance_marked_at, ?), updated_at = ?
          WHERE business_id = ? AND account_id = ? AND order_number = ?`,
        now,
        now,
        now,
        businessId,
        accountId,
        orderNumber,
      );
    } else if (action === "release_asset") {
      run(
        `UPDATE binance_orders SET released_at = COALESCE(released_at, ?), updated_at = ?
          WHERE business_id = ? AND account_id = ? AND order_number = ?`,
        now,
        now,
        businessId,
        accountId,
        orderNumber,
      );
    } else {
      run(
        `UPDATE binance_orders SET status = 'CANCELLED', updated_at = ?
          WHERE business_id = ? AND account_id = ? AND order_number = ?`,
        now,
        businessId,
        accountId,
        orderNumber,
      );
    }
    event(businessId, accountId, orderNumber, action, { actor, payload });
    if (action === "mark_paid" || action === "cancel") {
      const row = one<{
        order_number: string;
        counterpart: string | null;
        amount: string | null;
        asset: string | null;
        total_price: string | null;
        fiat: string | null;
        price: string | null;
      }>(
        `SELECT order_number, counterpart, amount, asset, total_price, fiat, price
           FROM binance_orders
          WHERE business_id = ? AND account_id = ? AND order_number = ?`,
        businessId,
        accountId,
        orderNumber,
      );
      if (row) {
        autoMessages.dispatch(
          businessId,
          accountId,
          orderNumber,
          action === "mark_paid" ? "ORDER_PAID_BUY" : "ORDER_CANCELLED",
          {
            orderNumber: row.order_number,
            counterpart: row.counterpart,
            amount: row.amount,
            asset: row.asset,
            totalPrice: row.total_price,
            fiat: row.fiat,
            price: row.price,
          },
        );
      }
    }
  }

  queue(
    businessId: string,
    accountId: string,
    orderNumber: string,
    action: OrderActionKind,
    payload: Record<string, unknown>,
  ): void {
    const now = nowIso();
    run(
      `INSERT INTO order_actions
        (id, business_id, account_id, order_number, action, payload, status, attempts,
         next_at, last_error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'queued', 0, ?, NULL, ?, ?)
       ON CONFLICT (account_id, order_number, action) DO UPDATE SET
         payload = excluded.payload,
         status = CASE WHEN order_actions.status = 'done' THEN order_actions.status ELSE 'queued' END,
         next_at = excluded.next_at,
         updated_at = excluded.updated_at`,
      newId("oac"),
      businessId,
      accountId,
      orderNumber,
      action,
      JSON.stringify(payload ?? {}),
      now,
      now,
      now,
    );
  }

  pending(businessId: string, limit = 100): Array<Record<string, unknown>> {
    const rows = all<{
      id: string;
      account_id: string;
      order_number: string;
      action: string;
      payload: string;
      status: string;
      attempts: number;
      last_error: string | null;
      created_at: string;
    }>(
      `SELECT id, account_id, order_number, action, payload, status, attempts, last_error, created_at
         FROM order_actions
        WHERE business_id = ? AND status IN ('queued', 'failed')
        ORDER BY created_at DESC
        LIMIT ?`,
      businessId,
      Math.max(1, Math.min(500, limit)),
    );
    return rows.map((row) => ({
      id: row.id,
      accountId: row.account_id,
      orderNumber: row.order_number,
      action: row.action,
      payload: parseJson<Record<string, unknown>>(row.payload, {}),
      status: row.status,
      attempts: row.attempts,
      lastError: row.last_error,
      createdAt: row.created_at,
    }));
  }

  pendingForAgent(businessId: string, limit = 20): Array<Record<string, unknown>> {
    const rows = all<{
      id: string;
      account_id: string;
      order_number: string;
      action: string;
      payload: string;
      attempts: number;
      created_at: string;
    }>(
      `SELECT id, account_id, order_number, action, payload, attempts, created_at
         FROM order_actions
        WHERE business_id = ? AND status = 'queued' AND next_at <= ?
        ORDER BY created_at ASC
        LIMIT ?`,
      businessId,
      nowIso(),
      Math.max(1, Math.min(100, limit)),
    );
    return rows.map((row) => ({
      id: row.id,
      accountId: row.account_id,
      orderNumber: row.order_number,
      action: row.action,
      payload: parseJson<Record<string, unknown>>(row.payload, {}),
      attempts: row.attempts,
      createdAt: row.created_at,
    }));
  }

  applyAgentResult(
    businessId: string,
    id: string,
    input: { ok: boolean; error?: string | null; permanent?: boolean },
    actor: string,
  ): void {
    const row = one<{ id: string; status: string; attempts: number; next_at: string }>(
      "SELECT id, status, attempts, next_at FROM order_actions WHERE id = ? AND business_id = ?",
      id,
      businessId,
    );
    if (!row) throw new OrderActionError("acción inexistente", "NOT_FOUND", 404);
    if (input.ok) {
      this.complete(businessId, id, actor);
      return;
    }
    const attempts = row.attempts + 1;
    const exhausted = input.permanent === true || attempts >= 6;
    const delay = Math.min(300_000, 5_000 * 2 ** Math.max(0, attempts - 1));
    run(
      `UPDATE order_actions
          SET status = ?, attempts = ?, next_at = ?, last_error = ?, updated_at = ?
        WHERE id = ?`,
      exhausted ? "failed" : "queued",
      attempts,
      exhausted ? row.next_at : new Date(Date.now() + delay).toISOString(),
      String(input.error ?? "FAILED").slice(0, 500),
      nowIso(),
      id,
    );
  }

  retry(businessId: string, id: string): void {
    const result = run(
      `UPDATE order_actions
          SET status = 'queued', attempts = 0, next_at = ?, last_error = NULL, updated_at = ?
        WHERE id = ? AND business_id = ? AND status IN ('failed', 'queued')`,
      nowIso(),
      nowIso(),
      id,
      businessId,
    );
    if (result.changes === 0) throw new OrderActionError("acción inexistente o ya aplicada", "NOT_FOUND", 404);
  }

  complete(businessId: string, id: string, actor: string): void {
    const row = one<{ account_id: string; order_number: string; action: string; payload: string }>(
      "SELECT account_id, order_number, action, payload FROM order_actions WHERE id = ? AND business_id = ?",
      id,
      businessId,
    );
    if (!row) throw new OrderActionError("acción inexistente", "NOT_FOUND", 404);
    this.apply(
      businessId,
      row.account_id,
      row.order_number,
      row.action as OrderActionKind,
      parseJson<Record<string, unknown>>(row.payload, {}),
      actor,
    );
    run(
      "UPDATE order_actions SET status = 'done', last_error = NULL, updated_at = ? WHERE id = ?",
      nowIso(),
      id,
    );
  }
}

export const orderActions = new OrderActions();
