import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const API_KEY = "ads-api-key-0001";
const API_SECRET = "ads-api-secret-0001";
const BINANCE_PORT = Number(process.env.BINANCE_PORT ?? 18841);
const BRIDGE_PORT = Number(process.env.BRIDGE_PORT ?? 18842);
const MICRO_PORT = Number(process.env.MICRO_PORT ?? 18843);
const BASE = `http://127.0.0.1:${MICRO_PORT}`;
const BINANCE = `http://127.0.0.1:${BINANCE_PORT}`;
const BRIDGE = `http://127.0.0.1:${BRIDGE_PORT}`;

const BUY_DONE = "33440000111122220001";
const SELL_DONE = "33440000111122220002";
const BUY_NEW = "33440000111122220003";

const ORDERS: Record<string, Record<string, unknown>[]> = {
  BUY: [
    {
      orderNumber: BUY_DONE,
      orderStatus: "COMPLETED",
      tradeType: "BUY",
      asset: "USDT",
      fiat: "VES",
      amount: "100.00",
      unitPrice: "40.00",
      totalPrice: "4000.00",
      payMethodName: "Pago Movil",
      counterPartNickName: "cliente-uno",
      commission: "0.10",
      createTime: Date.now() - 3_600_000,
    },
  ],
  SELL: [
    {
      orderNumber: SELL_DONE,
      orderStatus: "COMPLETED",
      tradeType: "SELL",
      asset: "USDT",
      fiat: "VES",
      amount: "50.00",
      unitPrice: "40.50",
      totalPrice: "2025.00",
      payMethodName: "Transferencia",
      counterPartNickName: "cliente-dos",
      commission: "0.05",
      createTime: Date.now() - 7_200_000,
    },
  ],
};

interface BridgeCall {
  path: string;
  body: Record<string, unknown>;
}

let failures = 0;
let childLog = "";
const bridgeCalls: BridgeCall[] = [];
const sapiCalls: BridgeCall[] = [];

