import { createHash } from "node:crypto";
import { config } from "./config.ts";
import { agentSapiRequest, getAvailableAssetBalance } from "./binance.ts";
import { all, json, newId, nowIso, one, run } from "./db.ts";
import { checkEntitlement } from "./subscriptions.ts";

export type AdActionKind = "publish" | "update_price" | "pause" | "resume" | "sync";

export class AdError extends Error {
  code: string;
  status: number;

  constructor(message: string, code = "AD_ERROR", status = 400) {
    super(message);
    this.name = "AdError";
    this.code = code;
    this.status = status;
  }
}

export function validateSellInventory(
  asset: string,
  requiredAmount: number,
  available: { spot: number; funding: number; total: number },
): void {
  if (!Number.isFinite(requiredAmount) || requiredAmount <= 0) {
    throw new AdError("initAmount inválido para publicar", "AD_TOTAL_REQUIRED", 422);
  }
  if (!Number.isFinite(available.total) || available.total < requiredAmount) {
    throw new AdError(
      `saldo insuficiente de ${asset} para publicar venta (requerido ${requiredAmount}, disponible ${available.total} — Spot ${available.spot}, Funding ${available.funding})`,
      "AD_INSUFFICIENT_BALANCE",
      422,
    );
  }
}

interface AdRow {
  id: string;
  business_id: string;
  account_id: string;
  adv_no: string | null;
  trade_type: string;
  asset: string;
  fiat: string;
  price: string;
  min_amount: string | null;
  max_amount: string | null;
  total_amount: string | null;
  available: string | null;
  pay_methods: string;
  status: string;
  auto_price: number;
  margin_pct: string | null;
  price_floor: string | null;
  price_ceiling: string | null;
  remarks: string | null;
  last_synced_at: string | null;
  price_updated_at: string | null;
  created_at: string;
  updated_at: string;
}

