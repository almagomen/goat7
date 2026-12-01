import { all, newId, nowIso, one, run, tx } from "./db.ts";
import { formatMinor } from "./amount.ts";

export interface CreditsView {
  balance: string;
  balanceMinor: number;
  low: boolean;
}

interface BusinessCreditsRow {
  credit_balance: number;
  credit_low: number;
}

export function balanceOf(businessId: string): number {
  const row = one<BusinessCreditsRow>(
    "SELECT credit_balance, credit_low FROM businesses WHERE id = ?",
    businessId,
  );
  if (!row) throw new Error(`business inexistente: ${businessId}`);
  return row.credit_balance;
}

export function creditsView(businessId: string, currency = "VES"): CreditsView {
  const row = one<BusinessCreditsRow>(
    "SELECT credit_balance, credit_low FROM businesses WHERE id = ?",
    businessId,
  );
  if (!row) throw new Error(`business inexistente: ${businessId}`);
  return {
    balance: formatMinor(row.credit_balance, currency),
    balanceMinor: row.credit_balance,
    low: row.credit_balance <= row.credit_low,
  };
}

export type CreditResult = { ok: true; balance: number } | { ok: false; error: string };

export function topUp(
  businessId: string,
  deltaMinor: number,
  reason: string,
  actor: string,
  orderId: string | null = null,
): CreditResult {
  if (!Number.isInteger(deltaMinor) || deltaMinor === 0) {
    return { ok: false, error: "delta invalido" };
  }
  return tx(() => {
    const row = one<BusinessCreditsRow>(
      "SELECT credit_balance, credit_low FROM businesses WHERE id = ?",
      businessId,
    );
    if (!row) return { ok: false, error: "business inexistente" };
    const next = row.credit_balance + deltaMinor;
    if (next < 0) return { ok: false, error: "saldo insuficiente" };
    run("UPDATE businesses SET credit_balance = ? WHERE id = ?", next, businessId);
    run(
      "INSERT INTO credit_ledger (id, business_id, delta_minor, reason, order_id, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      newId("led"),
      businessId,
      deltaMinor,
      reason,
      orderId,
      actor,
      nowIso(),
    );
    return { ok: true, balance: next };
  });
}

export function charge(
  businessId: string,
  amountMinor: number,
  orderId: string,
  actor = "system",
): CreditResult {
  if (amountMinor < 0) return { ok: false, error: "monto invalido" };
  if (amountMinor === 0) return { ok: true, balance: balanceOf(businessId) };
  return topUp(businessId, -amountMinor, `cargo orden ${orderId}`, actor, orderId);
}

export function chargeOnce(
  businessId: string,
  amountMinor: number,
  orderId: string,
  reason: string,
  actor = "system",
): CreditResult {
  if (amountMinor <= 0) return { ok: true, balance: balanceOf(businessId) };
  const existing = one<{ id: string }>(
    "SELECT id FROM credit_ledger WHERE business_id = ? AND order_id = ? AND reason = ? LIMIT 1",
    businessId,
    orderId,
    reason,
  );
  if (existing) return { ok: true, balance: balanceOf(businessId) };
  return topUp(businessId, -amountMinor, reason, actor, orderId);
}

export function ledger(businessId: string, limit = 100): unknown[] {
  return all(
    "SELECT id, delta_minor, reason, order_id, actor, created_at FROM credit_ledger WHERE business_id = ? ORDER BY created_at DESC LIMIT ?",
    businessId,
    limit,
  );
}

export function verifyLedger(businessId: string): { ok: boolean; balance: number; ledgerSum: number } {
  const row = one<{ credit_balance: number }>(
    "SELECT credit_balance FROM businesses WHERE id = ?",
    businessId,
  );
  const sum = one<{ total: number | null }>(
    "SELECT SUM(delta_minor) AS total FROM credit_ledger WHERE business_id = ?",
    businessId,
  );
  const balance = row?.credit_balance ?? 0;
  const ledgerSum = Number(sum?.total ?? 0);
  return { ok: balance === ledgerSum, balance, ledgerSum };
}
