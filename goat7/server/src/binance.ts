import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { config } from "./config.ts";
import { all, audit, json, newId, nowIso, one, run, tx } from "./db.ts";
import { autoMessages } from "./auto-messages.ts";
import { checkEntitlement } from "./subscriptions.ts";

export interface KeyPermissions {
  ipRestricted: boolean;
  canTrade: boolean;
  canWithdraw: boolean;
  canAdvertise: boolean | null;
  expiresAt: string | null;
  checkedAt: string;
}

export interface BinanceAccountRow {
  id: string;
  business_id: string;
  exchange: string;
  name: string;
  username: string | null;
  currency: string;
  api_key_enc: string;
  api_secret_enc: string;
  key_permissions: string;
  is_active: number;
  bot_allowed: number;
  last_polled_at: string | null;
  last_error: string | null;
  poll_failures: number;
  next_poll_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface BinanceOrderRow {
  id: string;
  account_id: string;
  business_id: string;
  order_number: string;
  trade_type: string | null;
  asset: string | null;
  fiat: string | null;
  amount: string | null;
  price: string | null;
  total_price: string | null;
  status: string | null;
  pay_method: string | null;
  counterpart: string | null;
  commission: string | null;
  created_at: string;
  updated_at: string;
  raw: string;
  pay_info: string | null;
  detail_json: string | null;
  execution_id: string | null;
  payment_status: string | null;
  payment_error: string | null;
  paid_at: string | null;
  integration_id: string | null;
  receipt: string | null;
}

export interface ConnectInput {
  exchange?: string;
  name: string;
  username?: string | null;
  currency?: string;
  apiKey: string;
  apiSecret: string;
}

export interface OrderQuery {
  limit?: number;
  status?: string | null;
  tradeType?: string | null;
}

export interface OrderView {
  orderNumber: string;
  tradeType: string | null;
  asset: string | null;
  fiat: string | null;
  amount: string | null;
  price: string | null;
  totalPrice: string | null;
  status: string | null;
  payMethod: string | null;
  counterpart: string | null;
  commission: string | null;
  createdAt: string;
  updatedAt: string;
  paymentStatus: string | null;
  paymentError: string | null;
  executionId: string | null;
  paidAt: string | null;
  integrationId: string | null;
  receipt: string | null;
}

export interface BinanceAccountView {
  id: string;
  exchange: string;
  name: string;
  username: string | null;
  balance: null;
  currency: string;
  hasApiKeys: boolean;
  merchant_number: null;
  address: null;
  bot_allowed: boolean;
  fk_idbusinessline: string;
  hasBankIntegration: boolean;
  autoReleaseCryptoEnabled: boolean;
  hasFundingPasswordConfigured: boolean;
  hasTotpSecretConfigured: boolean;
  isActive: boolean;
  deactivatedAt: null;
  deactivatedReason: null;
  connectionDeactivationReason: null;
  keyPermissions: KeyPermissions;
  lastPolledAt: string | null;
  lastError: string | null;
  orderCount: number;
  createdAt: string;
}

export class BinanceError extends Error {
  code: string;
  status: number;