function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    console.log(`PASS ${name}${detail ? ` — ${detail}` : ""}`);
  } else {
    failures += 1;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function mockJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function signedOk(req: IncomingMessage, url: URL): boolean {
  if (req.headers["x-mbx-apikey"] !== API_KEY) return false;
  const signature = url.searchParams.get("signature");
  if (!signature) return false;
  const params = new URLSearchParams(url.searchParams);
  params.delete("signature");
  const expected = createHmac("sha256", API_SECRET).update(params.toString()).digest("hex");
  return signature === expected;
}

function startBinanceMock(): Promise<Server> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", BINANCE);
    void (async () => {
      if (!signedOk(req, url)) {
        mockJson(res, 401, { code: -2015, msg: "Invalid API-key, IP, or permissions for action" });
        return;
      }
      if (req.method === "POST" && url.pathname === "/sapi/v1/c2c/orderMatch/getUserOrderDetail") {
        const body = await readJson(req);
        const orderNumber = String(body.orderNumber ?? body.adOrderNo ?? "");
        const all = [...(ORDERS.BUY ?? []), ...(ORDERS.SELL ?? [])];
        const order = all.find((row) => row.orderNumber === orderNumber);
        mockJson(res, 200, { code: "000000", success: true, data: order ?? null });
        return;
      }
      if (req.method === "POST" && url.pathname.startsWith("/sapi/v1/c2c/agent/ads/")) {
        const body = await readJson(req);
        sapiCalls.push({ path: url.pathname, body });
        if (url.pathname === "/sapi/v1/c2c/agent/ads/listWithPagination") {
          mockJson(res, 200, {
            code: "000000",
            success: true,
            data: [
              {
                advNo: "ADV-SAPI-1",
                tradeType: "SELL",
                asset: "USDT",
                fiatUnit: "VES",
                price: "40.50",
                minSingleTransAmount: "10",
                maxSingleTransAmount: "500",
                surplusAmount: "250",
                advStatus: 1,
                tradeMethods: [{ identifier: "PAGO_MOVIL", tradeMethodName: "Pago Movil" }],
              },
            ],
            total: 1,
          });
          return;
        }
        if (url.pathname === "/sapi/v1/c2c/agent/ads/getDetailByNo") {
          mockJson(res, 200, {
            code: "000000",
            success: true,
            data: {
              advNo: "ADV-SAPI-NEW",
              classify: "mass",
              tradeType: "SELL",
              asset: "USDT",
              fiatUnit: "VES",
              advStatus: 1,
              priceType: 1,
              price: "41.00",
              initAmount: "300",
              surplusAmount: "300",
              maxSingleTransAmount: "500",
              minSingleTransAmount: "10",
              payTimeLimit: 15,
              remarks: "ads-sapi",
              buyerKycLimit: 0,
              tradeMethods: [{ identifier: "PAGO_MOVIL", tradeMethodName: "Pago Movil" }],
            },
          });
          return;
        }
        if (url.pathname === "/sapi/v1/c2c/agent/ads/post") {
          mockJson(res, 200, { code: "000000", success: true, data: "ADV-SAPI-NEW" });
          return;
        }
        if (url.pathname === "/sapi/v1/c2c/agent/ads/updateStatus") {
          mockJson(res, 200, { code: "000000", success: true, data: { status: true, failList: [] } });
          return;
        }
        if (url.pathname === "/sapi/v1/c2c/agent/ads/update") {
          mockJson(res, 200, { code: "000000", success: true, data: true });
          return;
        }
        if (url.pathname === "/sapi/v1/c2c/agent/ads/listAllTradeMethods") {
          mockJson(res, 200, {
            code: "000000",
            success: true,
            data: [{ identifier: "PAGO_MOVIL", tradeMethodName: "Pago Movil" }],
          });
          return;
        }
        mockJson(res, 404, { code: "-1000", message: "ruta agent sapi desconocida" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/sapi/v1/c2c/agent/ads/getPayMethodByUserId") {
        mockJson(res, 200, {
          code: "000000",
          success: true,
          data: [{ payId: 77, identifier: "PAGO_MOVIL", tradeMethodName: "Pago Movil" }],
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/sapi/v1/c2c/agent/ads/getAvailableAdsCategory") {
        mockJson(res, 200, { code: "000000", success: true, data: { advClassifies: ["mass"] } });
        return;
      }
      if (req.method !== "GET") {
        mockJson(res, 405, { code: -1000, msg: "method not allowed" });
        return;
      }
      if (url.pathname === "/sapi/v1/account/apiRestrictions") {
        mockJson(res, 200, {
          ipRestrict: true,
          createTime: Date.now() - 86_400_000,
          enableWithdrawals: false,
          enableReading: true,
          enableSpotAndMarginTrading: true,
          tradingAuthorityExpirationTime: 0,
        });
        return;
      }
      if (url.pathname === "/sapi/v1/c2c/orderMatch/listUserOrderHistory") {
        const tradeType = url.searchParams.get("tradeType") ?? "";
        const page = Number(url.searchParams.get("page") ?? "1");
        const rows = page === 1 ? ORDERS[tradeType] ?? [] : [];
        mockJson(res, 200, {
          code: "000000",
          message: "success",
          data: rows,
          total: rows.length,
          success: true,
        });
        return;
      }
      mockJson(res, 404, { code: -1121, msg: "invalid symbol" });
    })().catch((error) => {
      mockJson(res, 500, { code: -1000, msg: String(error) });
    });
  });
  return new Promise((resolve) => server.listen(BINANCE_PORT, "127.0.0.1", () => resolve(server)));
}

function startBridge(): Promise<Server> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", BRIDGE);
    void (async () => {
      const body = await readJson(req);
      bridgeCalls.push({ path: url.pathname, body });

      if (url.pathname === "/binance/chat/send-text") {
        mockJson(res, 200, { code: "success", data: { id: `ext-${bridgeCalls.length}` } });
        return;
      }
      if (/\/binance-accounts\/[^/]+\/ads\/list$/.test(url.pathname)) {
        mockJson(res, 200, {
          message: "ok",
          code: "success",
          status: 200,
          data: {
            ads: {
              code: "000000",
              success: true,
              total: 2,
              data: [
                {
                  advNo: "ADV-EXIST-1",
                  tradeType: "SELL",
                  asset: "USDT",
                  fiat: "VES",
                  price: "40.10",
                  minSingleTransAmount: "10",
                  maxSingleTransAmount: "500",
                  surplusAmount: "300",
                  tradeMethods: [{ tradeMethodName: "Pago Movil" }],
                  advStatus: 1,
                },
                {
                  advNo: "ADV-EXIST-2",
                  tradeType: "BUY",
                  asset: "USDT",
                  fiat: "VES",
                  price: "39.80",
                  minSingleTransAmount: "20",
                  maxSingleTransAmount: "400",
                  surplusAmount: "200",
                  tradeMethods: [{ tradeMethodName: "Transferencia" }],
                  advStatus: 2,
                },
              ],
            },
            pendingOrders: { total: 0, orders: [] },
          },
        });
        return;
      }
      if (/\/binance-accounts\/[^/]+\/ads$/.test(url.pathname)) {
        mockJson(res, 200, { code: "success", data: { advNo: "ADV-NEW-1", id: "ADV-NEW-1" } });
        return;
      }
      if (/\/binance-accounts\/[^/]+\/ads\/[^/]+\/price$/.test(url.pathname)) {
        mockJson(res, 200, { code: "success", data: { price: body.price ?? null } });
        return;
      }
      if (/\/binance-accounts\/[^/]+\/ads\/[^/]+\/(pause|resume)$/.test(url.pathname)) {
        mockJson(res, 200, { code: "success", data: null });
        return;
      }
      mockJson(res, 404, { code: "NOT_FOUND", message: "ruta de puente desconocida" });
    })().catch((error) => {
      mockJson(res, 500, { code: "BRIDGE", message: String(error) });
    });
  });
  return new Promise((resolve) => server.listen(BRIDGE_PORT, "127.0.0.1", () => resolve(server)));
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

