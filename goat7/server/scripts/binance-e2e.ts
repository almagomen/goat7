import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const API_KEY = "test-api-key-0001";
const API_SECRET = "test-api-secret-0001";
const MOCK_PORT = Number(process.env.MOCK_PORT ?? 18811);
const MICRO_PORT = Number(process.env.MICRO_PORT ?? 18813);
const BASE = `http://127.0.0.1:${MICRO_PORT}`;
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;

const ORDERS: Record<string, Record<string, unknown>[]> = {
  BUY: [
    {
      orderNumber: "22440000111122226666",
      orderStatus: "TRADING",
      tradeType: "BUY",
      asset: "USDT",
      fiat: "VES",
      amount: "40.00",
      unitPrice: "38.10",
      totalPrice: "1524.00",
      payMethodName: "Pago Movil",
      counterPartNickName: "comprador3",
      commission: "0",
      createTime: Date.now() - 60_000,
    },
    {
      orderNumber: "22440000111122227777",
      orderStatus: "TRADING",
      tradeType: "BUY",
      asset: "USDT",
      fiat: "VES",
      amount: "20.00",
      unitPrice: "38.00",
      totalPrice: "760.00",
      payMethodName: "Pago Movil",
      counterPartNickName: "comprador4",
      commission: "0",
      createTime: Date.now() - 120_000,
    },
    {
      orderNumber: "22440000111122223333",
      orderStatus: "COMPLETED",
      tradeType: "BUY",
      asset: "USDT",
      fiat: "VES",
      amount: "120.50",
      unitPrice: "38.20",
      totalPrice: "4603.10",
      payMethodName: "Pago Movil",
      counterPartNickName: "comprador1",
      commission: "0.12",
      createTime: Date.now() - 3_600_000,
    },
    {
      orderNumber: "22440000111122224444",
      orderStatus: "COMPLETED",
      tradeType: "BUY",
      asset: "USDT",
      fiat: "VES",
      amount: "80.00",
      unitPrice: "38.15",
      totalPrice: "3052.00",
      payMethodName: "Transferencia",
      counterPartNickName: "comprador2",
      commission: "0.08",
      createTime: Date.now() - 7_200_000,
    },
  ],
  SELL: [
    {
      orderNumber: "22440000111122225555",
      orderStatus: "CANCELLED",
      tradeType: "SELL",
      asset: "USDT",
      fiat: "VES",
      amount: "50.00",
      unitPrice: "38.50",
      totalPrice: "1925.00",
      payMethodName: "Pago Movil",
      counterPartNickName: "vendedor1",
      commission: "0",
      createTime: Date.now() - 10_800_000,
    },
  ],
};

let failures = 0;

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

function signedOk(req: IncomingMessage, url: URL): boolean {
  if (req.headers["x-mbx-apikey"] !== API_KEY) return false;
  const signature = url.searchParams.get("signature");
  if (!signature) return false;
  const params = new URLSearchParams(url.searchParams);
  params.delete("signature");
  const expected = createHmac("sha256", API_SECRET).update(params.toString()).digest("hex");
  return signature === expected;
}

function startMock(): Promise<ReturnType<typeof createServer>> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", MOCK);
    if (req.method !== "GET" && req.method !== "POST") {
      mockJson(res, 405, { code: -1000, msg: "method not allowed" });
      return;
    }
    if (!signedOk(req, url)) {
      mockJson(res, 401, { code: -2015, msg: "Invalid API-key, IP, or permissions for action" });
      return;
    }
    if (req.method === "POST" && url.pathname === "/sapi/v1/c2c/orderMatch/getUserOrderDetail") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        let orderNumber = "";
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { adOrderNo?: string };
          orderNumber = String(body.adOrderNo ?? "");
        } catch {
          orderNumber = "";
        }
        const all = [...(ORDERS.BUY ?? []), ...(ORDERS.SELL ?? [])];
        const order = all.find((row) => row.orderNumber === orderNumber);
        if (!order) {
          mockJson(res, 200, { code: "000000", data: null, success: true });
          return;
        }
        mockJson(res, 200, {
          code: "000000",
          message: null,
          success: true,
          data: {
            ...order,
            payMethods: [
              {
                payMethodName: order.payMethodName,
                fields: {
                  phone: "04141234567",
                  document: "V-12345678",
                  bank: "BANCO DE VENEZUELA",
                },
              },
            ],
          },
        });
      });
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
  });
  return new Promise((resolve) => server.listen(MOCK_PORT, "127.0.0.1", () => resolve(server)));
}

