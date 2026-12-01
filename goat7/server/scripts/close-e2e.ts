import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import WebSocket from "ws";

const API_KEY = "close-api-key-0001";
const API_SECRET = "close-api-secret-0001";
const BINANCE_PORT = Number(process.env.BINANCE_PORT ?? 18851);
const BRIDGE_PORT = Number(process.env.BRIDGE_PORT ?? 18852);
const MICRO_PORT = Number(process.env.MICRO_PORT ?? 18853);
const BASE = `http://127.0.0.1:${MICRO_PORT}`;
const BINANCE = `http://127.0.0.1:${BINANCE_PORT}`;
const BRIDGE = `http://127.0.0.1:${BRIDGE_PORT}`;
const WS = BASE.replace(/^http/, "ws") + "/device-agent";
const ADMIN = "test-admin-token";
const FP = "CLOSE-E2E-FP";
const BUY_ORDER = "55440000111122220001";
const PROVIDER_PAYMENT_ID = "CLOSE-E2E-0001";

const ORDER = {
  orderNumber: BUY_ORDER,
  orderStatus: "TRADING",
  tradeType: "BUY",
  asset: "USDT",
  fiat: "VES",
  amount: "40.00",
  unitPrice: "38.10",
  totalPrice: "1524.00",
  payMethodName: "Pago Movil",
  counterPartNickName: "comprador-close",
  commission: "0",
  createTime: Date.now() - 60_000,
};

interface BridgeCall {
  path: string;
  body: Record<string, unknown>;
}

let failures = 0;
let childLog = "";
const bridgeCalls: BridgeCall[] = [];
const stepsSeen: string[] = [];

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