  constructor(message: string, code = "BINANCE_ERROR", status = 400) {
    super(message);
    this.name = "BinanceError";
    this.code = code;
    this.status = status;
  }
}

const EMPTY_PERMISSIONS: KeyPermissions = {
  ipRestricted: false,
  canTrade: false,
  canWithdraw: false,
  canAdvertise: null,
  expiresAt: null,
  checkedAt: "",
};

let cachedMasterKey: Buffer | null = null;

function masterKey(): Buffer {
  if (cachedMasterKey) return cachedMasterKey;
  if (config.binanceMasterKey) {
    const raw = Buffer.from(config.binanceMasterKey, "base64");
    if (raw.length !== 32) {
      throw new BinanceError("BINANCE_MASTER_KEY debe ser 32 bytes en base64", "CONFIG", 500);
    }
    cachedMasterKey = raw;
    return raw;
  }
  const path = join(dirname(resolve(config.dbPath)), "binance-master.key");
  if (existsSync(path)) {
    const raw = Buffer.from(readFileSync(path, "utf8").trim(), "base64");
    if (raw.length !== 32) {
      throw new BinanceError(`clave maestra invalida en ${path}`, "CONFIG", 500);
    }
    cachedMasterKey = raw;
    return raw;
  }
  const raw = randomBytes(32);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${raw.toString("base64")}\n`, { mode: 0o600 });
  cachedMasterKey = raw;
  return raw;
}

function encryptSecret(value: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", masterKey(), iv);
  const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    v: 1,
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    data: data.toString("base64"),
  });
}

function decryptSecret(blob: string): string {
  let parsed: { v?: number; iv?: string; tag?: string; data?: string };
  try {
    parsed = JSON.parse(blob) as typeof parsed;
  } catch {
    throw new BinanceError("credencial cifrada invalida", "CONFIG", 500);
  }
  if (!parsed.iv || !parsed.tag || !parsed.data) {
    throw new BinanceError("credencial cifrada incompleta", "CONFIG", 500);
  }
  const decipher = createDecipheriv("aes-256-gcm", masterKey(), Buffer.from(parsed.iv, "base64"));
  decipher.setAuthTag(Buffer.from(parsed.tag, "base64"));
  const data = Buffer.concat([
    decipher.update(Buffer.from(parsed.data, "base64")),
    decipher.final(),
  ]);
  return data.toString("utf8");
}

function permissionsOf(row: BinanceAccountRow): KeyPermissions {
  return { ...EMPTY_PERMISSIONS, ...json<KeyPermissions>(row.key_permissions, EMPTY_PERMISSIONS) };
}

function mapPermissions(raw: Record<string, unknown>): KeyPermissions {
  const expires = Number(raw.tradingAuthorityExpirationTime ?? 0);
  return {
    ipRestricted: Boolean(raw.ipRestrict),
    canTrade: Boolean(raw.enableSpotAndMarginTrading),
    canWithdraw: Boolean(raw.enableWithdrawals),
    canAdvertise: null,
    expiresAt: Number.isFinite(expires) && expires > 0 ? new Date(expires).toISOString() : null,
    checkedAt: nowIso(),
  };
}

function statusOf(order: Record<string, unknown>): string {
  return String(order.orderStatus ?? order.status ?? "").toUpperCase();
}

function orderNumber(order: Record<string, unknown>): string {
  return String(order.orderNumber ?? order.orderNo ?? "").trim();
}

function numeric(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? String(parsed) : String(value);
}

function textOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function timeIso(value: unknown): string {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return nowIso();
  return new Date(parsed).toISOString();
}

function orderView(row: BinanceOrderRow): OrderView {
  return {
    orderNumber: row.order_number,
    tradeType: row.trade_type,
    asset: row.asset,
    fiat: row.fiat,
    amount: row.amount,
    price: row.price,
    totalPrice: row.total_price,
    status: row.status,
    payMethod: row.pay_method,
    counterpart: row.counterpart,
    commission: row.commission,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    paymentStatus: row.payment_status,
    paymentError: row.payment_error,
    executionId: row.execution_id,
    paidAt: row.paid_at,
    integrationId: row.integration_id,
    receipt: row.receipt,
  };
}

function binanceStatus(status: number): string {
  if (status === 401 || status === 403) return "BINANCE_AUTH";
  if (status === 418 || status === 429) return "BINANCE_RATE_LIMIT";
  if (status === 451) return "BINANCE_RESTRICTED";
  return "BINANCE_HTTP";
}

async function binanceRequest<T>(
  path: string,
  options: {
    apiKey?: string;
    apiSecret?: string;
    signed?: boolean;
    params?: Record<string, string | number | undefined>;
  } = {},
): Promise<T> {
  const base = config.binanceBaseUrl.replace(/\/+$/, "");
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(options.params ?? {})) {
    if (value === undefined || value === null || value === "") continue;
    params.set(key, String(value));
  }
  const headers: Record<string, string> = { accept: "application/json" };
  if (options.apiKey) headers["X-MBX-APIKEY"] = options.apiKey;
  if (options.signed) {
    if (!options.apiKey || !options.apiSecret) {
      throw new BinanceError("faltan credenciales para firmar", "BINANCE_AUTH", 401);
    }
    params.set("recvWindow", String(config.binanceRecvWindow));
    params.set("timestamp", String(Date.now()));
    const query = params.toString();
    const signature = createHmac("sha256", options.apiSecret).update(query).digest("hex");
    params.set("signature", signature);
  }
  const url = `${base}${path}?${params.toString()}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new BinanceError(`no se pudo conectar a Binance: ${message}`, "BINANCE_NETWORK", 502);
  }
  const text = await response.text();
  let payload: unknown = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const body = (payload ?? {}) as { code?: unknown; msg?: unknown; message?: unknown };
    const code = String(body.code ?? binanceStatus(response.status));
    const message = String(body.msg ?? body.message ?? text.slice(0, 240) ?? "error");
    throw new BinanceError(`Binance ${code}: ${message}`, binanceStatus(response.status), response.status);
  }
  return payload as T;
}

async function fetchPermissions(apiKey: string, apiSecret: string): Promise<KeyPermissions> {
  const raw = await binanceRequest<Record<string, unknown>>("/sapi/v1/account/apiRestrictions", {
    apiKey,
    apiSecret,
    signed: true,
  });
  return mapPermissions(raw ?? {});
}

