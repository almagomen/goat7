import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const API_KEY = "chat-api-key-0001";
const API_SECRET = "chat-api-secret-0001";
const BINANCE_PORT = Number(process.env.BINANCE_PORT ?? 18831);
const BRIDGE_PORT = Number(process.env.BRIDGE_PORT ?? 18832);
const MICRO_PORT = Number(process.env.MICRO_PORT ?? 18833);
const BASE = `http://127.0.0.1:${MICRO_PORT}`;
const BINANCE = `http://127.0.0.1:${BINANCE_PORT}`;
const BRIDGE = `http://127.0.0.1:${BRIDGE_PORT}`;

const BUY_PAID = "22440000111122220001";
const BUY_CANCEL = "22440000111122220002";
const BUY_AGENT = "22440000111122220003";
const SELL_RELEASE = "22440000111122220004";

const ORDERS: Record<string, Record<string, unknown>[]> = {
  BUY: [
    {
      orderNumber: BUY_PAID,
      orderStatus: "TRADING",
      tradeType: "BUY",
      asset: "USDT",
      fiat: "VES",
      amount: "30.00",
      unitPrice: "38.00",
      totalPrice: "1140.00",
      payMethodName: "Pago Movil",
      counterPartNickName: "comprador-chat",
      commission: "0",
      createTime: Date.now() - 60_000,
    },
    {
      orderNumber: BUY_CANCEL,
      orderStatus: "TRADING",
      tradeType: "BUY",
      asset: "USDT",
      fiat: "VES",
      amount: "25.00",
      unitPrice: "38.10",
      totalPrice: "952.50",
      payMethodName: "Pago Movil",
      counterPartNickName: "comprador-cancel",
      commission: "0",
      createTime: Date.now() - 120_000,
    },
    {
      orderNumber: BUY_AGENT,
      orderStatus: "TRADING",
      tradeType: "BUY",
      asset: "USDT",
      fiat: "VES",
      amount: "15.00",
      unitPrice: "38.20",
      totalPrice: "573.00",
      payMethodName: "Transferencia",
      counterPartNickName: "comprador-agente",
      commission: "0",
      createTime: Date.now() - 180_000,
    },
  ],
  SELL: [
    {
      orderNumber: SELL_RELEASE,
      orderStatus: "TRADING",
      tradeType: "SELL",
      asset: "USDT",
      fiat: "VES",
      amount: "40.00",
      unitPrice: "38.40",
      totalPrice: "1536.00",
      payMethodName: "Pago Movil",
      counterPartNickName: "vendedor-release",
      commission: "0",
      createTime: Date.now() - 240_000,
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
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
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
        mockJson(res, 200, {
          code: "000000",
          message: null,
          success: true,
          data: order
            ? {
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
        mockJson(res, 200, { code: "success", data: { id: "ext-text-1", content: body.content } });
        return;
      }
      if (url.pathname === "/binance/chat/send-image") {
        mockJson(res, 200, { code: "success", data: { id: "ext-image-1" } });
        return;
      }
      if (url.pathname.endsWith("/mark-as-paid")) {
        mockJson(res, 200, { code: "success", data: { orderNumber: body.orderNumber ?? null } });
        return;
      }
      if (url.pathname.endsWith("/release-asset")) {
        mockJson(res, 200, { code: "success", data: null });
        return;
      }
      if (url.pathname.endsWith("/cancel")) {
        if (url.pathname.includes(BUY_CANCEL)) {
          mockJson(res, 202, { code: "QUEUED", data: null });
          return;
        }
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
      /* still booting */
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
      P2P_AUTOMATION_MS: "1000",
      CHAT_OUTBOX_MS: "250",
      CHAT_MAX_ATTEMPTS: "3",
      AUTO_MESSAGES: "0",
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

async function connectAccount(token: string): Promise<string | null> {
  const connect = await request("/api/v1/binance-accounts/connect", {
    method: "POST",
    token,
    body: {
      exchange: "BINANCE",
      name: "chat-e2e",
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
  const orders = await request(`/api/v1/binance-accounts/${accountId}/orders?limit=100`, { token });
  ok("cuatro órdenes", (orders.json?.data?.length ?? 0) === 4, `n=${orders.json?.data?.length ?? "?"}`);
  return accountId;
}

async function phaseBridge(dbPath: string): Promise<{ token: string; accountId: string } | null> {
  const child = bootMicro(dbPath, {
    CHAT_TRANSPORT: "http",
    CHAT_BRIDGE_URL: BRIDGE,
    CHAT_BRIDGE_TOKEN: "bridge-secret",
    AUTO_RECEIPT: "1",
    AUTO_MARK_PAID: "0",
  });
  try {
    ok("micro arriba (puente)", await waitForHealth());
    const login = await request("/api/v1/auth/login", {
      method: "POST",
      body: { email: "demo@goat7.local", password: "demo1234" },
    });
    ok("login", login.status === 200 && typeof login.json?.token === "string");
    const token = login.json?.token as string;
    if (!token) return null;

    const accountId = await connectAccount(token);
    if (!accountId) return null;

    const send = await request(`/api/v1/chats/threads/${accountId}/${BUY_PAID}/messages`, {
      method: "POST",
      token,
      body: { content: "Hola, ya transferí los bolívares." },
    });
    ok(
      "mensaje en cola",
      send.status === 200 && send.json?.data?.status === "pending",
      `status=${send.json?.data?.status}`,
    );

    const delivered = await waitFor(async () => {
      const call = bridgeCalls.find((item) => item.path === "/binance/chat/send-text");
      return call ?? null;
    });
    ok(
      "puente recibe texto",
      Boolean(delivered) && delivered?.body?.content === "Hola, ya transferí los bolívares.",
      `body=${JSON.stringify(delivered?.body ?? null)}`,
    );
    ok(
      "contrato de texto",
      delivered?.body?.order_number === BUY_PAID &&
        delivered?.body?.account_id === accountId &&
        delivered?.body?.message_type === "TEXT",
    );

    const messages = await request(`/api/v1/chats/threads/${accountId}/${BUY_PAID}/messages`, { token });
    const sent = (messages.json?.data ?? []).find((item: any) => item.content.startsWith("Hola"));
    ok("mensaje marcado enviado", sent?.status === "sent" && sent?.externalId === "ext-text-1");

    const image = await request(`/api/v1/chats/threads/${accountId}/${BUY_PAID}/image`, {
      method: "POST",
      token,
      body: { content: "comprobante", imageBase64: "data:image/png;base64,iVBORw0KGgo=" },
    });
    ok("imagen en cola", image.status === 200 && image.json?.data?.messageType === "IMAGE");
    const imageCall = await waitFor(async () => {
      const call = bridgeCalls.find((item) => item.path === "/binance/chat/send-image");
      return call ?? null;
    });
    ok(
      "puente recibe imagen",
      Boolean(imageCall) &&
        imageCall?.body?.order_number === BUY_PAID &&
        typeof imageCall?.body?.image_data === "string",
    );

    const inbound = await request("/api/v1/chats/inbound", {
      method: "POST",
      headers: { "x-bridge-token": "bridge-secret" },
      body: {
        accountId,
        orderNumber: BUY_PAID,
        content: "Recibido, gracias.",
        externalId: "in-1",
        messageType: "TEXT",
      },
    });
    ok("mensaje entrante", inbound.status === 200 && inbound.json?.data?.isSelf === false);
    const duplicate = await request("/api/v1/chats/inbound", {
      method: "POST",
      headers: { "x-bridge-token": "bridge-secret" },
      body: {
        accountId,
        orderNumber: BUY_PAID,
        content: "Recibido, gracias.",
        externalId: "in-1",
      },
    });
    ok("entrante idempotente", duplicate.status === 200 && duplicate.json?.data === null);
    const threads = await request(`/api/v1/chats/threads?accountId=${accountId}`, { token });
    const thread = (threads.json?.data ?? []).find((item: any) => item.orderNumber === BUY_PAID);
    ok("hilo con no leídos", thread?.unread === 1, `unread=${thread?.unread}`);

    const unread = await request("/api/v1/chats/unread", { token });
    ok("total no leídos", unread.json?.data?.unread === 1, `unread=${unread.json?.data?.unread}`);

    const read = await request(`/api/v1/chats/threads/${accountId}/${BUY_PAID}/read`, {
      method: "POST",
      token,
      body: {},
    });
    ok("hilo marcado leído", read.status === 200);
    const unreadAfter = await request("/api/v1/chats/unread", { token });
    ok("no leídos en cero", unreadAfter.json?.data?.unread === 0);

    const markPaid = await request(`/api/v1/binance-accounts/${accountId}/orders/${BUY_PAID}/mark-as-paid`, {
      method: "POST",
      token,
      body: {},
    });
    ok("marcar pagada", markPaid.status === 200 && markPaid.json?.data?.ok === true, `status=${markPaid.status}`);
    const paid = await request(`/api/v1/binance-orders/${BUY_PAID}`, { token });
    ok("orden pagada", paid.json?.data?.paymentStatus === "paid");
    ok("marca en Binance registrada", Boolean(paid.json?.data?.markedPaidAt));

    const markPaidAgain = await request(`/api/v1/binance-accounts/${accountId}/orders/${BUY_PAID}/mark-as-paid`, {
      method: "POST",
      token,
      body: {},
    });
    ok(
      "marcar pagada no se repite",
      markPaidAgain.status === 409 && markPaidAgain.json?.error?.code === "ORDER_NOT_PAYABLE",
      `status=${markPaidAgain.status} code=${markPaidAgain.json?.error?.code ?? "?"}`,
    );

    const canRelease = await request(`/api/v1/binance-accounts/${accountId}/orders/${SELL_RELEASE}/can-release`, { token });
    ok("puede liberar", canRelease.status === 200 && canRelease.json?.data?.ok === true);
    const release = await request(`/api/v1/binance-accounts/${accountId}/orders/${SELL_RELEASE}/release-asset`, {
      method: "POST",
      token,
      body: {},
    });
    ok("liberar activos", release.status === 200 && release.json?.data?.ok === true, `status=${release.status}`);
    const canReleaseAfter = await request(`/api/v1/binance-accounts/${accountId}/orders/${SELL_RELEASE}/can-release`, { token });
    ok("liberación única", canReleaseAfter.json?.data?.ok === false);
    const releaseAgain = await request(`/api/v1/binance-accounts/${accountId}/orders/${SELL_RELEASE}/release-asset`, {
      method: "POST",
      token,
      body: {},
    });
    ok(
      "liberar no se repite",
      releaseAgain.status === 409 && releaseAgain.json?.error?.code === "ORDER_NOT_RELEASABLE",
      `status=${releaseAgain.status} code=${releaseAgain.json?.error?.code ?? "?"}`,
    );

    const cancel = await request(`/api/v1/binance-accounts/${accountId}/orders/${BUY_CANCEL}/cancel`, {
      method: "POST",
      token,
      body: { orderCancelReasonCode: "CHANGE_MIND" },
    });
    ok("cancelación en cola", cancel.status === 202 && cancel.json?.data?.queued === true, `status=${cancel.status}`);
    const actions = await request("/api/v1/order-actions", { token });
    const action = (actions.json?.data ?? []).find((item: any) => item.orderNumber === BUY_CANCEL);
    ok("acción pendiente", Boolean(action) && action?.action === "cancel", `action=${action?.action}`);
    if (action) {
      const complete = await request(`/api/v1/order-actions/${action.id}/complete`, {
        method: "POST",
        token,
        body: {},
      });
      ok("acción completada", complete.status === 200);
      const cancelled = await request(`/api/v1/binance-orders/${BUY_CANCEL}`, { token });
      ok("orden cancelada", cancelled.json?.data?.status === "CANCELLED", `status=${cancelled.json?.data?.status}`);
    }

    return { token, accountId };
  } finally {
    await stop(child);
  }
}

async function phaseAgent(dbPath: string): Promise<void> {
  const child = bootMicro(dbPath, {
    CHAT_TRANSPORT: "agent",
    CHAT_BRIDGE_URL: "",
    AUTO_RECEIPT: "0",
    AUTO_MARK_PAID: "0",
  });
  try {
    ok("micro arriba (agente)", await waitForHealth());
    const login = await request("/api/v1/auth/login", {
      method: "POST",
      body: { email: "demo@goat7.local", password: "demo1234" },
    });
    const token = login.json?.token as string;
    ok("login agente", login.status === 200 && typeof token === "string");
    if (!token) return;

    const accounts = await request("/api/v1/binance-accounts/user-accounts", { token });
    const accountId = accounts.json?.data?.[0]?.id as string | undefined;
    ok("cuenta persistida", typeof accountId === "string");
    if (!accountId) return;

    const tokens = await request("/api/v1/users/me/agent-tokens", {
      method: "POST",
      token,
      body: { label: "e2e" },
    });
    ok(
      "token de agente",
      tokens.status === 200 && typeof tokens.json?.accessToken === "string",
      `status=${tokens.status}`,
    );
    const agentToken = tokens.json?.accessToken as string;
    if (!agentToken) return;

    const enqueue = await request(`/api/v1/chats/threads/${accountId}/${BUY_AGENT}/messages`, {
      method: "POST",
      token,
      body: { content: "Mensaje para el agente" },
    });
    ok("mensaje encolado", enqueue.status === 200 && enqueue.json?.data?.status === "pending");

    const pending = await request("/api/v1/agent/chat/pending", { token: agentToken });
    const task = (pending.json?.data ?? []).find((item: any) => item.orderNumber === BUY_AGENT);
    ok(
      "agente ve la tarea",
      pending.status === 200 && Boolean(task) && task?.content === "Mensaje para el agente",
      `status=${pending.status}`,
    );
    if (!task) return;

    const result = await request(`/api/v1/agent/chat/${task.outboxId}/result`, {
      method: "POST",
      token: agentToken,
      body: { status: "sent", externalId: "agent-ext-1" },
    });
    ok("agente reporta envío", result.status === 200);
    const messages = await request(`/api/v1/chats/threads/${accountId}/${BUY_AGENT}/messages`, { token });
    const message = (messages.json?.data ?? []).find((item: any) => item.content === "Mensaje para el agente");
    ok("mensaje enviado por agente", message?.status === "sent" && message?.externalId === "agent-ext-1");

    const cancel = await request(`/api/v1/binance-accounts/${accountId}/orders/${BUY_AGENT}/cancel`, {
      method: "POST",
      token,
      body: { orderCancelReasonCode: "OTHER" },
    });
    ok("acción encolada sin puente", cancel.status === 202 && cancel.json?.data?.queued === true);
    const actions = await request("/api/v1/agent/order-actions/pending", { token: agentToken });
    const action = (actions.json?.data ?? []).find((item: any) => item.orderNumber === BUY_AGENT);
    ok("agente ve la acción", Boolean(action) && action?.action === "cancel");
    if (!action) return;
    const actionResult = await request(`/api/v1/agent/order-actions/${action.id}/result`, {
      method: "POST",
      token: agentToken,
      body: { ok: true },
    });
    ok("agente completa la acción", actionResult.status === 200);
    const cancelled = await request(`/api/v1/binance-orders/${BUY_AGENT}`, { token });
    ok("orden cancelada por agente", cancelled.json?.data?.status === "CANCELLED");
  } finally {
    await stop(child);
  }
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "s5-chat-"));
  const dbPath = join(dir, "chat.db");
  const binance = await startBinanceMock();
  const bridge = await startBridge();

  try {
    const session = await phaseBridge(dbPath);
    if (session) await phaseAgent(dbPath);
  } finally {
    await new Promise<void>((resolve) => {
      binance.close(() => resolve());
    });
    await new Promise<void>((resolve) => {
      bridge.close(() => resolve());
    });
    rmSync(dir, { recursive: true, force: true });
  }

  console.log(failures === 0 ? "\nPASS chat-e2e" : `\n${failures} fallas`);
  if (failures > 0) console.log(childLog);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
