/**
 * Compuerta de versión del agente: un agente viejo no puede iniciar pagos.
 *
 * Corre contra un micro con MIN_AGENT_VERSION alto, por ejemplo:
 *   SEED_DEMO=1 PORT=8802 DB_PATH=... MIN_AGENT_VERSION=v9999.0.0
 *
 * Uso:
 *   $env:GATE_BASE="http://127.0.0.1:8802"
 *   node --experimental-strip-types scripts/version-gate.ts
 */

import WebSocket from "ws";

const BASE = process.env.GATE_BASE ?? "http://127.0.0.1:8799";
const WS = BASE.replace(/^http/, "ws") + "/device-agent";
const OLD_VERSION = process.env.GATE_OLD_VERSION ?? "v0.0.1";
const NEW_VERSION = process.env.GATE_NEW_VERSION ?? "v9999.0.0";
const EMAIL = process.env.GATE_USER ?? "demo@goat7.local";
const PASSWORD = process.env.GATE_PASSWORD ?? "demo1234";

const log = (...parts: unknown[]) => console.log("[gate]", ...parts);

async function post(path: string, body: unknown, token?: string) {
  const res = await fetch(BASE + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

function waitFor(
  ws: WebSocket,
  predicate: (event: string, data: any) => boolean,
  timeoutMs = 15_000,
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

async function connect(access: string, version: string): Promise<WebSocket> {
  const ws = new WebSocket(WS, {
    headers: {
      "x-agent-token": access,
      "x-agent-version": version,
      "x-agent-install-id": `gate-${version}`,
      "x-agent-build-sha": "gate",
      "x-agent-built-at": new Date().toISOString(),
      "x-agent-os": "win32",
      "x-agent-id": `gate-${version}`,
    },
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  return ws;
}

function announce(ws: WebSocket, version: string): Promise<any> {
  const accounts = waitFor(ws, (event) => event === "accounts.available");
  ws.send(
    JSON.stringify({
      event: "devices.announce",
      data: {
        devices: [
          {
            fingerprint: `GATE-${version}`,
            online: true,
            packages: ["com.bancamiga"],
            serial: "emulator-5554",
            label: "Gate Phone",
            deviceType: "EMULATOR",
          },
        ],
      },
    }),
  );
  return accounts;
}

function pay(ws: WebSocket): Promise<{ event: string; data: any }> {
  const rejection = waitFor(
    ws,
    (event, data) => event === "message.rejected" && data.event === "payment.initiate",
  );
  ws.send(
    JSON.stringify({
      event: "payment.initiate",
      data: {
        accountRef: "acc_gate_inexistente",
        amount: "10.00",
        executionRail: "PAGO_MOVIL_VE",
        dryRun: true,
        destinationAccount: "04141234567",
        destinationDocument: "V-12345678",
        destinationHolder: "Gate Test",
        destinationBankCode: "0102",
      },
    }),
  );
  return rejection;
}

async function main(): Promise<void> {
  const login = await post("/api/v1/auth/login", { email: EMAIL, password: PASSWORD });
  if (login.status !== 200) throw new Error(`login ${login.status}`);
  const session = login.json.token as string;
  const issued = await post("/api/v1/users/me/agent-tokens", { label: "version-gate" }, session);
  if (issued.status !== 200) throw new Error(`tokens ${issued.status}`);
  const access = issued.json.accessToken as string;

  const oldWs = await connect(access, OLD_VERSION);
  try {
    await announce(oldWs, OLD_VERSION);
    const rejected = await pay(oldWs);
    if (rejected.data.code !== "UPDATE_REQUIRED") {
      throw new Error(`agente viejo aceptado: ${rejected.data.code}`);
    }
    log(`agente ${OLD_VERSION}: UPDATE_REQUIRED`);
  } finally {
    oldWs.close();
  }

  const newWs = await connect(access, NEW_VERSION);
  try {
    await announce(newWs, NEW_VERSION);
    const rejected = await pay(newWs);
    if (rejected.data.code === "UPDATE_REQUIRED") {
      throw new Error(`agente ${NEW_VERSION} rechazado por versión`);
    }
    log(`agente ${NEW_VERSION}: pasó la compuerta (${rejected.data.code})`);
  } finally {
    newWs.close();
  }

  log("OK");
}

main().catch((error) => {
  console.error("[gate] FAIL", error);
  process.exit(1);
});