async function request(
  path: string,
  options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; json: any; text: string }> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${BASE}${path}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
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

async function waitFor<T>(fn: () => Promise<T | null>, timeoutMs = 8_000): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return null;
}

function bootMicro(dbPath: string, extra: Record<string, string>): ChildProcess {
  const child = spawn(process.execPath, ["--experimental-strip-types", "src/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      SEED_DEMO: "1",
      PORT: String(MICRO_PORT),
      DB_PATH: dbPath,
      BINANCE_BASE_URL: BINANCE,
      BINANCE_POLL_MS: "60000",
      P2P_AUTOMATION_MS: "60000",
      CHAT_OUTBOX_MS: "250",
      CHAT_MAX_ATTEMPTS: "3",
      ADS_AUTOMATION_MS: "500",
      ADS_PRICE_COOLDOWN_MS: "0",
      AUTO_MESSAGES: "1",
      TRIAL_PLAN_CODE: "pro",
      ADMIN_TOKEN: "test-admin-token",
      LOG_LEVEL: "warn",
      ...extra,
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

async function login(): Promise<string | null> {
  const response = await request("/api/v1/auth/login", {
    method: "POST",
    body: { email: "demo@goat7.local", password: "demo1234" },
  });
  ok("login", response.status === 200 && typeof response.json?.token === "string");
  return (response.json?.token as string | undefined) ?? null;
}

async function connectAccount(token: string): Promise<string | null> {
  const connect = await request("/api/v1/binance-accounts/connect", {
    method: "POST",
    token,
    body: {
      exchange: "BINANCE",
      name: "ads-e2e",
      username: "tester",
      currency: "USDT",
      apiKey: API_KEY,
      apiSecret: API_SECRET,
    },
  });
  ok("cuenta conectada", connect.status === 200 && typeof connect.json?.data?.accountId === "string");
  const accountId = (connect.json?.data?.accountId as string | undefined) ?? null;
  if (!accountId) return null;
  const poll = await request(`/api/v1/binance-accounts/${accountId}/poll`, {
    method: "POST",
    token,
    body: {},
  });
  ok("órdenes sincronizadas", poll.status === 200, `status=${poll.status}`);
  return accountId;
}

async function phaseBridge(dbPath: string): Promise<void> {
  const child = bootMicro(dbPath, {
    CHAT_TRANSPORT: "http",
    CHAT_BRIDGE_URL: BRIDGE,
    CHAT_BRIDGE_TOKEN: "bridge-secret",
  });
  try {
    ok("micro arriba (puente)", await waitForHealth());
    const token = await login();
    if (!token) return;
    const accountId = await connectAccount(token);
    if (!accountId) return;

    const autoCall = await waitFor(async () => {
      return bridgeCalls.find((item) => item.path === "/binance/chat/send-text") ?? null;
    });
    ok("mensaje automático de orden nueva", Boolean(autoCall), `content=${String(autoCall?.body?.content ?? "").slice(0, 40)}`);

    const sync = await request(`/api/v1/binance-accounts/${accountId}/ads/list`, {
      method: "POST",
      token,
      body: { page: 1, rows: 100 },
    });
    ok(
      "sincroniza anuncios",
      sync.status === 200 && sync.json?.data?.source === "bridge" && sync.json?.data?.ads?.length === 2,
      `source=${sync.json?.data?.source} n=${sync.json?.data?.ads?.length}`,
    );
    const existing = (sync.json?.data?.ads ?? []) as Array<Record<string, unknown>>;
    ok("estado de anuncio pausado", existing.some((ad) => ad.status === "paused"));
    ok("métodos de pago normalizados", existing.some((ad) => Array.isArray(ad.payMethods) && ad.payMethods.includes("Pago Movil")));

    const create = await request("/api/v1/ads", {
      method: "POST",
      token,
      body: {
        accountId,
        tradeType: "SELL",
        asset: "USDT",
        fiat: "VES",
        price: "41.00",
        minAmount: "10",
        maxAmount: "500",
        payMethods: ["Pago Movil", "Transferencia"],
        autoPrice: false,
      },
    });
    const adId = create.json?.data?.id as string | undefined;
    ok("anuncio local creado", create.status === 200 && Boolean(adId), `status=${create.status}`);
    if (!adId) return;

    const publishCall = await waitFor(async () => {
      return bridgeCalls.find((item) => /\/ads$/.test(item.path) && item.path.includes(accountId)) ?? null;
    });
    ok("publicación al puente", Boolean(publishCall), `path=${publishCall?.path}`);
    const published = await waitFor(async () => {
      const response = await request(`/api/v1/ads/${adId}`, { token });
      return response.json?.data?.status === "active" ? response.json.data : null;
    });
    ok("anuncio activo con advNo", published?.advNo === "ADV-NEW-1", `advNo=${published?.advNo}`);

    const pause = await request(`/api/v1/ads/${adId}/pause`, { method: "POST", token, body: {} });
    ok("pausa local", pause.status === 200 && pause.json?.data?.status === "paused");
    const pauseCall = await waitFor(async () => {
      return bridgeCalls.find((item) => item.path.endsWith(`/${adId}/pause`) || /\/ads\/ADV-NEW-1\/pause$/.test(item.path)) ?? null;
    });
    ok("pausa al puente", Boolean(pauseCall), `path=${pauseCall?.path}`);

    const resume = await request(`/api/v1/ads/${adId}/resume`, { method: "POST", token, body: {} });
    ok("reactivación local", resume.status === 200 && resume.json?.data?.status === "active");

    const price = await request(`/api/v1/ads/${adId}/price`, {
      method: "POST",
      token,
      body: { price: "41.25" },
    });
    ok("precio actualizado", price.status === 200 && price.json?.data?.price === "41.25");
    const priceCall = await waitFor(async () => {
      return bridgeCalls.find((item) => /\/ads\/ADV-NEW-1\/price$/.test(item.path)) ?? null;
    });
    ok("precio al puente", Boolean(priceCall) && Number(priceCall?.body?.price) === 41.25);

    const ref = await request("/api/v1/price-refs/USDT/VES", {
      method: "PUT",
      token,
      body: { price: 40 },
    });
    ok("referencia manual", ref.status === 200);
    const autoAd = await request("/api/v1/ads", {
      method: "POST",
      token,
      body: {
        accountId,
        tradeType: "SELL",
        asset: "USDT",
        fiat: "VES",
        price: "40.00",
        autoPrice: true,
        marginPct: 10,
        priceFloor: "39",
        priceCeiling: "45",
      },
    });
    const autoId = autoAd.json?.data?.id as string | undefined;
    ok("anuncio con auto precio", autoAd.status === 200 && Boolean(autoId));
    const repriced = await waitFor(async () => {
      if (!autoId) return null;
      const response = await request(`/api/v1/ads/${autoId}`, { token });
      return Number(response.json?.data?.price) === 44 ? response.json.data : null;
    });
    ok("reprecio por margen", Boolean(repriced), `price=${repriced?.price ?? "?"}`);

    const templates = await request(`/api/v1/message-templates/accounts/${accountId}`, { token });
    ok(
      "ocho plantillas",
      templates.status === 200 && (templates.json?.events?.length ?? 0) === 8,
      `n=${templates.json?.events?.length}`,
    );
    const saveTemplate = await request(
      `/api/v1/message-templates/accounts/${accountId}/events/ORDER_NEW_BUY`,
      {
        method: "PUT",
        token,
        body: { body: "Hola {counterparty}, orden {orderNumber} por {fiatAmount} {fiat}.", enabled: true },
      },
    );
    ok("plantilla guardada", saveTemplate.status === 200 && saveTemplate.json?.data?.enabled === true);

    ORDERS.BUY.push({
      orderNumber: BUY_NEW,
      orderStatus: "TRADING",
      tradeType: "BUY",
      asset: "USDT",
      fiat: "VES",
      amount: "12.00",
      unitPrice: "40.20",
      totalPrice: "482.40",
      payMethodName: "Pago Movil",
      counterPartNickName: "cliente-nuevo",
      commission: "0",
      createTime: Date.now(),
    });
    await request(`/api/v1/binance-accounts/${accountId}/poll`, { method: "POST", token, body: {} });
    const custom = await waitFor(async () => {
      return bridgeCalls.find(
        (item) =>
          item.path === "/binance/chat/send-text" &&
          String(item.body?.content ?? "").includes("cliente-nuevo"),
      ) ?? null;
    });
    ok(
      "plantilla renderiza variables",
      Boolean(custom) && String(custom?.body?.content).includes(BUY_NEW),
      `content=${String(custom?.body?.content ?? "")}`,
    );

    const analytics = await request("/api/v1/dashboard/analytics?days=30&includeCharts=true", { token });
    const summary = analytics.json?.data?.summary;
    ok(
      "analítica de órdenes",
      analytics.status === 200 && summary?.completedOrders === 2 && summary?.totalOrders >= 2,
      `completed=${summary?.completedOrders} total=${summary?.totalOrders}`,
    );
    ok(
      "clientes agregados",
      (analytics.json?.data?.clients?.totalClients ?? 0) >= 2,
      `clients=${analytics.json?.data?.clients?.totalClients}`,
    );
    const clients = await request("/api/v1/clients?days=90", { token });
    ok("lista de clientes", clients.status === 200 && Array.isArray(clients.json?.data) && clients.json.data.length >= 2);

    const refresh = await request("/api/v1/price-refs/refresh", {
      method: "POST",
      token,
      body: { days: 7 },
    });
    const refs = (refresh.json?.data ?? []) as Array<Record<string, unknown>>;
    ok(
      "referencia desde órdenes",
      refresh.status === 200 && refs.some((item) => item.source === "orders"),
      `n=${refs.length}`,
    );
  } finally {
    await stop(child);
  }
}

async function phaseAgent(dbPath: string): Promise<void> {
  const child = bootMicro(dbPath, {
    CHAT_BRIDGE_URL: "",
    ADS_AUTOMATION_MS: "60000",
  });
  try {
    ok("micro arriba (agente)", await waitForHealth());
    const token = await login();
    if (!token) return;
    const accountId = await connectAccount(token);
    if (!accountId) return;

    const create = await request("/api/v1/ads", {
      method: "POST",
      token,
      body: {
        accountId,
        tradeType: "SELL",
        asset: "USDT",
        fiat: "VES",
        price: "42.00",
        payMethods: ["Pago Movil"],
      },
    });
    const adId = create.json?.data?.id as string | undefined;
    ok("anuncio encolado sin puente", create.status === 200 && Boolean(adId));

    const agentToken = await request("/api/v1/users/me/agent-tokens", {
      method: "POST",
      token,
      body: { label: "ads-e2e" },
    });
    const accessToken = agentToken.json?.accessToken as string | undefined;
    ok("token de agente", agentToken.status === 200 && Boolean(accessToken));
    if (!accessToken) return;

    const pending = await request("/api/v1/agent/ad-actions/pending", {
      token: accessToken,
    });
    const task = (pending.json?.data ?? [])[0] as Record<string, unknown> | undefined;
    ok("agente ve la acción", pending.status === 200 && task?.action === "publish", `action=${task?.action}`);
    if (!task) return;

    const result = await request(`/api/v1/agent/ad-actions/${task.id}/result`, {
      method: "POST",
      token: accessToken,
      body: { status: "done", advNo: "ADV-AGENT-1", externalId: "ADV-AGENT-1" },
    });
    ok("agente reporta publicación", result.status === 200);

    const ad = await request(`/api/v1/ads/${adId}`, { token });
    ok(
      "anuncio activo por agente",
      ad.json?.data?.status === "active" && ad.json?.data?.advNo === "ADV-AGENT-1",
      `status=${ad.json?.data?.status} advNo=${ad.json?.data?.advNo}`,
    );
  } finally {
    await stop(child);
  }
}

async function phaseDirect(dbPath: string): Promise<void> {
  const child = bootMicro(dbPath, {
    CHAT_BRIDGE_URL: "",
    BINANCE_AGENT_SAPI: "1",
    ADS_AUTOMATION_MS: "500",
  });
  try {
    ok("micro arriba (agent sapi)", await waitForHealth());
    const token = await login();
    if (!token) return;
    const accountId = await connectAccount(token);
    if (!accountId) return;

    const list = await request(`/api/v1/binance-accounts/${accountId}/ads/list`, {
      method: "POST",
      token,
      body: { page: 1, rows: 50 },
    });
    ok(
      "lista por Agent SAPI",
      list.status === 200 &&
        list.json?.data?.source === "agent-sapi" &&
        (list.json?.data?.ads ?? []).some((ad: Record<string, unknown>) => ad.advNo === "ADV-SAPI-1"),
      `source=${list.json?.data?.source}`,
    );

    const create = await request("/api/v1/ads", {
      method: "POST",
      token,
      body: {
        accountId,
        tradeType: "SELL",
        asset: "USDT",
        fiat: "VES",
        price: "41.00",
        minAmount: "10",
        maxAmount: "500",
        totalAmount: "300",
        payMethods: ["Pago Movil"],
      },
    });
    const adId = create.json?.data?.id as string | undefined;
    ok("anuncio creado para Agent SAPI", create.status === 200 && Boolean(adId));
    if (!adId) return;

    const published = await waitFor(async () => {
      const response = await request(`/api/v1/ads/${adId}`, { token });
      return response.json?.data?.status === "active" ? response.json.data : null;
    }, 15_000);
    ok(
      "publicado por Agent SAPI",
      published?.advNo === "ADV-SAPI-NEW",
      `advNo=${published?.advNo ?? "?"}`,
    );
    const postCall = sapiCalls.find((call) => call.path === "/sapi/v1/c2c/agent/ads/post");
    const methods = Array.isArray(postCall?.body.tradeMethods)
      ? (postCall?.body.tradeMethods as Array<Record<string, unknown>>)
      : [];
    ok(
      "post con payId y tradeType",
      methods[0]?.payId === 77 && postCall?.body.tradeType === "1" && postCall?.body.initAmount === "300",
      `payId=${String(methods[0]?.payId)}`,
    );

    const pause = await request(`/api/v1/ads/${adId}/pause`, { method: "POST", token, body: {} });
    ok("pausa local", pause.status === 200 && pause.json?.data?.status === "paused");
    const paused = await waitFor(async () => {
      return sapiCalls.find((call) => call.path.endsWith("/ads/updateStatus") && call.body.advStatus === 3) ?? null;
    }, 12_000);
    ok("pausa por Agent SAPI", Boolean(paused));

    const resume = await request(`/api/v1/ads/${adId}/resume`, { method: "POST", token, body: {} });
    ok("reactivación local", resume.status === 200 && resume.json?.data?.status === "active");
    const resumed = await waitFor(async () => {
      return sapiCalls.find((call) => call.path.endsWith("/ads/updateStatus") && call.body.advStatus === 1) ?? null;
    }, 12_000);
    ok("reactivación por Agent SAPI", Boolean(resumed));

    const price = await request(`/api/v1/ads/${adId}/price`, {
      method: "POST",
      token,
      body: { price: "41.25" },
    });
    ok("precio local", price.status === 200 && price.json?.data?.price === "41.25");
    const updated = await waitFor(async () => {
      return (
        sapiCalls.find(
          (call) =>
            call.path.endsWith("/ads/update") &&
            call.body.advNo === "ADV-SAPI-NEW" &&
            call.body.price === "41.25",
        ) ?? null
      );
    }, 12_000);
    ok(
      "update completo con precio",
      Boolean(updated) &&
        updated?.body.maxSingleTransAmount === "500" &&
        Array.isArray(updated?.body.tradeMethods),
      `max=${String(updated?.body.maxSingleTransAmount)}`,
    );
  } finally {
    await stop(child);
  }
}

async function main(): Promise<void> {
  const binance = await startBinanceMock();
  const bridge = await startBridge();
  const dir = mkdtempSync(join(tmpdir(), "s5-ads-"));
  try {
    await phaseBridge(join(dir, "bridge.db"));
    await phaseAgent(join(dir, "agent.db"));
    await phaseDirect(join(dir, "direct.db"));
  } finally {
    await new Promise((resolve) => bridge.close(resolve));
    await new Promise((resolve) => binance.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
  if (failures) {
    console.log(`\nFAIL ads-e2e (${failures})`);
    if (childLog) console.log(childLog.slice(-4_000));
    process.exit(1);
  }
  console.log("\nPASS ads-e2e");
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
