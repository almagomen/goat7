/**
 * 2FA de pago por email: pedir código, usarlo una vez, y que no se pueda reusar.
 *
 * Corre contra un micro con:
 *   SEED_DEMO=1 PORT=8799 EMAIL_CODE_FILE=... EMAIL_CODE_COOLDOWN_SEC=1
 *
 * Uso:
 *   node --experimental-strip-types scripts/email-2fa.ts
 */

import { readFileSync } from "node:fs";
import WebSocket from "ws";

const BASE = process.env.EMAIL_BASE ?? "http://127.0.0.1:8799";
const WS = BASE.replace(/^http/, "ws") + "/device-agent";
const ADMIN = process.env.EMAIL_ADMIN ?? "dev-admin-token";
const EMAIL = process.env.EMAIL_USER ?? "demo@goat7.local";
const PASSWORD = process.env.EMAIL_PASSWORD ?? "demo1234";
const CODE_FILE = process.env.EMAIL_CODE_FILE ?? "./data/email-codes.log";
const FP = `EMAIL-FP-${Date.now()}`;

const log = (...parts: unknown[]) => console.log("[email2fa]", ...parts);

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

function lastCode(): string {
  const lines = readFileSync(CODE_FILE, "utf8").trim().split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? "";
    if (!line.includes(EMAIL)) continue;
    const match = line.match(/\b(\d{6})\b/);
    if (match) return match[1] as string;
  }
  throw new Error(`sin codigo para ${EMAIL} en ${CODE_FILE}`);
}

async function main(): Promise<void> {
  const login = await post("/api/v1/auth/login", { email: EMAIL, password: PASSWORD });
  if (login.status !== 200) throw new Error(`login ${login.status}`);
  const session = login.json.token as string;
  const businessId = (login.json.user as Record<string, unknown>).businessId as string;
  const issued = await post("/api/v1/users/me/agent-tokens", { label: "email-2fa" }, session);
  if (issued.status !== 200) throw new Error(`tokens ${issued.status}`);
  const access = issued.json.accessToken as string;

  const restore = { VES: 1_000_000, ARS: 1_000_000, COP: 1_000_000 };
  const switched = await post(
    "/admin/thresholds",
    { businessId, thresholds: { VES: 0 }, twofaMethod: "email" },
    ADMIN,
  );
  if (switched.status !== 200) throw new Error(`switch ${switched.status}`);

  const ws = new WebSocket(WS, {
    headers: {
      "x-agent-token": access,
      "x-agent-version": "v0.0.0-email2fa",
      "x-agent-install-id": "email-install",
      "x-agent-build-sha": "email",
      "x-agent-built-at": new Date().toISOString(),
      "x-agent-os": "win32",
      "x-agent-id": "email-agent",
    },
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });

  try {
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
              label: "Email Phone",
              deviceType: "EMULATOR",
            },
          ],
          capabilities: ["payment_2fa", "browser"],
        },
      }),
    );
    await accounts;

    const created = await post(
      "/admin/accounts",
      { businessId, providerCode: "BANCAMIGA", deviceFingerprint: FP, channel: "ANDROID" },
      ADMIN,
    );
    if (created.status !== 201) throw new Error(`account ${created.status}`);
    const accountRef = created.json.accountRef as string;

    const initiate = (code?: string) =>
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
            destinationHolder: "Email Test",
            destinationBankCode: "0102",
            ...(code ? { twoFactorCode: code } : {}),
          },
        }),
      );

    const missing = waitFor(ws, (event) => event === "message.rejected");
    initiate();
    const missingEvent = await missing;
    if (missingEvent.data.code !== "TWO_FACTOR_REQUIRED") {
      throw new Error(`esperaba TWO_FACTOR_REQUIRED, obtuve ${missingEvent.data.code}`);
    }
    log("sin código: rechazado");

    const codeEvent = waitFor(ws, (event) => event === "payment.2fa.code");
    ws.send(JSON.stringify({ event: "payment.2fa.request", data: {} }));
    const codeData = (await codeEvent).data as { status: string; remainingSeconds?: number };
    if (codeData.status !== "email_sent") throw new Error(`status ${codeData.status}`);
    const code = lastCode();
    log(`código emitido (${codeData.remainingSeconds}s)`);

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as { event: string; data: any };
      if (msg.event !== "step.execute") return;
      const { executionId, stepId, special } = msg.data as {
        executionId: string;
        stepId: string;
        special?: string;
      };
      const result =
        special === "confirm"
          ? {
              executionId,
              stepId,
              ok: true,
              terminalStatus: "completed",
              providerPaymentId: "EMAIL-PAY-1",
              reads: { receipt: "EMAIL-PAY-1" },
            }
          : { executionId, stepId, ok: true, reads: {} };
      ws.send(JSON.stringify({ event: "step.result", data: result }));
    });

    const finished = waitFor(ws, (event) => event === "execution.finished", 20_000);
    initiate(code);
    const done = await finished;
    if (done.data.status !== "dry_run") throw new Error(`estado ${done.data.status}`);
    log("código aceptado, pago dry-run ok");

    const reused = waitFor(ws, (event) => event === "message.rejected");
    initiate(code);
    const reusedEvent = await reused;
    if (!["TWO_FACTOR_REQUIRED", "INVALID_2FA"].includes(reusedEvent.data.code)) {
      throw new Error(`reuso aceptado: ${reusedEvent.data.code}`);
    }
    log("reuso del código: rechazado");
  } finally {
    ws.close();
    await post("/admin/thresholds", { businessId, thresholds: restore, twofaMethod: "totp" }, ADMIN);
  }

  log("OK");
}

main().catch((error) => {
  console.error("[email2fa] FAIL", error);
  process.exit(1);
});