function startBinanceMock(): Promise<ReturnType<typeof createServer>> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", BINANCE);
    void (async () => {
      if (!signedOk(req, url)) {
        mockJson(res, 401, { code: -2015, msg: "Invalid API-key, IP, or permissions for action" });
        return;
      }
      if (req.method === "POST" && url.pathname === "/sapi/v1/c2c/orderMatch/getUserOrderDetail") {
        const body = await readJson(req);
        const orderNumber = String(body.adOrderNo ?? body.orderNumber ?? "");
        mockJson(res, 200, {
          code: "000000",
          message: null,
          success: true,
          data:
            orderNumber === BUY_ORDER
              ? {
                  ...ORDER,
                  payMethods: [
                    {
                      payMethodName: ORDER.payMethodName,
                      fields: {
                        phone: "04141234567",
                        document: "V-12345678",
                        bank: "BANCO DE VENEZUELA",
                      },
                    },
                  ],
                }
              : null,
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
        const rows = tradeType === "BUY" && page === 1 ? [ORDER] : [];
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

function startBridge(): Promise<ReturnType<typeof createServer>> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", BRIDGE);
    void (async () => {
      const body = await readJson(req);
      bridgeCalls.push({ path: url.pathname, body });
      if (url.pathname === "/binance/chat/send-text") {
        mockJson(res, 200, { code: "success", data: { id: `ext-${bridgeCalls.length}` } });
        return;
      }
      if (/\/orders\/[^/]+\/(mark-as-paid|release-asset|cancel)$/.test(url.pathname)) {
        mockJson(res, 200, {
          message: "ok",
          code: "success",
          status: 200,
          data: { ok: true },
        });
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

async function waitFor<T>(fn: () => Promise<T | null>, timeoutMs = 15_000): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return null;
}

function bootMicro(dbPath: string): ChildProcess {
  const child = spawn(process.execPath, ["--experimental-strip-types", "src/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      SEED_DEMO: "1",
      PORT: String(MICRO_PORT),
      DB_PATH: dbPath,
      BINANCE_BASE_URL: BINANCE,
      BINANCE_POLL_MS: "60000",
      P2P_AUTOMATION_MS: "1000",
      CHAT_OUTBOX_MS: "150",
      CHAT_MAX_ATTEMPTS: "3",
      CHAT_TRANSPORT: "http",
      CHAT_BRIDGE_URL: BRIDGE,
      CHAT_BRIDGE_TOKEN: "bridge-secret",
      AUTO_RECEIPT: "1",
      AUTO_MARK_PAID: "1",
      AUTO_MESSAGES: "1",
      ADS_AUTOMATION_MS: "60000",
      ADMIN_TOKEN: ADMIN,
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
  return child;
}

async function stop(child: ChildProcess | null): Promise<void> {
  if (!child) return;
  child.kill();
  await new Promise((resolve) => setTimeout(resolve, 400));
}

async function login(): Promise<{ token: string; businessId: string } | null> {
  const response = await request("/api/v1/auth/login", {
    method: "POST",
    body: { email: "demo@goat7.local", password: "demo1234" },
  });
  ok("login", response.status === 200 && typeof response.json?.token === "string");
  const token = response.json?.token as string | undefined;
  const businessId = response.json?.user?.businessId as string | undefined;
  if (!token || !businessId) return null;
  return { token, businessId };
}

function waitEvent(
  ws: WebSocket,
  predicate: (event: string, data: any) => boolean,
  timeoutMs = 20_000,
): Promise<{ event: string; data: any }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMessage);
      reject(new Error("timeout esperando evento"));
    }, timeoutMs);
    function onMessage(raw: WebSocket.RawData) {
      const parsed = JSON.parse(raw.toString()) as { event: string; data: any };
      if (!predicate(parsed.event, parsed.data)) return;
      clearTimeout(timer);
      ws.off("message", onMessage);
      resolve(parsed);
    }
    ws.on("message", onMessage);
  });
}

async function main(): Promise<void> {
  const binance = await startBinanceMock();
  const bridge = await startBridge();
  const dir = mkdtempSync(join(tmpdir(), "s5-close-"));
  const dbPath = join(dir, "close.db");
  const child = bootMicro(dbPath);
  let db: DatabaseSync | null = null;
  let ws: WebSocket | null = null;
  try {
    ok("micro arriba", await waitForHealth());
    const session = await login();
    if (!session) return;

    const connect = await request("/api/v1/binance-accounts/connect", {
      method: "POST",
      token: session.token,
      body: {
        exchange: "BINANCE",
        name: "close-e2e",
        username: "tester",
        currency: "USDT",
        apiKey: API_KEY,
        apiSecret: API_SECRET,
      },
    });
    const accountId = connect.json?.data?.accountId as string | undefined;
    ok("cuenta conectada", connect.status === 200 && Boolean(accountId));
    if (!accountId) return;

    const poll = await request(`/api/v1/binance-accounts/${accountId}/poll`, {
      method: "POST",
      token: session.token,
      body: {},
    });
    ok("orden sincronizada", poll.status === 200);
    const detail = await request(`/api/v1/binance-accounts/${accountId}/orders/${BUY_ORDER}`, {
      token: session.token,
    });
    ok("detalle hidrata pay_info", (detail.json?.data?.payInfo ?? []).length === 1);

    const agentToken = await request("/api/v1/users/me/agent-tokens", {
      method: "POST",
      token: session.token,
      body: { label: "close-e2e" },
    });
    const access = agentToken.json?.accessToken as string | undefined;
    ok("token de agente", agentToken.status === 200 && Boolean(access));
    if (!access) return;

    ws = new WebSocket(WS, {
      headers: {
        "x-agent-token": access,
        "x-agent-version": "v0.0.0-close-e2e",
        "x-agent-install-id": "close-e2e-install",
        "x-agent-build-sha": "e2e",
        "x-agent-built-at": new Date().toISOString(),
        "x-agent-os": "win32",
        "x-agent-id": "close-e2e-agent",
      },
    });
    await new Promise<void>((resolve, reject) => {
      ws?.once("open", resolve);
      ws?.once("error", reject);
    });
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as { event: string; data: any };
      if (msg.event === "message.rejected") {
        console.error("[close-e2e] rechazado:", msg.data.event, msg.data.code, String(msg.data.errors).slice(0, 160));
      }
    });

    const announce = () => {
      ws?.send(
        JSON.stringify({
          event: "devices.announce",
          data: {
            devices: [
              {
                fingerprint: FP,
                online: true,
                packages: ["com.bancodevenezuela.bdvdigital"],
                serial: "close-e2e",
                label: "BDV Close E2E",
                deviceType: "EMULATOR",
              },
            ],
            capabilities: ["payment_2fa"],
          },
        }),
      );
    };

    const firstAccounts = waitEvent(ws, (event) => event === "accounts.available");
    announce();
    await firstAccounts;

    const bank = await request("/admin/accounts", {
      method: "POST",
      token: ADMIN,
      body: { businessId: session.businessId, providerCode: "BANCO_DE_VENEZUELA_VE", deviceFingerprint: FP, channel: "ANDROID" },
    });
    const accountRef = bank.json?.accountRef as string | undefined;
    ok("cuenta bancaria creada", bank.status === 201 && Boolean(accountRef));
    if (!accountRef) return;

    const accountsAgain = waitEvent(
      ws,
      (event, data) => event === "accounts.available" && (data.accounts ?? []).some((a: any) => a.accountRef === accountRef),
    );
    announce();
    await accountsAgain;

    const integration = await request("/api/v1/bank-integrations", {
      method: "POST",
      token: session.token,
      body: {
        binanceAccountId: accountId,
        accountRef,
        rail: "PAGO_MOVIL_VE",
        payMethod: "Pago Movil",
        autoPay: false,
      },
    });
    const integrationId = integration.json?.data?.id as string | undefined;
    ok("integración creada", integration.status === 200 && Boolean(integrationId), integration.json?.error?.message ?? "");
    if (!integrationId) return;

    const handleStep = (data: any) => {
      stepsSeen.push(String(data.special ?? data.kind ?? "step"));
      const base = { executionId: data.executionId, stepId: data.stepId };
      let result: Record<string, unknown> = {
        ...base,
        ok: true,
        reads: { sessionLive: true, formBody: true, debitEmpty: false },
      };
      if (data.special === "confirm") {
        result = { ...base, ok: true, terminalStatus: "completed", providerPaymentId: PROVIDER_PAYMENT_ID };
      } else if (data.special === "receipt") {
        result = { ...base, ok: true, reads: { receiptPng: "CLOSE-E2E" } };
      }
      setTimeout(() => ws?.send(JSON.stringify({ event: "step.result", data: result })), 10);
    };
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as { event: string; data: any };
      if (msg.event !== "step.execute") return;
      handleStep(msg.data);
    });

    db = new DatabaseSync(dbPath);
    const pay = await request(`/api/v1/binance-orders/${BUY_ORDER}/pay`, {
      method: "POST",
      token: session.token,
      body: { integrationId, destination: {} },
    });
    const executionId = pay.json?.data?.executionId as string | undefined;
    ok("pago iniciado", pay.status === 200 && Boolean(executionId), `status=${pay.status} ${pay.json?.error?.code ?? ""}`);

    const paying = await waitFor(async () => {
      const row = db
        ?.prepare("SELECT payment_status, execution_id FROM binance_orders WHERE order_number = ?")
        .get(BUY_ORDER) as { payment_status: string | null; execution_id: string | null } | undefined;
      return row?.payment_status === "paying" ? row : null;
    });
    ok("orden en paying", Boolean(paying));

    const finished = await waitFor(async () => {
      if (!executionId) return null;
      const row = db?.prepare("SELECT status FROM executions WHERE id = ?").get(executionId) as
        | { status: string }
        | undefined;
      return row?.status === "completed" ? row : null;
    }, 30_000);
    ok("ejecución completada", Boolean(finished), `steps=${stepsSeen.join(",")}`);

    const paid = await waitFor(async () => {
      const response = await request(`/api/v1/binance-orders/${BUY_ORDER}`, { token: session.token });
      return response.json?.data?.paymentStatus === "paid" ? response.json.data : null;
    });
    ok("orden pasa a paid por syncExecutions", Boolean(paid), `paymentStatus=${paid?.paymentStatus ?? "?"}`);

    const receipt = await waitFor(async () => {
      return (
        bridgeCalls.find(
          (call) =>
            call.path === "/binance/chat/send-text" &&
            String(call.body.content ?? "").includes("Pago realizado") &&
            String(call.body.content ?? "").includes(PROVIDER_PAYMENT_ID),
        ) ?? null
      );
    });
    ok("comprobante al chat", Boolean(receipt), String(receipt?.body?.content ?? "").slice(0, 80));

    const autoMessage = await waitFor(async () => {
      return (
        bridgeCalls.find(
          (call) =>
            call.path === "/binance/chat/send-text" &&
            String(call.body.content ?? "").includes("Ya realizamos el pago"),
        ) ?? null
      );
    });
    ok("mensaje ORDER_PAID_BUY", Boolean(autoMessage));

    const markPaid = await waitFor(async () => {
      return bridgeCalls.find((call) => /\/orders\/[^/]+\/mark-as-paid$/.test(call.path)) ?? null;
    });
    ok("mark-as-paid automático al puente", Boolean(markPaid), `path=${markPaid?.path}`);

    const marked = await waitFor(async () => {
      const response = await request(`/api/v1/binance-orders/${BUY_ORDER}`, { token: session.token });
      return response.json?.data?.markedPaidAt ? response.json.data : null;
    });
    ok(
      "orden marcada como pagada en Binance",
      Boolean(marked) && marked?.paymentStatus === "paid",
      `markedPaidAt=${marked?.markedPaidAt ?? "?"}`,
    );

    const queued = db
      .prepare("SELECT COUNT(*) AS n FROM order_actions WHERE order_number = ? AND action = 'mark_paid' AND status = 'queued'")
      .get(BUY_ORDER) as { n: number };
    ok("sin acción pendiente duplicada", queued.n === 0, `n=${queued.n}`);
  } finally {
    ws?.close();
    db?.close();
    await stop(child);
    await new Promise((resolve) => bridge.close(resolve));
    await new Promise((resolve) => binance.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
  if (failures) {
    console.log(`\nFAIL close-e2e (${failures})`);
    if (childLog) console.log(childLog.slice(-4_000));
    process.exit(1);
  }
  console.log("\nPASS close-e2e");
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