async function binancePostSigned<T>(
  path: string,
  apiKey: string,
  apiSecret: string,
  body: Record<string, unknown>,
): Promise<T> {
  const base = config.binanceBaseUrl.replace(/\/+$/, "");
  const params = new URLSearchParams();
  params.set("recvWindow", String(config.binanceRecvWindow));
  params.set("timestamp", String(Date.now()));
  const query = params.toString();
  const signature = createHmac("sha256", apiSecret).update(query).digest("hex");
  const url = `${base}${path}?${query}&signature=${signature}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "X-MBX-APIKEY": apiKey,
        clientType: "WEB",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new BinanceError(`no se pudo conectar a Binance: ${message}`, "BINANCE_NETWORK", 502);
  }
  const text = await response.text();
  let payload: unknown = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const body = (payload ?? {}) as { code?: unknown; msg?: unknown; message?: unknown };
    const code = String(body.code ?? binanceStatus(response.status));
    const message = String(body.msg ?? body.message ?? text.slice(0, 240) ?? "error");
    throw new BinanceError(`Binance ${code}: ${message}`, binanceStatus(response.status), response.status);
  }
  return payload as T;
}

export interface AgentSapiInput {
  query?: Record<string, string | number | null | undefined>;
  body?: Record<string, unknown>;
}

/** Agent SAPI de Binance P2P: firma en el query (sin ordenar), cuerpo JSON aparte. */
export async function agentSapiRequest<T>(
  businessId: string,
  accountId: string,
  method: "GET" | "POST",
  path: string,
  input: AgentSapiInput = {},
): Promise<T> {
  const account = one<BinanceAccountRow>(
    "SELECT * FROM binance_accounts WHERE id = ? AND business_id = ? AND is_active = 1",
    accountId,
    businessId,
  );
  if (!account) throw new BinanceError("cuenta inexistente", "ACCOUNT_NOT_FOUND", 404);
  const apiKey = decryptSecret(account.api_key_enc);
  const apiSecret = decryptSecret(account.api_secret_enc);

  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(input.query ?? {})) {
    if (value === undefined || value === null || value === "") continue;
    query.set(key, String(value));
  }
  query.set("recvWindow", String(config.binanceRecvWindow));
  query.set("timestamp", String(Date.now()));
  const signature = createHmac("sha256", apiSecret).update(query.toString()).digest("hex");
  query.set("signature", signature);

  const base = config.binanceBaseUrl.replace(/\/+$/, "");
  const url = `${base}${path}?${query.toString()}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        accept: "application/json",
        "X-MBX-APIKEY": apiKey,
        "User-Agent": "binance-wallet/1.0.0 (Skill)",
        ...(method === "POST" ? { "content-type": "application/json" } : {}),
      },
      body: method === "POST" ? JSON.stringify(input.body ?? {}) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new BinanceError(`no se pudo conectar a Binance: ${message}`, "BINANCE_NETWORK", 502);
  }

  const text = await response.text();
  let payload: unknown = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }
  const envelope = (payload && typeof payload === "object" ? payload : {}) as {
    code?: unknown;
    message?: unknown;
    msg?: unknown;
    data?: unknown;
    success?: unknown;
  };
  const code = envelope.code === undefined || envelope.code === null ? "" : String(envelope.code);
  const failed =
    !response.ok ||
    envelope.success === false ||
    (code !== "" && code !== "000000" && code !== "0");
  if (failed) {
    const message = String(envelope.message ?? envelope.msg ?? text.slice(0, 240) ?? "error");
    throw new BinanceError(
      `Binance ${code || response.status}: ${message}`,
      code || binanceStatus(response.status),
      response.status >= 400 ? response.status : 400,
    );
  }
  if (envelope.data !== undefined) return envelope.data as T;
  return payload as T;
}

export interface AssetBalance {
  asset: string;
  spot: number;
  funding: number;
  total: number;
}

/**
 * Consulta saldo libre (Spot + Funding) de un activo en Binance para validar inventario antes de
 * publicar anuncios SELL.
 */
export async function getAvailableAssetBalance(
  businessId: string,
  accountId: string,
  asset: string,
): Promise<AssetBalance> {
  const symbol = asset.trim().toUpperCase();
  const account = one<BinanceAccountRow>(
    "SELECT * FROM binance_accounts WHERE id = ? AND business_id = ? AND is_active = 1",
    accountId,
    businessId,
  );
  if (!account) throw new BinanceError("cuenta inexistente", "ACCOUNT_NOT_FOUND", 404);
  const apiKey = decryptSecret(account.api_key_enc);
  const apiSecret = decryptSecret(account.api_secret_enc);

  let spot = 0;
  let funding = 0;

  try {
    const accountInfo = await binanceRequest<{
      balances?: Array<{ asset?: unknown; free?: unknown }>;
    }>("/api/v3/account", { apiKey, apiSecret, signed: true });
    const entry = (accountInfo?.balances ?? []).find(
      (item) => String(item.asset ?? "").toUpperCase() === symbol,
    );
    const parsed = Number(entry?.free ?? 0);
    if (Number.isFinite(parsed) && parsed > 0) spot = parsed;
  } catch (error) {
    if (error instanceof BinanceError && (error.code === "BINANCE_AUTH" || error.status === 401 || error.status === 403)) {
      throw error;
    }
  }

  try {
    const fundingRows = await binancePostSigned<unknown>(
      "/sapi/v1/asset/get-funding-asset",
      apiKey,
      apiSecret,
      { asset: symbol },
    );
    const list = Array.isArray(fundingRows) ? fundingRows : [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const rec = item as { asset?: unknown; free?: unknown };
      if (String(rec.asset ?? "").toUpperCase() !== symbol) continue;
      const parsed = Number(rec.free ?? 0);
      if (Number.isFinite(parsed) && parsed > 0) funding += parsed;
    }
  } catch {
    /* Funding asset endpoint puede no estar habilitado; Spot sigue contando */
  }

  return { asset: symbol, spot, funding, total: Number((spot + funding).toFixed(8)) };
}