interface AdActionRow {
  id: string;
  business_id: string;
  account_id: string;
  ad_id: string;
  action: string;
  payload: string;
  status: string;
  attempts: number;
  next_at: string;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface AdView {
  id: string;
  accountId: string;
  advNo: string | null;
  tradeType: string;
  asset: string;
  fiat: string;
  price: string;
  minAmount: string | null;
  maxAmount: string | null;
  totalAmount: string | null;
  available: string | null;
  payMethods: string[];
  status: string;
  autoPrice: boolean;
  marginPct: string | null;
  priceFloor: string | null;
  priceCeiling: string | null;
  remarks: string | null;
  lastSyncedAt: string | null;
  priceUpdatedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AdInput {
  tradeType?: string;
  asset?: string;
  fiat?: string;
  price: string | number;
  minAmount?: string | number | null;
  maxAmount?: string | number | null;
  totalAmount?: string | number | null;
  payMethods?: string[];
  autoPrice?: boolean;
  marginPct?: string | number | null;
  priceFloor?: string | number | null;
  priceCeiling?: string | number | null;
  remarks?: string | null;
  publishNow?: boolean;
}

export interface AgentAdResult {
  status: "done" | "failed" | "unconfirmed";
  externalId?: string | null;
  error?: string | null;
  price?: string | null;
  advNo?: string | null;
}

const ACTION_PATH: Record<AdActionKind, (accountId: string, advNo?: string | null) => string> = {
  publish: (accountId) => `/binance-accounts/${encodeURIComponent(accountId)}/ads`,
  update_price: (accountId, advNo) =>
    `/binance-accounts/${encodeURIComponent(accountId)}/ads/${encodeURIComponent(advNo ?? "")}/price`,
  pause: (accountId, advNo) =>
    `/binance-accounts/${encodeURIComponent(accountId)}/ads/${encodeURIComponent(advNo ?? "")}/pause`,
  resume: (accountId, advNo) =>
    `/binance-accounts/${encodeURIComponent(accountId)}/ads/${encodeURIComponent(advNo ?? "")}/resume`,
  sync: (accountId) => `/binance-accounts/${encodeURIComponent(accountId)}/ads/list`,
};

function decimal(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? String(parsed) : String(value);
}

function roundPrice(value: number): string {
  if (!Number.isFinite(value)) return "0";
  return String(Number(value.toFixed(4)));
}

function payMethodsOf(value: unknown): string[] {
  if (Array.isArray(value)) {
    const names: string[] = [];
    for (const item of value) {
      if (typeof item === "string" && item.trim()) {
        names.push(item.trim());
      } else if (item && typeof item === "object") {
        const record = item as Record<string, unknown>;
        const name =
          record.name ?? record.payMethodName ?? record.tradeMethodName ?? record.methodName;
        if (typeof name === "string" && name.trim()) names.push(name.trim());
      }
    }
    return [...new Set(names)];
  }
  if (typeof value === "string" && value.trim()) {
    return [...new Set(value.split(",").map((item) => item.trim()).filter(Boolean))];
  }
  return [];
}

function statusOf(raw: Record<string, unknown>): string {
  const value = raw.status ?? raw.advStatus ?? raw.adStatus;
  if (typeof value === "number") {
    if (value === 2 || value === 3) return "paused";
    if (value === 4) return "closed";
    if (value === 1) return "active";
    return "pending";
  }
  const text = String(value ?? "").toUpperCase();
  if (!text) return "pending";
  if (text === "2" || text === "3" || text.includes("PAUSE") || text.includes("OFFLINE") || text.includes("INACTIVE")) {
    return "paused";
  }
  if (text === "4" || text.includes("CLOSE") || text.includes("CANCEL") || text.includes("DELETE")) {
    return "closed";
  }
  if (text === "1" || text.includes("ONLINE") || text.includes("ACTIVE") || text.includes("TRADING")) {
    return "active";
  }
  return "pending";
}

function plainName(value: unknown): string {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .trim()
    .toLowerCase();
}

function sameName(left: unknown, right: string): boolean {
  const a = plainName(left);
  const b = plainName(right);
  if (!a || !b) return false;
  return a === b || a.includes(b) || b.includes(a);
}

function viewOf(row: AdRow): AdView {
  return {
    id: row.id,
    accountId: row.account_id,
    advNo: row.adv_no,
    tradeType: row.trade_type,
    asset: row.asset,
    fiat: row.fiat,
    price: row.price,
    minAmount: row.min_amount,
    maxAmount: row.max_amount,
    totalAmount: row.total_amount,
    available: row.available,
    payMethods: json<string[]>(row.pay_methods, []),
    status: row.status,
    autoPrice: Boolean(row.auto_price),
    marginPct: row.margin_pct,
    priceFloor: row.price_floor,
    priceCeiling: row.price_ceiling,
    remarks: row.remarks,
    lastSyncedAt: row.last_synced_at,
    priceUpdatedAt: row.price_updated_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function adRow(businessId: string, adId: string): AdRow {
  const row = one<AdRow>(
    "SELECT * FROM ads WHERE id = ? AND business_id = ?",
    adId,
    businessId,
  );
  if (!row) throw new AdError("anuncio inexistente", "AD_NOT_FOUND", 404);
  return row;
}

function accountExists(businessId: string, accountId: string): boolean {
  const row = one<{ id: string }>(
    "SELECT id FROM binance_accounts WHERE id = ? AND business_id = ?",
    accountId,
    businessId,
  );
  return Boolean(row);
}

function requireAccount(businessId: string, accountId: string): void {
  if (!accountExists(businessId, accountId)) {
    throw new AdError("cuenta inexistente", "ACCOUNT_NOT_FOUND", 404);
  }
}

function parseAdList(payload: unknown): {
  ads: Record<string, unknown>[];
  total: number;
  pendingOrders: unknown;
} {
  const envelope = (payload ?? {}) as Record<string, unknown>;
  const data = (envelope.data ?? envelope) as Record<string, unknown>;
  const adsNode = data.ads;
  let ads: unknown = adsNode;
  if (adsNode && typeof adsNode === "object" && !Array.isArray(adsNode)) {
    const record = adsNode as Record<string, unknown>;
    ads = record.data ?? record.ads ?? [];
  }
  const list = Array.isArray(ads)
    ? ads.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    : [];
  const totalNode = adsNode && typeof adsNode === "object" && !Array.isArray(adsNode)
    ? (adsNode as Record<string, unknown>).total
    : data.total;
  const total = Number(totalNode);
  return {
    ads: list,
    total: Number.isFinite(total) ? total : list.length,
    pendingOrders: data.pendingOrders ?? null,
  };
}

async function bridgeCall(
  method: string,
  path: string,
  body: unknown,
): Promise<{ status: number; parsed: Record<string, unknown> | null; error: string | null }> {
  if (!config.chatBridgeUrl) {
    return { status: 0, parsed: null, error: "sin puente configurado" };
  }
  try {
    const response = await fetch(config.chatBridgeUrl + path, {
      method,
      headers: {
        "content-type": "application/json",
        ...(config.chatBridgeToken ? { authorization: `Bearer ${config.chatBridgeToken}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await response.text();
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    } catch {
      parsed = null;
    }
    return { status: response.status, parsed, error: null };
  } catch (error) {
    return {
      status: 0,
      parsed: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export class AdsService {
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;

  async listAsync(
    businessId: string,
    accountId: string,
    page = 1,
    rows = 50,
  ): Promise<{
    ads: AdView[];
    total: number;
    pendingOrders: unknown;
    source: string;
    syncError: string | null;
  }> {
    requireAccount(businessId, accountId);
    if (!config.chatBridgeUrl) {
      if (!config.binanceAgentSapi) {
        const cached = this.rows(businessId, accountId);
        return {
          ads: cached.map(viewOf),
          total: cached.length,
          pendingOrders: null,
          source: "local",
          syncError: null,
        };
      }
      try {
        const synced = await this.directList(businessId, accountId, page, rows);
        const cached = this.rows(businessId, accountId);
        return {
          ads: cached.map(viewOf),
          total: synced.total,
          pendingOrders: null,
          source: "agent-sapi",
          syncError: null,
        };
      } catch (error) {
        const cached = this.rows(businessId, accountId);
        return {
          ads: cached.map(viewOf),
          total: cached.length,
          pendingOrders: null,
          source: "local",
          syncError: error instanceof Error ? error.message : String(error),
        };
      }
    }
    const result = await bridgeCall("POST", ACTION_PATH.sync(accountId), { page, rows });
    if (result.status === 0 || result.status >= 400 || !result.parsed) {
      const cached = this.rows(businessId, accountId);
      return {
        ads: cached.map(viewOf),
        total: cached.length,
        pendingOrders: null,
        source: "local",
        syncError: result.error ?? `HTTP ${result.status}`,
      };
    }
    const parsedList = parseAdList(result.parsed);
    const now = nowIso();
    for (const raw of parsedList.ads) {
      const advNo = String(raw.advNo ?? raw.adv_no ?? raw.adNo ?? raw.id ?? "").trim();
      if (!advNo) continue;
      this.upsertFromExchange(businessId, accountId, advNo, raw, now);
    }
    const cached = this.rows(businessId, accountId);
    return {
      ads: cached.map(viewOf),
      total: parsedList.total,
      pendingOrders: parsedList.pendingOrders,
      source: "bridge",
      syncError: null,
    };
  }

  private upsertFromExchange(
    businessId: string,
    accountId: string,
    advNo: string,
    raw: Record<string, unknown>,
    now: string,
  ): void {
    const tradeType = String(raw.tradeType ?? raw.trade_type ?? "SELL").toUpperCase() === "BUY" ? "BUY" : "SELL";
    const asset = String(raw.asset ?? "USDT").toUpperCase();
    const fiat = String(raw.fiat ?? raw.fiatCurrency ?? "VES").toUpperCase();
    const price = decimal(raw.price ?? raw.floatPrice ?? raw.unitPrice) ?? "0";
    const minAmount = decimal(raw.minAmount ?? raw.minSingleTransAmount ?? raw.min_trans_amount);
    const maxAmount = decimal(raw.maxAmount ?? raw.maxSingleTransAmount ?? raw.max_trans_amount);
    const totalAmount = decimal(raw.totalAmount ?? raw.surplusAmount ?? raw.surplus_amount);
    const available = decimal(raw.available ?? raw.surplusAmount ?? raw.tradableQuantity);
    const payMethods = payMethodsOf(raw.payMethods ?? raw.tradeMethods ?? raw.payMethodsList);
    const status = statusOf(raw);
    const existing = one<AdRow>(
      "SELECT * FROM ads WHERE account_id = ? AND adv_no = ?",
      accountId,
      advNo,
    );
    if (existing) {
      run(
        `UPDATE ads
            SET trade_type = ?, asset = ?, fiat = ?, price = ?, min_amount = ?, max_amount = ?,
                total_amount = ?, available = ?, pay_methods = ?, status = ?,
                last_synced_at = ?, updated_at = ?
          WHERE id = ?`,
        tradeType,
        asset,
        fiat,
        price,
        minAmount,
        maxAmount,
        totalAmount,
        available,
        JSON.stringify(payMethods),
        status,
        now,
        now,
        existing.id,
      );
      return;
    }
    const id = `ad_${createHash("sha256").update(`${accountId}:${advNo}`).digest("hex").slice(0, 24)}`;
    run(
      `INSERT INTO ads
        (id, business_id, account_id, adv_no, trade_type, asset, fiat, price, min_amount,
         max_amount, total_amount, available, pay_methods, status, auto_price, margin_pct,
         price_floor, price_ceiling, remarks, last_synced_at, price_updated_at,
         created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, NULL, NULL, ?, NULL, ?, ?)`,
      id,
      businessId,
      accountId,
      advNo,
      tradeType,
      asset,
      fiat,
      price,
      minAmount,
      maxAmount,
      totalAmount,
      available,
      JSON.stringify(payMethods),
      status,
      now,
      now,
      now,
    );
  }

  rows(businessId: string, accountId?: string | null, status?: string | null): AdRow[] {
    const clauses = ["business_id = ?"];
    const params: string[] = [businessId];
    if (accountId) {
      clauses.push("account_id = ?");
      params.push(accountId);
    }
    if (status) {
      clauses.push("status = ?");
      params.push(status);
    }
    return all<AdRow>(
      `SELECT * FROM ads WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC`,
      ...params,
    );
  }

  view(businessId: string, adId: string): AdView {
    return viewOf(adRow(businessId, adId));
  }

  create(businessId: string, accountId: string, input: AdInput): AdView {
    requireAccount(businessId, accountId);
    const allowed = checkEntitlement(businessId, "positioningBots");
    if (!allowed.ok) throw new AdError(allowed.message, allowed.code, 403);
    const price = Number(input.price);
    if (!Number.isFinite(price) || price <= 0) {
      throw new AdError("precio inválido", "VALIDATION", 422);
    }
    const tradeType = (input.tradeType ?? "SELL").toUpperCase() === "BUY" ? "BUY" : "SELL";
    const asset = String(input.asset ?? "USDT").trim().toUpperCase() || "USDT";
    const fiat = String(input.fiat ?? "VES").trim().toUpperCase() || "VES";
    const minAmount = decimal(input.minAmount);
    const maxAmount = decimal(input.maxAmount);
    if (minAmount && maxAmount && Number(minAmount) > Number(maxAmount)) {
      throw new AdError("minAmount mayor que maxAmount", "VALIDATION", 422);
    }
    const now = nowIso();
    const id = newId("ad");
    const publishNow = input.publishNow !== false;
    run(
      `INSERT INTO ads
        (id, business_id, account_id, adv_no, trade_type, asset, fiat, price, min_amount,
         max_amount, total_amount, available, pay_methods, status, auto_price, margin_pct,
         price_floor, price_ceiling, remarks, last_synced_at, price_updated_at,
         created_at, updated_at)
       VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
      id,
      businessId,
      accountId,
      tradeType,
      asset,
      fiat,
      roundPrice(price),
      minAmount,
      maxAmount,
      decimal(input.totalAmount),
      decimal(input.totalAmount),
      JSON.stringify(payMethodsOf(input.payMethods)),
      publishNow ? "pending" : "draft",
      input.autoPrice ? 1 : 0,
      decimal(input.marginPct),
      decimal(input.priceFloor),
      decimal(input.priceCeiling),
      input.remarks ? String(input.remarks).slice(0, 500) : null,
      now,
      now,
    );
    if (publishNow) {
      this.queue(businessId, accountId, id, "publish", this.publishPayload(id));
    }
    return viewOf(adRow(businessId, id));
  }

  update(businessId: string, adId: string, input: Partial<AdInput>): AdView {
    const row = adRow(businessId, adId);
    const price = input.price === undefined ? row.price : roundPrice(Number(input.price));
    if (!Number.isFinite(Number(price)) || Number(price) <= 0) {
      throw new AdError("precio inválido", "VALIDATION", 422);
    }
    const minAmount = input.minAmount === undefined ? row.min_amount : decimal(input.minAmount);
    const maxAmount = input.maxAmount === undefined ? row.max_amount : decimal(input.maxAmount);
    if (minAmount && maxAmount && Number(minAmount) > Number(maxAmount)) {
      throw new AdError("minAmount mayor que maxAmount", "VALIDATION", 422);
    }
    const autoPrice = input.autoPrice === undefined ? Boolean(row.auto_price) : Boolean(input.autoPrice);
    run(
      `UPDATE ads
          SET trade_type = ?, asset = ?, fiat = ?, price = ?, min_amount = ?, max_amount = ?,
              total_amount = ?, pay_methods = ?, auto_price = ?, margin_pct = ?,
              price_floor = ?, price_ceiling = ?, remarks = ?, updated_at = ?
        WHERE id = ?`,
      (input.tradeType ?? row.trade_type).toUpperCase() === "BUY" ? "BUY" : "SELL",
      (input.asset ?? row.asset).trim().toUpperCase(),
      (input.fiat ?? row.fiat).trim().toUpperCase(),
      price,
      minAmount,
      maxAmount,
      input.totalAmount === undefined ? row.total_amount : decimal(input.totalAmount),
      input.payMethods === undefined ? row.pay_methods : JSON.stringify(payMethodsOf(input.payMethods)),
      autoPrice ? 1 : 0,
      input.marginPct === undefined ? row.margin_pct : decimal(input.marginPct),
      input.priceFloor === undefined ? row.price_floor : decimal(input.priceFloor),
      input.priceCeiling === undefined ? row.price_ceiling : decimal(input.priceCeiling),
      input.remarks === undefined ? row.remarks : (input.remarks ? String(input.remarks).slice(0, 500) : null),
      nowIso(),
      adId,
    );
    const changedPrice = String(price) !== String(row.price);
    if (changedPrice || input.asset !== undefined || input.fiat !== undefined) {
      this.queue(
        businessId,
        row.account_id,
        adId,
        row.adv_no ? "update_price" : "publish",
        row.adv_no ? { price } : this.publishPayload(adId),
      );
    }
    return viewOf(adRow(businessId, adId));
  }

  setPrice(businessId: string, adId: string, price: string | number): AdView {
    return this.update(businessId, adId, { price });
  }

  publish(businessId: string, adId: string): AdView {
    const row = adRow(businessId, adId);
    if (row.adv_no) return viewOf(row);
    run("UPDATE ads SET status = 'pending', updated_at = ? WHERE id = ?", nowIso(), adId);
    this.queue(businessId, row.account_id, adId, "publish", this.publishPayload(adId));
    return viewOf(adRow(businessId, adId));
  }

  pause(businessId: string, adId: string): AdView {
    const row = adRow(businessId, adId);
    if (row.status === "paused") return viewOf(row);
    run("UPDATE ads SET status = 'paused', updated_at = ? WHERE id = ?", nowIso(), adId);
    this.queue(businessId, row.account_id, adId, "pause", {});
    return viewOf(adRow(businessId, adId));
  }

  resume(businessId: string, adId: string): AdView {
    const row = adRow(businessId, adId);
    if (row.status === "active") return viewOf(row);
    run("UPDATE ads SET status = 'active', updated_at = ? WHERE id = ?", nowIso(), adId);
    this.queue(businessId, row.account_id, adId, "resume", {});
    return viewOf(adRow(businessId, adId));
  }

  remove(businessId: string, adId: string): void {
    const row = adRow(businessId, adId);
    if (row.adv_no) {
      this.queue(businessId, row.account_id, adId, "pause", {});
    }
    run("UPDATE ads SET status = 'closed', updated_at = ? WHERE id = ?", nowIso(), adId);
  }

  actions(businessId: string, status?: string | null): Array<Record<string, unknown>> {
    const rows = all<AdActionRow>(
      `SELECT * FROM ad_actions
        WHERE business_id = ?${status ? " AND status = ?" : ""}
        ORDER BY created_at DESC LIMIT 200`,
      ...(status ? [businessId, status] : [businessId]),
    );
    return rows.map((row) => ({
      id: row.id,
      accountId: row.account_id,
      adId: row.ad_id,
      action: row.action,
      payload: json<Record<string, unknown>>(row.payload, {}),
      status: row.status,
      attempts: row.attempts,
      nextAt: row.next_at,
      lastError: row.last_error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  pendingForAgent(businessId: string, limit = 10): Array<Record<string, unknown>> {
    const rows = all<AdActionRow>(
      `SELECT * FROM ad_actions
        WHERE business_id = ? AND status IN ('queued', 'sending') AND next_at <= ?
        ORDER BY created_at ASC LIMIT ?`,
      businessId,
      nowIso(),
      Math.max(1, Math.min(50, limit)),
    );
    return rows.map((row) => {
      const ad = one<AdRow>("SELECT * FROM ads WHERE id = ?", row.ad_id);
      return {
        id: row.id,
        accountId: row.account_id,
        adId: row.ad_id,
        advNo: ad ? ad.adv_no : null,
        action: row.action,
        payload: json<Record<string, unknown>>(row.payload, {}),
        attempts: row.attempts,
        path: ACTION_PATH[row.action as AdActionKind]
          ? ACTION_PATH[row.action as AdActionKind](row.account_id, ad ? ad.adv_no : null)
          : null,
      };
    });
  }

  applyAgentResult(businessId: string, actionId: string, input: AgentAdResult): void {
    const row = one<AdActionRow>(
      "SELECT * FROM ad_actions WHERE id = ? AND business_id = ?",
      actionId,
      businessId,
    );
    if (!row) throw new AdError("acción inexistente", "ACTION_NOT_FOUND", 404);
    if (input.status === "done") {
      this.completeAction(row, {
        advNo: input.advNo ?? null,
        price: input.price ?? null,
        externalId: input.externalId ?? null,
      });
      return;
    }
    if (input.status === "unconfirmed") {
      run(
        `UPDATE ad_actions SET status = 'queued', next_at = ?, last_error = ?, updated_at = ?
          WHERE id = ?`,
        new Date(Date.now() + 30_000).toISOString(),
        input.error ?? "pendiente de confirmación",
        nowIso(),
        actionId,
      );
      return;
    }
    const attempts = row.attempts + 1;
    const permanent = attempts >= config.adActionMaxAttempts;
    run(
      `UPDATE ad_actions
          SET status = ?, attempts = ?, next_at = ?, last_error = ?, updated_at = ?
        WHERE id = ?`,
      permanent ? "failed" : "queued",
      attempts,
      new Date(Date.now() + Math.min(15 * 60_000, 1_000 * 2 ** attempts)).toISOString(),
      input.error ?? "falló en el agente",
      nowIso(),
      actionId,
    );
  }

  complete(businessId: string, actionId: string, actor: string): Record<string, unknown> {
    const row = one<AdActionRow>(
      "SELECT * FROM ad_actions WHERE id = ? AND business_id = ?",
      actionId,
      businessId,
    );
    if (!row) throw new AdError("acción inexistente", "ACTION_NOT_FOUND", 404);
    if (row.status === "done") {
      return { id: row.id, status: "done" };
    }
    this.completeAction(row, { actor });
    return { id: row.id, status: "done" };
  }

  retry(businessId: string, actionId: string): Record<string, unknown> {
    const row = one<AdActionRow>(
      "SELECT * FROM ad_actions WHERE id = ? AND business_id = ?",
      actionId,
      businessId,
    );
    if (!row) throw new AdError("acción inexistente", "ACTION_NOT_FOUND", 404);
    run(
      `UPDATE ad_actions SET status = 'queued', attempts = 0, next_at = ?, last_error = NULL,
              updated_at = ?
        WHERE id = ?`,
      nowIso(),
      nowIso(),
      actionId,
    );
    return { id: row.id, status: "queued" };
  }

  private completeAction(
    row: AdActionRow,
    result: { actor?: string; advNo?: string | null; price?: string | null; externalId?: string | null },
  ): void {
    const now = nowIso();
    const ad = one<AdRow>("SELECT * FROM ads WHERE id = ?", row.ad_id);
    if (row.action === "publish") {
      run(
        `UPDATE ads SET status = 'active', adv_no = COALESCE(?, adv_no), last_synced_at = ?,
                updated_at = ? WHERE id = ?`,
        result.advNo ?? result.externalId ?? null,
        now,
        now,
        row.ad_id,
      );
    } else if (row.action === "update_price") {
      const payload = json<Record<string, unknown>>(row.payload, {});
      const price = result.price ?? (typeof payload.price === "string" ? payload.price : null);
      run(
        `UPDATE ads SET price = COALESCE(?, price), price_updated_at = ?, updated_at = ?
          WHERE id = ?`,
        price,
        now,
        now,
        row.ad_id,
      );
    } else if (row.action === "pause") {
      run("UPDATE ads SET status = 'paused', updated_at = ? WHERE id = ?", now, row.ad_id);
    } else if (row.action === "resume") {
      run("UPDATE ads SET status = 'active', updated_at = ? WHERE id = ?", now, row.ad_id);
    } else if (row.action === "sync" && ad) {
      run("UPDATE ads SET last_synced_at = ?, updated_at = ? WHERE id = ?", now, now, row.ad_id);
    }
    run(
      `UPDATE ad_actions SET status = 'done', last_error = NULL, updated_at = ? WHERE id = ?`,
      now,
      row.id,
    );
  }

  private queue(
    businessId: string,
    accountId: string,
    adId: string,
    action: AdActionKind,
    payload: Record<string, unknown>,
  ): void {
    const existing = one<AdActionRow>(
      `SELECT * FROM ad_actions
        WHERE ad_id = ? AND action = ? AND status IN ('queued', 'sending', 'failed')
        ORDER BY created_at DESC LIMIT 1`,
      adId,
      action,
    );
    const now = nowIso();
    if (existing) {
      run(
        `UPDATE ad_actions SET payload = ?, status = 'queued', attempts = 0, next_at = ?,
                last_error = NULL, updated_at = ? WHERE id = ?`,
        JSON.stringify(payload),
        now,
        now,
        existing.id,
      );
      return;
    }
    run(
      `INSERT INTO ad_actions
        (id, business_id, account_id, ad_id, action, payload, status, attempts, next_at,
         last_error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'queued', 0, ?, NULL, ?, ?)`,
      newId("ada"),
      businessId,
      accountId,
      adId,
      action,
      JSON.stringify(payload),
      now,
      now,
      now,
    );
  }

  private publishPayload(adId: string): Record<string, unknown> {
    const row = one<AdRow>("SELECT * FROM ads WHERE id = ?", adId);
    if (!row) return {};
    return {
      tradeType: row.trade_type,
      asset: row.asset,
      fiat: row.fiat,
      price: row.price,
      minAmount: row.min_amount,
      maxAmount: row.max_amount,
      totalAmount: row.total_amount,
      payMethods: json<string[]>(row.pay_methods, []),
      remarks: row.remarks,
    };
  }

  setPriceRef(businessId: string, asset: string, fiat: string, price: string | number, source = "manual"): void {
    const value = Number(price);
    if (!Number.isFinite(value) || value <= 0) {
      throw new AdError("precio de referencia inválido", "VALIDATION", 422);
    }
    run(
      `INSERT INTO price_refs (business_id, asset, fiat, price, source, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (business_id, asset, fiat)
       DO UPDATE SET price = excluded.price, source = excluded.source, updated_at = excluded.updated_at`,
      businessId,
      asset.trim().toUpperCase(),
      fiat.trim().toUpperCase(),
      roundPrice(value),
      source,
      nowIso(),
    );
  }

  priceRefs(businessId: string): Array<Record<string, unknown>> {
    return all<{
      asset: string;
      fiat: string;
      price: string;
      source: string;
      updated_at: string;
    }>(
      "SELECT asset, fiat, price, source, updated_at FROM price_refs WHERE business_id = ? ORDER BY asset, fiat",
      businessId,
    ).map((row) => ({
      asset: row.asset,
      fiat: row.fiat,
      price: row.price,
      source: row.source,
      updatedAt: row.updated_at,
    }));
  }

  refreshPriceRefs(businessId: string, days = 7): Array<Record<string, unknown>> {
    const since = new Date(Date.now() - Math.max(1, days) * 86_400_000).toISOString();
    const rows = all<{ asset: string | null; fiat: string | null; amount: string | null; total_price: string | null }>(
      `SELECT asset, fiat, amount, total_price FROM binance_orders
        WHERE business_id = ? AND created_at >= ?
          AND (UPPER(status) LIKE '%COMPLETED%' OR status = '4')
          AND amount IS NOT NULL AND total_price IS NOT NULL`,
      businessId,
      since,
    );
    const buckets = new Map<string, { asset: string; fiat: string; amount: number; fiatTotal: number }>();
    for (const row of rows) {
      const amount = Number(row.amount);
      const fiatTotal = Number(row.total_price);
      if (!row.asset || !row.fiat || !Number.isFinite(amount) || amount <= 0 || !Number.isFinite(fiatTotal)) {
        continue;
      }
      const key = `${row.asset.toUpperCase()}:${row.fiat.toUpperCase()}`;
      const bucket = buckets.get(key) ?? {
        asset: row.asset.toUpperCase(),
        fiat: row.fiat.toUpperCase(),
        amount: 0,
        fiatTotal: 0,
      };
      bucket.amount += amount;
      bucket.fiatTotal += fiatTotal;
      buckets.set(key, bucket);
    }
    for (const bucket of buckets.values()) {
      if (bucket.amount <= 0) continue;
      this.setPriceRef(businessId, bucket.asset, bucket.fiat, bucket.fiatTotal / bucket.amount, "orders");
    }
    return this.priceRefs(businessId);
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch((error) => {
        if (process.env.ADS_DEBUG === "1") console.error("[ads] tick error", error);
      });
    }, Math.max(5_000, config.adsAutomationMs));
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.processActions();
      this.reprice();
    } finally {
      this.ticking = false;
    }
  }

  private async processActions(): Promise<void> {
    const bridge = Boolean(config.chatBridgeUrl);
    if (!bridge && !config.binanceAgentSapi) return;
    const due = all<AdActionRow>(
      `SELECT * FROM ad_actions
        WHERE status IN ('queued', 'sending') AND next_at <= ?
        ORDER BY created_at ASC LIMIT 20`,
      nowIso(),
    );
    for (const action of due) {
      const ad = one<AdRow>("SELECT * FROM ads WHERE id = ?", action.ad_id);
      if (!ad) {
        run("UPDATE ad_actions SET status = 'failed', last_error = 'anuncio inexistente', updated_at = ? WHERE id = ?", nowIso(), action.id);
        continue;
      }
      const kind = action.action as AdActionKind;
      const path = ACTION_PATH[kind];
      if (!path) {
        run("UPDATE ad_actions SET status = 'failed', last_error = 'acción desconocida', updated_at = ? WHERE id = ?", nowIso(), action.id);
        continue;
      }
      const payload = json<Record<string, unknown>>(action.payload, {});

      if (!bridge) {
        try {
          const outcome = await this.directAction(action, ad, payload);
          this.completeAction(action, outcome);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (error instanceof AdError && error.status >= 400 && error.status < 500) {
            this.failPermanent(action, message);
          } else {
            this.failAction(action, message);
          }
        }
        continue;
      }

      const body = kind === "sync" ? { page: 1, rows: 100 } : kind === "update_price" ? { price: payload.price } : payload;
      const result = await bridgeCall("POST", path(action.account_id, ad.adv_no), body);
      if (result.status === 0 || result.status >= 500) {
        this.failAction(action, result.error ?? `HTTP ${result.status}`);
        continue;
      }
      if (result.status === 202) {
        run(
          `UPDATE ad_actions SET status = 'queued', next_at = ?, last_error = ?, updated_at = ?
            WHERE id = ?`,
          new Date(Date.now() + 30_000).toISOString(),
          "pendiente de confirmación",
          nowIso(),
          action.id,
        );
        continue;
      }
      if (result.status >= 400) {
        const failure = (result.parsed?.error ?? result.parsed) as Record<string, unknown> | null;
        this.failAction(
          action,
          typeof failure?.message === "string" ? failure.message : `HTTP ${result.status}`,
        );
        continue;
      }
      const data = (result.parsed?.data ?? {}) as Record<string, unknown>;
      this.completeAction(action, {
        advNo: typeof data.advNo === "string" ? data.advNo : null,
        price: typeof data.price === "string" ? data.price : null,
        externalId: typeof data.id === "string" ? data.id : null,
      });
    }
  }

  private async directAction(
    action: AdActionRow,
    ad: AdRow,
    payload: Record<string, unknown>,
  ): Promise<{ advNo?: string | null; price?: string | null; externalId?: string | null }> {
    const kind = action.action as AdActionKind;
    if (kind === "sync") {
      await this.directList(ad.business_id, ad.account_id, 1, 100);
      return {};
    }
    if (kind === "pause" || kind === "resume") {
      if (!ad.adv_no) {
        throw new AdError("anuncio sin advNo: no se puede pausar", "AD_NOT_PUBLISHED", 409);
      }
      const data = await agentSapiRequest<Record<string, unknown>>(
        ad.business_id,
        ad.account_id,
        "POST",
        "/sapi/v1/c2c/agent/ads/updateStatus",
        { body: { advNos: [ad.adv_no], advStatus: kind === "pause" ? 3 : 1 } },
      );
      const failedList = Array.isArray(data?.failList) ? data.failList : [];
      if (data?.status === false || failedList.length > 0) {
        const first = (failedList[0] ?? {}) as Record<string, unknown>;
        throw new AdError(
          String(first.errorMessage ?? "Binance rechazó el cambio de estado"),
          "BINANCE_AD_STATUS",
          400,
        );
      }
      return {};
    }
    if (kind === "publish") return this.directPublish(ad, payload);
    if (kind === "update_price") return this.directUpdatePrice(ad, payload);
    throw new AdError("acción desconocida", "AD_ACTION", 422);
  }

  private async directList(
    businessId: string,
    accountId: string,
    page: number,
    rows: number,
  ): Promise<{ total: number }> {
    const data = await agentSapiRequest<unknown>(
      businessId,
      accountId,
      "POST",
      "/sapi/v1/c2c/agent/ads/listWithPagination",
      { body: { page, rows } },
    );
    const list = Array.isArray(data)
      ? data
      : Array.isArray((data as Record<string, unknown> | null)?.data)
        ? ((data as Record<string, unknown>).data as unknown[])
        : [];
    const now = nowIso();
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const raw = item as Record<string, unknown>;
      const advNo = String(raw.advNo ?? raw.adv_no ?? "").trim();
      if (!advNo) continue;
      this.upsertFromExchange(businessId, accountId, advNo, raw, now);
    }
    return { total: list.length };
  }

  private async payMethods(ad: AdRow): Promise<Array<Record<string, unknown>>> {
    const data = await agentSapiRequest<unknown>(
      ad.business_id,
      ad.account_id,
      "GET",
      "/sapi/v1/c2c/agent/ads/getPayMethodByUserId",
    );
    if (!Array.isArray(data)) return [];
    return data
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
      .map((item) => item);
  }

  private async adClassify(ad: AdRow): Promise<string> {
    try {
      const data = await agentSapiRequest<Record<string, unknown>>(
        ad.business_id,
        ad.account_id,
        "GET",
        "/sapi/v1/c2c/agent/ads/getAvailableAdsCategory",
      );
      const list = Array.isArray(data?.advClassifies) ? data.advClassifies.map(String) : [];
      if (list.includes("mass")) return "mass";
      if (list.length > 0 && list[0]) return list[0];
    } catch {
      /* Binance decide al publicar */
    }
    return "mass";
  }

  private async directPublish(
    ad: AdRow,
    payload: Record<string, unknown>,
  ): Promise<{ advNo: string }> {
    const total = decimal(payload.totalAmount) ?? decimal(ad.total_amount) ?? decimal(ad.available);
    if (!total || Number(total) <= 0) {
      throw new AdError("initAmount requerido para publicar", "AD_TOTAL_REQUIRED", 422);
    }
    if (!ad.min_amount || !ad.max_amount) {
      throw new AdError("minAmount y maxAmount son obligatorios para publicar", "AD_LIMITS_REQUIRED", 422);
    }
    const names = json<string[]>(ad.pay_methods, []);
    if (names.length === 0) {
      throw new AdError("el anuncio no tiene métodos de pago", "AD_PAY_METHODS_REQUIRED", 422);
    }

    if (ad.trade_type === "SELL" && !config.skipBalanceCheck) {
      const balance = await getAvailableAssetBalance(ad.business_id, ad.account_id, ad.asset);
      validateSellInventory(ad.asset, Number(total), balance);
    }

    let tradeMethods: Array<Record<string, unknown>>;
    if (ad.trade_type === "SELL") {
      const available = await this.payMethods(ad);
      tradeMethods = [];
      for (const name of names) {
        const match = available.find(
          (item) =>
            item.payId !== undefined &&
            (sameName(item.tradeMethodName, name) || sameName(item.identifier, name)),
        );
        if (!match) {
          const known = available
            .map((item) => String(item.tradeMethodName ?? item.identifier ?? ""))
            .filter(Boolean)
            .join(", ");
          throw new AdError(
            `método de pago no encontrado en Binance: ${name}${known ? ` (disponibles: ${known})` : ""}`,
            "AD_PAY_METHOD_MISSING",
            422,
          );
        }
        tradeMethods.push({ payId: match.payId });
      }
    } else {
      const data = await agentSapiRequest<unknown>(
        ad.business_id,
        ad.account_id,
        "POST",
        "/sapi/v1/c2c/agent/ads/listAllTradeMethods",
        { body: {} },
      );
      const available = Array.isArray(data)
        ? data.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
        : [];
      tradeMethods = [];
      for (const name of names) {
        const match = available.find(
          (item) => sameName(item.tradeMethodName, name) || sameName(item.identifier, name),
        );
        if (!match || !match.identifier) {
          throw new AdError(
            `método de pago no encontrado en Binance: ${name}`,
            "AD_PAY_METHOD_MISSING",
            422,
          );
        }
        tradeMethods.push({ identifier: match.identifier });
      }
    }

    const body: Record<string, unknown> = {
      classify: await this.adClassify(ad),
      tradeType: ad.trade_type === "BUY" ? "0" : "1",
      asset: ad.asset,
      fiatUnit: ad.fiat,
      priceType: 1,
      price: ad.price,
      initAmount: total,
      maxSingleTransAmount: ad.max_amount,
      minSingleTransAmount: ad.min_amount,
      buyerKycLimit: 0,
      onlineNow: true,
      tradeMethods,
    };
    if (ad.remarks) body.remarks = ad.remarks;

    const advNo = await agentSapiRequest<unknown>(
      ad.business_id,
      ad.account_id,
      "POST",
      "/sapi/v1/c2c/agent/ads/post",
      { body },
    );
    const value =
      typeof advNo === "string"
        ? advNo
        : String((advNo as Record<string, unknown> | null)?.advNo ?? "").trim();
    if (!value) throw new AdError("Binance no devolvió advNo", "BINANCE_AD_NO_ID", 502);
    return { advNo: value };
  }

  private async directUpdatePrice(
    ad: AdRow,
    payload: Record<string, unknown>,
  ): Promise<{ price: string }> {
    if (!ad.adv_no) {
      throw new AdError("anuncio sin advNo: no se puede actualizar", "AD_NOT_PUBLISHED", 409);
    }
    const price = decimal(payload.price);
    if (!price || Number(price) <= 0) {
      throw new AdError("precio inválido", "VALIDATION", 422);
    }
    const detail = await agentSapiRequest<Record<string, unknown> | null>(
      ad.business_id,
      ad.account_id,
      "POST",
      "/sapi/v1/c2c/agent/ads/getDetailByNo",
      { query: { advNo: ad.adv_no } },
    );
    if (!detail || typeof detail !== "object") {
      throw new AdError("Binance no devolvió el anuncio", "BINANCE_AD_NOT_FOUND", 502);
    }
    const body: Record<string, unknown> = { advNo: ad.adv_no, price };
    const copy = [
      "asset",
      "fiatUnit",
      "priceType",
      "priceFloatingRatio",
      "rateFloatingRatio",
      "initAmount",
      "maxSingleTransAmount",
      "minSingleTransAmount",
      "buyerKycLimit",
      "buyerRegDaysLimit",
      "buyerBtcPositionLimit",
      "remarks",
      "autoReplyMsg",
      "payTimeLimit",
      "takerAdditionalKycRequired",
      "launchCountry",
    ];
    for (const key of copy) {
      if (detail[key] !== undefined && detail[key] !== null) body[key] = detail[key];
    }
    if (detail.tradeType !== undefined) {
      body.tradeType = String(detail.tradeType).toUpperCase() === "BUY" ? "0" : "1";
    }
    if (detail.advStatus !== undefined) body.advStatus = detail.advStatus;

    const detailMethods = Array.isArray(detail.tradeMethods)
      ? detail.tradeMethods
          .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
      : [];
    if (ad.trade_type === "SELL") {
      const available = await this.payMethods(ad);
      const resolved: Array<Record<string, unknown>> = [];
      for (const method of detailMethods) {
        const match = available.find(
          (item) =>
            item.payId !== undefined &&
            (sameName(item.tradeMethodName, String(method.tradeMethodName ?? "")) ||
              sameName(item.identifier, String(method.identifier ?? ""))),
        );
        if (match) resolved.push({ payId: match.payId });
      }
      if (resolved.length > 0) body.tradeMethods = resolved;
    } else {
      const resolved = detailMethods
        .map((method) => method.identifier)
        .filter((identifier) => typeof identifier === "string" && identifier.length > 0)
        .map((identifier) => ({ identifier }));
      if (resolved.length > 0) body.tradeMethods = resolved;
    }

    await agentSapiRequest<unknown>(
      ad.business_id,
      ad.account_id,
      "POST",
      "/sapi/v1/c2c/agent/ads/update",
      { body },
    );
    return { price };
  }

  private failPermanent(action: AdActionRow, error: string): void {
    run(
      `UPDATE ad_actions SET status = 'failed', attempts = ?, last_error = ?, updated_at = ?
        WHERE id = ?`,
      action.attempts + 1,
      error.slice(0, 500),
      nowIso(),
      action.id,
    );
  }

  private failAction(action: AdActionRow, error: string): void {
    const attempts = action.attempts + 1;
    const permanent = attempts >= config.adActionMaxAttempts;
    run(
      `UPDATE ad_actions SET status = ?, attempts = ?, next_at = ?, last_error = ?, updated_at = ?
        WHERE id = ?`,
      permanent ? "failed" : "queued",
      attempts,
      new Date(Date.now() + Math.min(15 * 60_000, 1_000 * 2 ** attempts)).toISOString(),
      error.slice(0, 500),
      nowIso(),
      action.id,
    );
  }

  private reprice(): void {
    const refs = new Map<string, number>();
    for (const ref of all<{ asset: string; fiat: string; price: string }>(
      "SELECT asset, fiat, price FROM price_refs",
    )) {
      refs.set(`${ref.asset}:${ref.fiat}`, Number(ref.price));
    }
    if (!refs.size) return;
    const ads = all<AdRow>(
      `SELECT * FROM ads
        WHERE auto_price = 1
          AND status NOT IN ('draft', 'closed', 'cancelled', 'ended', 'failed')`,
    );
    const cooldown = Math.max(0, config.adsPriceCooldownMs);
    for (const ad of ads) {
      const ref = refs.get(`${ad.asset}:${ad.fiat}`);
      if (!ref || !Number.isFinite(ref) || ref <= 0) continue;
      if (ad.price_updated_at && Date.now() - new Date(ad.price_updated_at).getTime() < cooldown) {
        continue;
      }
      const margin = Number(ad.margin_pct ?? 0);
      let next = ref * (1 + (Number.isFinite(margin) ? margin : 0) / 100);
      const floor = Number(ad.price_floor ?? 0);
      const ceiling = Number(ad.price_ceiling ?? 0);
      if (Number.isFinite(floor) && floor > 0 && next < floor) next = floor;
      if (Number.isFinite(ceiling) && ceiling > 0 && next > ceiling) next = ceiling;
      const price = roundPrice(next);
      if (Number(price) === Number(ad.price)) {
        run("UPDATE ads SET price_updated_at = ?, updated_at = ? WHERE id = ?", nowIso(), nowIso(), ad.id);
        continue;
      }
      run(
        "UPDATE ads SET price = ?, price_updated_at = ?, updated_at = ? WHERE id = ?",
        price,
        nowIso(),
        nowIso(),
        ad.id,
      );
      this.queue(
        ad.business_id,
        ad.account_id,
        ad.id,
        ad.adv_no ? "update_price" : "publish",
        ad.adv_no ? { price } : this.publishPayload(ad.id),
      );
    }
  }
}

export const adsService = new AdsService();