async function waitForHealth(timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${BASE}/health`);
      if (response.ok) return true;
    } catch {
      /* still booting */
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

async function request(
  path: string,
  options: { method?: string; token?: string; body?: unknown } = {},
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = {};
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
  return { status: response.status, json };
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "s5-binance-"));
  const mock = await startMock();
  let child: ChildProcess | null = null;
  let childLog = "";

  try {
    child = spawn(process.execPath, ["--experimental-strip-types", "src/index.ts"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        SEED_DEMO: "1",
        PORT: String(MICRO_PORT),
        DB_PATH: join(dir, "e2e.db"),
        BINANCE_BASE_URL: MOCK,
        BINANCE_POLL_MS: "60000",
        P2P_AUTOMATION_MS: "1000",
        P2P_DEBUG: "1",
        ADMIN_TOKEN: "test-admin-token",
        LOG_LEVEL: "warn",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.on("data", (chunk: Buffer) => {
      childLog += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      childLog += chunk.toString();
    });

    const healthy = await waitForHealth();
    ok("micro arriba", healthy);
    if (!healthy) {
      console.log(childLog);
      return;
    }

    const login = await request("/api/v1/auth/login", {
      method: "POST",
      body: { email: "demo@goat7.local", password: "demo1234" },
    });
    ok("login", login.status === 200 && typeof login.json?.token === "string");
    const token = login.json?.token as string;
    if (!token) return;

    const badKey = await request("/api/v1/binance-accounts/connect", {
      method: "POST",
      token,
      body: { name: "mala", apiKey: "wrong-key-0001", apiSecret: "wrong-secret-0001" },
    });
    ok(
      "connect rechaza clave inválida",
      badKey.status === 401 && badKey.json?.error?.code === "BINANCE_AUTH",
      `status=${badKey.status} code=${badKey.json?.error?.code ?? "?"}`,
    );

    const connect = await request("/api/v1/binance-accounts/connect", {
      method: "POST",
      token,
      body: {
        exchange: "BINANCE",
        name: "principal",
        username: "tester",
        currency: "USDT",
        apiKey: API_KEY,
        apiSecret: API_SECRET,
      },
    });
    ok(
      "connect",
      connect.status === 200 && typeof connect.json?.data?.accountId === "string",
      `status=${connect.status}`,
    );
    const accountId = connect.json?.data?.accountId as string;
    if (!accountId) {
      console.log(childLog);
      return;
    }

    const accounts = await request("/api/v1/binance-accounts/user-accounts", { token });
    const account = accounts.json?.data?.[0];
    ok("cuenta listada", accounts.status === 200 && accounts.json?.data?.length === 1);
    ok("permisos ipRestricted", account?.keyPermissions?.ipRestricted === true);
    ok("permisos canTrade", account?.keyPermissions?.canTrade === true);
    ok("permisos sin retiros", account?.keyPermissions?.canWithdraw === false);
    ok("clave cifrada en reposo", typeof account?.apiKey === "undefined" && typeof account?.apiSecret === "undefined");

    const poll = await request(`/api/v1/binance-accounts/${accountId}/poll`, {
      method: "POST",
      token,
      body: {},
    });
    ok("poll", poll.status === 200, `status=${poll.status}`);
    ok("poll limpia error", poll.json?.data?.lastError === null);

    const orders = await request(`/api/v1/binance-accounts/${accountId}/orders?limit=100`, { token });
    ok("órdenes ingeridas", orders.status === 200 && orders.json?.data?.length === 5, `n=${orders.json?.data?.length ?? "?"}`);
    const statuses = (orders.json?.data ?? []).map((row: any) => row.status).sort();
    ok(
      "estados normalizados",
      statuses.join(",") === "CANCELLED,COMPLETED,COMPLETED,TRADING,TRADING",
      statuses.join(","),
    );

    const detail = await request(
      `/api/v1/binance-accounts/${accountId}/orders/22440000111122223333`,
      { token },
    );
    ok("detalle de orden", detail.status === 200 && detail.json?.data?.amount === "120.5");

    const history = await request(`/api/v1/binance-accounts/${accountId}/history-summary`, { token });
    ok(
      "history-summary",
      history.status === 200 &&
        history.json?.summary?.orders?.total === 5 &&
        history.json?.summary?.orders?.completed === 2,
      `total=${history.json?.summary?.orders?.total} completed=${history.json?.summary?.orders?.completed}`,
    );
    ok("volumen USDT", history.json?.summary?.volumeUsdt === 200.5, `vol=${history.json?.summary?.volumeUsdt}`);

    const dashboard = await request("/api/v1/dashboard/home-summary?tz=America%2FCaracas", { token });
    const completed = (dashboard.json?.days ?? []).reduce((sum: number, day: any) => sum + day.completed, 0);
    ok("dashboard cuenta completadas", dashboard.status === 200 && completed === 2, `completed=${completed}`);

    const setup = await request("/api/v1/setup-status", { token });
    const binanceStep = (setup.json?.setup?.pasos ?? []).find((step: any) => step.clave === "binance");
    ok("setup marca binance", binanceStep?.estado === "hecho", `estado=${binanceStep?.estado}`);

    const refresh = await request(`/api/v1/binance-accounts/${accountId}/key-permissions/refresh`, {
      method: "POST",
      token,
      body: {},
    });
    ok("refresh permisos", refresh.status === 200 && refresh.json?.data?.keyPermissions?.canTrade === true);

    const repoll = await request(`/api/v1/binance-accounts/${accountId}/poll`, {
      method: "POST",
      token,
      body: {},
    });
    ok("repoll idempotente", repoll.status === 200);
    const ordersAgain = await request(`/api/v1/binance-accounts/${accountId}/orders?limit=100`, { token });
    ok("sin duplicados", ordersAgain.json?.data?.length === 5, `n=${ordersAgain.json?.data?.length ?? "?"}`);

    const me = await request("/api/v1/users/me", { token });
    const businessId = me.json?.business?.id as string;
    ok("negocio demo", typeof businessId === "string");

    const bank = await request("/admin/accounts", {
      method: "POST",
      token: "test-admin-token",
      body: { businessId, providerCode: "BANCO_DE_VENEZUELA_VE", channel: "WEB", label: "BDV e2e" },
    });
    ok("cuenta bancaria creada", bank.status === 201 && typeof bank.json?.accountRef === "string", `status=${bank.status}`);
    const accountRef = bank.json?.accountRef as string;

    const integration = await request("/api/v1/bank-integrations", {
      method: "POST",
      token,
      body: {
        binanceAccountId: accountId,
        accountRef,
        rail: "PAGO_MOVIL_VE",
        payMethod: "Pago Movil",
        autoPay: false,
        perOrderLimit: "10000",
      },
    });
    ok(
      "integración creada",
      integration.status === 200 && typeof integration.json?.data?.id === "string",
      `status=${integration.status} msg=${integration.json?.error?.message ?? ""}`,
    );
    const integrationId = integration.json?.data?.id as string;

    const hydrated = await request(
      `/api/v1/binance-accounts/${accountId}/orders/22440000111122226666`,
      { token },
    );
    ok(
      "detalle hidrata pay_info",
      hydrated.status === 200 && (hydrated.json?.data?.payInfo ?? []).length === 1,
      `payInfo=${(hydrated.json?.data?.payInfo ?? []).length}`,
    );

    const pay = await request("/api/v1/binance-orders/22440000111122226666/pay", {
      method: "POST",
      token,
      body: { integrationId, destination: {} },
    });
    ok(
      "pago manual inicia ejecución",
      pay.status === 200 && typeof pay.json?.data?.executionId === "string",
      `status=${pay.status} code=${pay.json?.error?.code ?? "ok"}`,
    );

    const paidOrder = await request("/api/v1/binance-orders/22440000111122226666", { token });
    ok(
      "orden queda pagando",
      paidOrder.status === 200 && paidOrder.json?.data?.paymentStatus === "paying",
      `status=${paidOrder.json?.data?.paymentStatus}`,
    );

    const payAgain = await request("/api/v1/binance-orders/22440000111122226666/pay", {
      method: "POST",
      token,
      body: { integrationId, destination: {} },
    });
    ok("pago repetido bloqueado", payAgain.status === 409 && payAgain.json?.error?.code === "ALREADY_PAID");

    const stats = await request("/api/v1/bank-integrations/today-stats", { token });
    ok(
      "stats cuenta pagando",
      stats.status === 200 && stats.json?.data?.paying >= 1,
      `paying=${stats.json?.data?.paying}`,
    );

    const limits = await request(`/api/v1/bank-integrations/limits/${integrationId}`, {
      method: "PUT",
      token,
      body: { dailyLimit: "50000", weeklyLimit: null, perOrderLimit: "10000" },
    });
    ok("límites guardados", limits.status === 200 && limits.json?.data?.dailyLimit === "50000");

    const pause = await request("/api/v1/bank-integrations/pauses", {
      method: "POST",
      token,
      body: { integrationId, reason: "e2e" },
    });
    ok("pausa creada", pause.status === 200 && typeof pause.json?.data?.id === "string");
    const resume = await request(`/api/v1/bank-integrations/pauses/${pause.json?.data?.id}`, {
      method: "DELETE",
      token,
    });
    ok("pausa levantada", resume.status === 200);

    const toggle = await request(`/api/v1/bank-integrations/${integrationId}`, {
      method: "PATCH",
      token,
      body: { autoPay: true },
    });
    ok("auto pago activado", toggle.status === 200 && toggle.json?.data?.autoPay === true);

    let autoPaid = false;
    let autoStatus: unknown = null;
    let autoError: unknown = null;
    for (let attempt = 0; attempt < 40 && !autoPaid; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      const autoOrder = await request("/api/v1/binance-orders/22440000111122227777", { token });
      autoPaid = autoOrder.json?.data?.paymentStatus === "paying";
      autoStatus = autoOrder.json?.data?.paymentStatus ?? null;
      autoError = autoOrder.json?.data?.paymentError ?? null;
    }
    ok("auto pago ejecuta", autoPaid, `status=${autoStatus} error=${autoError}`);

    const deactivate = await request(`/api/v1/binance-accounts/${accountId}`, {
      method: "DELETE",
      token,
    });
    ok("desactivar", deactivate.status === 200);
    const after = await request("/api/v1/binance-accounts/user-accounts", { token });
    ok("cuenta inactiva", after.json?.data?.[0]?.isActive === false);

    const pollInactive = await request(`/api/v1/binance-accounts/${accountId}/poll`, {
      method: "POST",
      token,
      body: {},
    });
    ok("poll de inactiva responde", pollInactive.status === 200 || pollInactive.status === 404);
  } finally {
    if (child) {
      child.kill();
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    await new Promise<void>((resolve) => {
      mock.close(() => resolve());
    });
    rmSync(dir, { recursive: true, force: true });
  }

  console.log(failures === 0 ? "\nPASS binance-e2e" : `\n${failures} fallas`);
  if (failures > 0) console.log(childLog);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