async function fetchOrderDetail(
  apiKey: string,
  apiSecret: string,
  orderNumber: string,
): Promise<Record<string, unknown> | null> {
  const bodies: Array<Record<string, unknown>> = [
    { adOrderNo: orderNumber },
    { orderNumber },
  ];
  let lastError: unknown = null;
  for (const body of bodies) {
    try {
      const payload = await binancePostSigned<unknown>(
        "/sapi/v1/c2c/orderMatch/getUserOrderDetail",
        apiKey,
        apiSecret,
        body,
      );
      const envelope = (payload ?? {}) as { data?: unknown };
      if (envelope.data && typeof envelope.data === "object" && !Array.isArray(envelope.data)) {
        return envelope.data as Record<string, unknown>;
      }
      return null;
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError) throw lastError;
  return null;
}

function payMethodName(payMethods: unknown[]): string | null {
  for (const item of payMethods) {
    if (!item || typeof item !== "object") continue;
    const name = (item as { payMethodName?: unknown }).payMethodName;
    if (typeof name === "string" && name.trim()) return name.trim();
  }
  return null;
}

async function fetchOrdersPage(
  apiKey: string,
  apiSecret: string,
  tradeType: "BUY" | "SELL",
  startTime: number,
  endTime: number,
  page: number,
): Promise<Record<string, unknown>[]> {
  const payload = await binanceRequest<unknown>("/sapi/v1/c2c/orderMatch/listUserOrderHistory", {
    apiKey,
    apiSecret,
    signed: true,
    params: {
      tradeType,
      startTimestamp: startTime,
      endTimestamp: endTime,
      page,
      rows: 100,
    },
  });
  if (Array.isArray(payload)) return payload as Record<string, unknown>[];
  const body = (payload ?? {}) as { data?: unknown };
  return Array.isArray(body.data) ? (body.data as Record<string, unknown>[]) : [];
}

async function fetchOrders(
  apiKey: string,
  apiSecret: string,
  tradeType: "BUY" | "SELL",
  startTime: number,
  endTime: number,
): Promise<Record<string, unknown>[]> {
  const collected: Record<string, unknown>[] = [];
  for (let page = 1; page <= 5; page += 1) {
    const rows = await fetchOrdersPage(apiKey, apiSecret, tradeType, startTime, endTime, page);
    collected.push(...rows);
    if (rows.length < 100) break;
  }
  return collected;
}

function upsertOrder(account: BinanceAccountRow, raw: Record<string, unknown>): void {
  const number = orderNumber(raw);
  if (!number) return;
  const status = statusOf(raw);
  const previous = one<{ status: string | null }>(
    "SELECT status FROM binance_orders WHERE account_id = ? AND order_number = ?",
    account.id,
    number,
  );
  const now = nowIso();
  const createdAt = timeIso(raw.createTime ?? raw.createdAt);
  const id = `bor_${createHash("sha256").update(`${account.id}:${number}`).digest("hex").slice(0, 32)}`;
  const tradeType = String(raw.tradeType ?? "") || null;
  const asset = String(raw.asset ?? "") || null;
  const fiat = String(raw.fiat ?? "") || null;
  const amount = numeric(raw.amount);
  const price = numeric(raw.unitPrice ?? raw.price);
  const totalPrice = numeric(raw.totalPrice);
  const payMethod = String(raw.payMethodName ?? raw.payMethod ?? "") || null;
  const counterpart = String(raw.counterPartNickName ?? raw.counterparty ?? "") || null;
  const commission = numeric(raw.commission);
  const rawJson = JSON.stringify(raw);
  if (!previous) {
    run(
      `INSERT INTO binance_orders
        (id, account_id, business_id, order_number, trade_type, asset, fiat, amount, price,
         total_price, status, pay_method, counterpart, commission, created_at, updated_at, raw)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      account.id,
      account.business_id,
      number,
      tradeType,
      asset,
      fiat,
      amount,
      price,
      totalPrice,
      status || null,
      payMethod,
      counterpart,
      commission,
      createdAt,
      now,
      rawJson,
    );
    run(
      `INSERT INTO binance_order_events (id, account_id, business_id, order_number, event, data, created_at)
       VALUES (?, ?, ?, ?, 'created', ?, ?)`,
      newId("boe"),
      account.id,
      account.business_id,
      number,
      JSON.stringify({ status }),
      now,
    );
    autoMessages.dispatchSoon(
      account.business_id,
      account.id,
      number,
      tradeType === "BUY" ? "ORDER_NEW_BUY" : "ORDER_NEW_SELL",
      {
        orderNumber: number,
        counterpart,
        amount,
        asset,
        totalPrice,
        fiat,
        price,
      },
    );
    return;
  }
  run(
    `UPDATE binance_orders
        SET trade_type = ?, asset = ?, fiat = ?, amount = ?, price = ?, total_price = ?,
            status = ?, pay_method = ?, counterpart = ?, commission = ?, updated_at = ?, raw = ?
      WHERE account_id = ? AND order_number = ?`,
    tradeType,
    asset,
    fiat,
    amount,
    price,
    totalPrice,
    status || null,
    payMethod,
    counterpart,
    commission,
    now,
    rawJson,
    account.id,
    number,
  );
  if (previous.status !== status) {
    run(
      `INSERT INTO binance_order_events (id, account_id, business_id, order_number, event, data, created_at)
       VALUES (?, ?, ?, ?, 'status', ?, ?)`,
      newId("boe"),
      account.id,
      account.business_id,
      number,
      JSON.stringify({ from: previous.status, to: status }),
      now,
    );
    const context = {
      orderNumber: number,
      counterpart,
      amount,
      asset,
      totalPrice,
      fiat,
      price,
    };
    const normalized = status.toUpperCase();
    if (normalized === "4" || normalized.includes("COMPLETED")) {
      autoMessages.dispatchSoon(account.business_id, account.id, number, "ORDER_COMPLETED", context);
    } else if (normalized === "6" || normalized === "7" || normalized.includes("CANCEL")) {
      autoMessages.dispatchSoon(account.business_id, account.id, number, "ORDER_CANCELLED", context);
    } else if (tradeType === "SELL" && (normalized === "2" || normalized === "TRADING")) {
      autoMessages.dispatchSoon(account.business_id, account.id, number, "ORDER_PAID_SELL", context);
    }
  }
}

function localDate(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(iso));
}

function dayKey(offsetDays: number, timeZone: string): string {
  return localDate(new Date(Date.now() - offsetDays * 86_400_000).toISOString(), timeZone);
}

class BinanceService {
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private inFlight = new Set<string>();
  private egressCache: { ip: string; at: number } | null = null;

  start(): void {
    if (this.timer) return;
    const interval = Math.max(200, config.binancePollMs);
    this.timer = setInterval(() => void this.tick(), interval);
    this.timer.unref();
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const due = all<BinanceAccountRow>(
        `SELECT * FROM binance_accounts
          WHERE is_active = 1 AND (next_poll_at IS NULL OR next_poll_at <= ?)`,
        nowIso(),
      );
      await Promise.allSettled(due.map((row) => this.pollAccount(row)));
    } finally {
      this.ticking = false;
    }
  }

  private async pollAccount(account: BinanceAccountRow): Promise<void> {
    if (this.inFlight.has(account.id)) return;
    this.inFlight.add(account.id);
    try {
      const apiKey = decryptSecret(account.api_key_enc);
      const apiSecret = decryptSecret(account.api_secret_enc);
      const last = account.last_polled_at ? Date.parse(account.last_polled_at) : 0;
      const startTime = Number.isFinite(last) && last > 0 ? last - 5 * 60_000 : Date.now() - 30 * 86_400_000;
      const endTime = Date.now();
      const [buys, sells] = await Promise.all([
        fetchOrders(apiKey, apiSecret, "BUY", startTime, endTime),
        fetchOrders(apiKey, apiSecret, "SELL", startTime, endTime),
      ]);
      tx(() => {
        for (const order of [...buys, ...sells]) upsertOrder(account, order);
      });
      await this.hydrateDetails(account, apiKey, apiSecret);
      const now = nowIso();
      run(
        `UPDATE binance_accounts
            SET last_polled_at = ?, last_error = NULL, poll_failures = 0, next_poll_at = ?, updated_at = ?
          WHERE id = ?`,
        now,
        new Date(Date.now() + Math.max(1_000, config.binancePollMs)).toISOString(),
        now,
        account.id,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const failures = account.poll_failures + 1;
      const backoff = Math.min(15 * 60_000, 60_000 * 2 ** Math.min(failures - 1, 4));
      const now = nowIso();
      run(
        `UPDATE binance_accounts
            SET last_error = ?, poll_failures = ?, next_poll_at = ?, updated_at = ?
          WHERE id = ?`,
        message.slice(0, 500),
        failures,
        new Date(Date.now() + backoff).toISOString(),
        now,
        account.id,
      );
    } finally {
      this.inFlight.delete(account.id);
    }
  }

  private async hydrateDetails(
    account: BinanceAccountRow,
    apiKey: string,
    apiSecret: string,
  ): Promise<void> {
    const rows = all<BinanceOrderRow>(
      `SELECT * FROM binance_orders
        WHERE account_id = ? AND pay_info IS NULL
          AND UPPER(trade_type) = 'BUY'
          AND UPPER(status) IN ('TRADING', 'PENDING', 'BUYER_PAYED')
        ORDER BY created_at DESC LIMIT 10`,
      account.id,
    );
    for (const row of rows) {
      try {
        const detail = await fetchOrderDetail(apiKey, apiSecret, row.order_number);
        if (!detail) continue;
        const payMethods = Array.isArray(detail.payMethods) ? detail.payMethods : [];
        const status = String(detail.orderStatus ?? row.status ?? "");
        run(
          `UPDATE binance_orders
              SET pay_info = ?, detail_json = ?, status = ?, total_price = COALESCE(?, total_price),
                  pay_method = COALESCE(?, pay_method), counterpart = COALESCE(?, counterpart),
                  updated_at = ?
            WHERE id = ?`,
          JSON.stringify(payMethods),
          JSON.stringify(detail),
          status || row.status,
          numeric(detail.totalPrice),
          payMethodName(payMethods) ?? row.pay_method,
          textOrNull(detail.counterPartNickName ?? detail.counterparty),
          nowIso(),
          row.id,
        );
      } catch {
        /* el detalle es best-effort; el poll de historial sigue */
      }
    }
  }

  async connect(
    businessId: string,
    input: ConnectInput,
    actor: string | null,
  ): Promise<{ accountId: string; exchange: string; reactivated: boolean }> {
    const exchange = (input.exchange ?? "BINANCE").toUpperCase();
    if (exchange !== "BINANCE") {
      throw new BinanceError("solo BINANCE por ahora", "UNSUPPORTED_EXCHANGE", 400);
    }
    const name = input.name.trim();
    if (!name) throw new BinanceError("nombre requerido", "VALIDATION", 400);
    const apiKey = input.apiKey.trim();
    const apiSecret = input.apiSecret.trim();
    if (apiKey.length < 8 || apiSecret.length < 8) {
      throw new BinanceError("apiKey o apiSecret demasiado cortos", "VALIDATION", 400);
    }
    const allowed = checkEntitlement(businessId, "binanceAccounts");
    if (!allowed.ok) throw new BinanceError(allowed.message, allowed.code, 403);
    const permissions = await fetchPermissions(apiKey, apiSecret);
    const id = newId("bac");
    const now = nowIso();
    run(
      `INSERT INTO binance_accounts
        (id, business_id, exchange, name, username, currency, api_key_enc, api_secret_enc,
         key_permissions, is_active, bot_allowed, last_polled_at, last_error, poll_failures,
         next_poll_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, NULL, NULL, 0, NULL, ?, ?)`,
      id,
      businessId,
      exchange,
      name,
      input.username?.trim() || null,
      (input.currency ?? "USDT").trim().toUpperCase(),
      encryptSecret(apiKey),
      encryptSecret(apiSecret),
      JSON.stringify(permissions),
      now,
      now,
    );
    audit("binance.account.connect", { accountId: id, exchange }, businessId, actor);
    return { accountId: id, exchange, reactivated: false };
  }

  accounts(businessId: string): BinanceAccountView[] {
    const rows = all<BinanceAccountRow>(
      "SELECT * FROM binance_accounts WHERE business_id = ? ORDER BY created_at DESC",
      businessId,
    );
    return rows.map((row) => this.view(row));
  }

  account(businessId: string, id: string): BinanceAccountView | null {
    const row = one<BinanceAccountRow>(
      "SELECT * FROM binance_accounts WHERE id = ? AND business_id = ?",
      id,
      businessId,
    );
    return row ? this.view(row) : null;
  }

  private view(row: BinanceAccountRow): BinanceAccountView {
    const count = one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM binance_orders WHERE account_id = ?",
      row.id,
    );
    return {
      id: row.id,
      exchange: row.exchange,
      name: row.name,
      username: row.username,
      balance: null,
      currency: row.currency,
      hasApiKeys: true,
      merchant_number: null,
      address: null,
      bot_allowed: Boolean(row.bot_allowed),
      fk_idbusinessline: row.business_id,
      hasBankIntegration: false,
      autoReleaseCryptoEnabled: false,
      hasFundingPasswordConfigured: false,
      hasTotpSecretConfigured: false,
      isActive: Boolean(row.is_active),
      deactivatedAt: null,
      deactivatedReason: null,
      connectionDeactivationReason: null,
      keyPermissions: permissionsOf(row),
      lastPolledAt: row.last_polled_at,
      lastError: row.last_error,
      orderCount: count?.n ?? 0,
      createdAt: row.created_at,
    };
  }

  private row(businessId: string, id: string): BinanceAccountRow {
    const row = one<BinanceAccountRow>(
      "SELECT * FROM binance_accounts WHERE id = ? AND business_id = ?",
      id,
      businessId,
    );
    if (!row) throw new BinanceError("cuenta de Binance inexistente", "ACCOUNT_NOT_FOUND", 404);
    return row;
  }

  async refreshPermissions(
    businessId: string,
    id: string,
    actor: string | null,
  ): Promise<BinanceAccountView> {
    const row = this.row(businessId, id);
    const apiKey = decryptSecret(row.api_key_enc);
    const apiSecret = decryptSecret(row.api_secret_enc);
    const permissions = await fetchPermissions(apiKey, apiSecret);
    run(
      "UPDATE binance_accounts SET key_permissions = ?, updated_at = ? WHERE id = ?",
      JSON.stringify(permissions),
      nowIso(),
      id,
    );
    audit("binance.account.permissions", { accountId: id, permissions }, businessId, actor);
    return this.view(this.row(businessId, id));
  }

  async poll(
    businessId: string,
    id: string,
    actor: string | null,
  ): Promise<BinanceAccountView> {
    const row = this.row(businessId, id);
    await this.pollAccount(row);
    audit("binance.account.poll", { accountId: id }, businessId, actor);
    return this.view(this.row(businessId, id));
  }

  deactivate(businessId: string, id: string, actor: string | null): boolean {
    const row = this.row(businessId, id);
    run(
      "UPDATE binance_accounts SET is_active = 0, updated_at = ? WHERE id = ?",
      nowIso(),
      row.id,
    );
    audit("binance.account.deactivate", { accountId: id }, businessId, actor);
    return true;
  }

  orders(businessId: string, id: string, query: OrderQuery = {}): OrderView[] {
    this.row(businessId, id);
    const clauses = ["account_id = ?", "business_id = ?"];
    const params: Array<string | number> = [id, businessId];
    if (query.status) {
      clauses.push("UPPER(status) = ?");
      params.push(query.status.toUpperCase());
    }
    if (query.tradeType) {
      clauses.push("UPPER(trade_type) = ?");
      params.push(query.tradeType.toUpperCase());
    }
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
    const rows = all<BinanceOrderRow>(
      `SELECT * FROM binance_orders
        WHERE ${clauses.join(" AND ")}
        ORDER BY created_at DESC LIMIT ?`,
      ...params,
      limit,
    );
    return rows.map(orderView);
  }

  order(businessId: string, id: string, number: string): OrderView & {
    raw: unknown;
    payInfo: unknown[];
    detail: unknown;
  } {
    this.row(businessId, id);
    const row = one<BinanceOrderRow>(
      "SELECT * FROM binance_orders WHERE account_id = ? AND business_id = ? AND order_number = ?",
      id,
      businessId,
      number,
    );
    if (!row) throw new BinanceError("orden inexistente", "ORDER_NOT_FOUND", 404);
    return {
      ...orderView(row),
      raw: json<unknown>(row.raw, null),
      payInfo: json<unknown[]>(row.pay_info, []),
      detail: json<unknown>(row.detail_json, null),
    };
  }

  findOrder(businessId: string, number: string): { accountId: string; row: BinanceOrderRow } | null {
    const row = one<BinanceOrderRow>(
      "SELECT * FROM binance_orders WHERE business_id = ? AND order_number = ?",
      businessId,
      number,
    );
    return row ? { accountId: row.account_id, row } : null;
  }

  historySummary(businessId: string, id: string): Record<string, unknown> {
    this.row(businessId, id);
    const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const rows = all<{ status: string | null; amount: string | null; asset: string | null }>(
      `SELECT status, amount, asset FROM binance_orders
        WHERE account_id = ? AND business_id = ? AND created_at >= ?`,
      id,
      businessId,
      since,
    );
    const total = rows.length;
    let completed = 0;
    let volume = 0;
    for (const row of rows) {
      const status = (row.status ?? "").toUpperCase();
      if (status.includes("COMPLETED")) {
        completed += 1;
        if ((row.asset ?? "").toUpperCase() === "USDT") volume += Number(row.amount ?? 0) || 0;
      }
    }
    return {
      status: "done",
      summary: {
        days: 30,
        orders: { total, completed },
        volumeUsdt: Number(volume.toFixed(2)),
        completionRate: total ? Number((completed / total).toFixed(4)) : 0,
        completedPerDay: Number((completed / 30).toFixed(2)),
        estimatedHoursSavedPerMonth: Number(((completed * 2.4) / 60).toFixed(1)),
        avgPayTime: null,
        avgReleaseTime: null,
      },
    };
  }

  dashboard(businessId: string, timeZone = "UTC"): Record<string, unknown> {
    let tz = timeZone;
    try {
      new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date());
    } catch {
      tz = "UTC";
    }
    const since = new Date(Date.now() - 14 * 86_400_000).toISOString();
    const rows = all<{
      status: string | null;
      amount: string | null;
      asset: string | null;
      fiat: string | null;
      created_at: string;
    }>(
      `SELECT status, amount, asset, fiat, created_at FROM binance_orders
        WHERE business_id = ? AND created_at >= ?`,
      businessId,
      since,
    );
    const days = new Map<string, { date: string; completed: number; cancelled: number }>();
    for (let offset = 6; offset >= 0; offset -= 1) {
      const date = dayKey(offset, tz);
      days.set(date, { date, completed: 0, cancelled: 0 });
    }
    const previous = new Set<string>();
    for (let offset = 13; offset >= 7; offset -= 1) previous.add(dayKey(offset, tz));

    let completed = 0;
    let cancelled = 0;
    let previousCompleted = 0;
    let volume = 0;
    const fiats = new Map<string, number>();

    for (const row of rows) {
      const date = localDate(row.created_at, tz);
      const status = (row.status ?? "").toUpperCase();
      const isCompleted = status.includes("COMPLETED");
      const isCancelled = status.includes("CANCEL");
      const day = days.get(date);
      if (day) {
        if (isCompleted) {
          day.completed += 1;
          completed += 1;
          if ((row.asset ?? "").toUpperCase() === "USDT") volume += Number(row.amount ?? 0) || 0;
          const fiat = (row.fiat ?? "").toUpperCase();
          if (fiat) fiats.set(fiat, (fiats.get(fiat) ?? 0) + 1);
        } else if (isCancelled) {
          day.cancelled += 1;
          cancelled += 1;
        }
      } else if (previous.has(date) && isCompleted) {
        previousCompleted += 1;
      }
    }

    let topFiat: string | null = null;
    let topCount = 0;
    for (const [fiat, count] of fiats) {
      if (count > topCount) {
        topFiat = fiat;
        topCount = count;
      }
    }

    return {
      days: [...days.values()],
      completed,
      cancelled,
      previousCompleted,
      volumeUsdt: Number(volume.toFixed(2)),
      topFiat,
    };
  }

  setup(businessId: string): Record<string, unknown> {
    const accounts = all<BinanceAccountRow>(
      "SELECT * FROM binance_accounts WHERE business_id = ? AND is_active = 1",
      businessId,
    );
    const binanceDone = accounts.some((row) => {
      const permissions = permissionsOf(row);
      return permissions.canTrade || Boolean(row.last_polled_at && !row.last_error);
    });
    const devices = one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM devices WHERE business_id = ?",
      businessId,
    );
    const bankAccounts = one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM accounts WHERE business_id = ?",
      businessId,
    );
    const integrations = one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM bank_integrations WHERE business_id = ? AND is_active = 1",
      businessId,
    );
    const autoAds = one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM ads WHERE business_id = ? AND auto_price = 1",
      businessId,
    );
    const templates = one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM message_templates WHERE business_id = ? AND enabled = 1",
      businessId,
    );
    const now = nowIso();
    const binanceAt = binanceDone && accounts[0] ? accounts[0].created_at : null;
    const deviceDone = (devices?.n ?? 0) > 0;
    const bankDone = (bankAccounts?.n ?? 0) > 0;
    const integrationDone = (integrations?.n ?? 0) > 0;
    const autoAdDone = (autoAds?.n ?? 0) > 0;
    const templatesDone = (templates?.n ?? 0) > 0;
    const subPasos = [
      { clave: "dispositivo", estado: deviceDone ? "hecho" : "pendiente", alcanzadoEl: deviceDone ? now : null },
      { clave: "cuenta_bancaria", estado: bankDone ? "hecho" : "pendiente", alcanzadoEl: bankDone ? now : null },
      {
        clave: "integracion_bancaria",
        estado: integrationDone ? "hecho" : "pendiente",
        alcanzadoEl: integrationDone ? now : null,
      },
      {
        clave: "anuncio_automatizado",
        estado: autoAdDone ? "hecho" : "pendiente",
        alcanzadoEl: autoAdDone ? now : null,
      },
    ];
    const pagosDone = subPasos.every((step) => step.estado === "hecho");
    const pasos = [
      { clave: "binance", estado: binanceDone ? "hecho" : "pendiente", alcanzadoEl: binanceAt },
      {
        clave: "bot_posicionamiento",
        estado: autoAdDone ? "hecho" : "pendiente",
        alcanzadoEl: autoAdDone ? now : null,
      },
      { clave: "pagos_automaticos", estado: pagosDone ? "hecho" : "pendiente", alcanzadoEl: pagosDone ? now : null, subPasos },
      {
        clave: "mensajes_automaticos",
        estado: templatesDone ? "hecho" : "pendiente",
        alcanzadoEl: templatesDone ? now : null,
      },
    ];
    const hechos = pasos.filter((step) => step.estado === "hecho").length;
    const stuck = pasos.find((step) => step.estado !== "hecho");
    return {
      setup: {
        pasos,
        hechos,
        total: pasos.length,
        trabadoEn: stuck?.clave ?? null,
        trabadoDesde: stuck?.alcanzadoEl ?? now,
      },
    };
  }

  async egress(): Promise<{ ip: string | null; source: string }> {
    if (config.egressIp) return { ip: config.egressIp, source: "config" };
    if (this.egressCache && Date.now() - this.egressCache.at < 10 * 60_000) {
      return { ip: this.egressCache.ip, source: "auto" };
    }
    try {
      const response = await fetch("https://api.ipify.org?format=json", {
        signal: AbortSignal.timeout(5_000),
      });
      const body = (await response.json()) as { ip?: string };
      if (body.ip) {
        this.egressCache = { ip: body.ip, at: Date.now() };
        return { ip: body.ip, source: "auto" };
      }
    } catch {
      return { ip: null, source: "unknown" };
    }
    return { ip: null, source: "unknown" };
  }
}

export const binanceService = new BinanceService();
