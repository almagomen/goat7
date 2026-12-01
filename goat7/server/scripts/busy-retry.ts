/**
 * `DeviceBusy`: el micro no quema el pago, lo reencola con espera y lo reintenta.
 *
 * Corre contra un micro con:
 *   SEED_DEMO=1 PORT=8799 BUSY_RETRY_MS=700 BUSY_RETRY_MAX=5 QUEUE_SWEEP_MS=200
 *
 * Uso:
 *   node --experimental-strip-types scripts/busy-retry.ts
 */

import WebSocket from "ws";

const BASE = process.env.BUSY_BASE ?? "http://127.0.0.1:8799";
const WS = BASE.replace(/^http/, "ws") + "/device-agent";
const ADMIN = process.env.BUSY_ADMIN ?? "dev-admin-token";
const EMAIL = process.env.BUSY_EMAIL ?? "demo@goat7.local";
const PASSWORD = process.env.BUSY_PASSWORD ?? "demo1234";
const RETRY_MS = Number(process.env.BUSY_RETRY_MS ?? "700");
const FP = `BUSY-FP-${Date.now()}`;

const log = (...parts: unknown[]) => console.log("[busy]", ...parts);

async function post(path: string, body: unknown, token?: string) {
  const res = await fetch(BASE + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

function waitFor(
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
  const login = await post("/api/v1/auth/login", { email: EMAIL, password: PASSWORD });
  if (login.status !== 200) throw new Error(`login ${login.status}`);
  const session = login.json.token as string;
  const issued = await post("/api/v1/users/me/agent-tokens", { label: "busy-retry" }, session);
  if (issued.status !== 200) throw new Error(`tokens ${issued.status}`);
  const access = issued.json.accessToken as string;

  const ws = new WebSocket(WS, {
    headers: {
      "x-agent-token": access,
      "x-agent-version": "v0.0.0-busy",
      "x-agent-install-id": "busy-install",
      "x-agent-build-sha": "busy",
      "x-agent-built-at": new Date().toISOString(),
      "x-agent-os": "win32",
      "x-agent-id": "busy-agent",
    },
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });

  const accounts = waitFor(ws, (event) => event === "accounts.available");
  ws.send(
    JSON.stringify({
      event: "devices.announce",
      data: {
        devices: [
          {
            fingerprint: FP,
            online: true,
            packages: ["com.bancamiga"],
            serial: "emulator-5554",
            label: "Busy Phone",
            deviceType: "EMULATOR",
          },
        ],
        capabilities: ["payment_2fa", "browser"],
      },
    }),
  );
  await accounts;

  const businessId = (login.json.user as Record<string, unknown>).businessId as string;
  const created = await post(
    "/admin/accounts",
    { businessId, providerCode: "BANCAMIGA", deviceFingerprint: FP, channel: "ANDROID" },
    ADMIN,
  );
  if (created.status !== 201) throw new Error(`account ${created.status} ${JSON.stringify(created.json)}`);
  const accountRef = created.json.accountRef as string;
  log("cuenta", accountRef);

  const finished = waitFor(ws, (event) => event === "execution.finished", 30_000);
  let loginAttempts = 0;
  let busyAt = 0;
  let retryAt = 0;
  let finishedCount = 0;

  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString()) as { event: string; data: any };
    if (msg.event === "execution.finished") finishedCount += 1;
    if (msg.event !== "step.execute") return;
    const { executionId, stepId, special } = msg.data as {
      executionId: string;
      stepId: string;
      special?: string;
    };
    if (!special) {
      ws.send(
        JSON.stringify({
          event: "step.result",
          data: { executionId, stepId, ok: true, reads: {} },
        }),
      );
      return;
    }
    if (special === "login" && loginAttempts === 0) {
      loginAttempts += 1;
      busyAt = Date.now();
      log("primer login: respondo DeviceBusy");
      ws.send(
        JSON.stringify({
          event: "step.result",
          data: {
            executionId,
            stepId,
            ok: false,
            error: { type: "DeviceBusy", message: "telefono ocupado (test)" },
          },
        }),
      );
      return;
    }
    if (special === "login") {
      loginAttempts += 1;
      retryAt = Date.now();
      log("segundo login: reintento aceptado");
      ws.send(
        JSON.stringify({
          event: "step.result",
          data: { executionId, stepId, ok: true, reads: {} },
        }),
      );
      return;
    }
    const result =
      special === "confirm"
        ? {
            executionId,
            stepId,
            ok: true,
            terminalStatus: "completed",
            providerPaymentId: "BUSY-PAY-1",
            reads: { receipt: "BUSY-PAY-1" },
          }
        : { executionId, stepId, ok: true, reads: {} };
    ws.send(JSON.stringify({ event: "step.result", data: result }));
  });

  ws.send(
    JSON.stringify({
      event: "payment.initiate",
      data: {
        accountRef,
        amount: "1500.50",
        executionRail: "PAGO_MOVIL_VE",
        dryRun: true,
        destinationAccount: "04141234567",
        destinationDocument: "V-12345678",
        destinationHolder: "Busy Test",
        destinationBankCode: "0102",
      },
    }),
  );

  const done = await finished;
  await new Promise((resolve) => setTimeout(resolve, 300));

  if (loginAttempts < 2) throw new Error(`login no se reintento: ${loginAttempts}`);
  const waited = retryAt - busyAt;
  if (waited < RETRY_MS - 150) {
    throw new Error(`reintento demasiado pronto: ${waited} ms < ${RETRY_MS} ms`);
  }
  if (done.data.status !== "dry_run" && done.data.status !== "completed") {
    throw new Error(`estado inesperado: ${done.data.status}`);
  }
  if (finishedCount !== 1) throw new Error(`execution.finished repetido: ${finishedCount}`);
  log(`reintento tras ${waited} ms, estado=${done.data.status}, ref=${done.data.reference}`);

  ws.close();
  log("OK");
}

main().catch((error) => {
  console.error("[busy] FAIL", error);
  process.exit(1);
});
