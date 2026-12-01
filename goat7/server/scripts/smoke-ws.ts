import WebSocket from "ws";

const BASE = process.env.SMOKE_BASE ?? "http://127.0.0.1:8799";
const WS = BASE.replace(/^http/, "ws") + "/device-agent";
const ADMIN = process.env.SMOKE_ADMIN ?? "dev-admin-token";
const EMAIL = process.env.SMOKE_EMAIL ?? "demo@goat7.local";
const PASSWORD = process.env.SMOKE_PASSWORD ?? "demo1234";
const FP = "SMOKE-FP-1";

const log = (...parts: unknown[]) => console.log("[smoke]", ...parts);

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
  timeoutMs = 10_000,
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
  const issued = await post("/api/v1/users/me/agent-tokens", { label: "smoke-ws" }, session);
  if (issued.status !== 200) throw new Error(`tokens ${issued.status}`);
  const access = issued.json.accessToken as string;
  log("tokens ok");

  const ws = new WebSocket(WS, {
    headers: {
      "x-agent-token": access,
      "x-agent-version": "v0.0.0-smoke",
      "x-agent-install-id": "smoke-install",
      "x-agent-build-sha": "smoke",
      "x-agent-built-at": new Date().toISOString(),
      "x-agent-os": "win32",
      "x-agent-id": "smoke-agent",
    },
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  log("ws conectado");
  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString()) as { event: string; data: any };
    if (msg.event === "message.rejected") {
      log("rejected:", msg.data.event, msg.data.code, String(msg.data.errors).slice(0, 120));
    }
  });

  const rejected = waitFor(ws, (event) => event === "message.rejected");
  ws.send(JSON.stringify({ event: "devices.announce", data: { devices: [], extra: true } }));
  const rejection = await rejected;
  log("whitelist ok:", rejection.data.code, String(rejection.data.errors).slice(0, 60));

  const badRail = waitFor(ws, (event, data) => event === "message.rejected" && data.event === "recon.capture");
  ws.send(
    JSON.stringify({
      event: "recon.capture",
      data: {
        bankSlug: "smoke-bank",
        sessionId: "smoke-session",
        paymentIndex: 0,
        rail: "RIEL_INVENTADO",
        appVersion: "v0.0.0-smoke",
        done: false,
      },
    }),
  );
  const railRejection = await badRail;
  log("riel cerrado ok:", railRejection.data.code);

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
            label: "Smoke Phone",
            deviceType: "EMULATOR",
          },
        ],
        capabilities: ["payment_2fa", "browser"],
      },
    }),
  );
  const avail = await accounts;
  log("announce ok, accounts:", avail.data.accounts.length);

  const businessId = (login.json.user as Record<string, unknown>).businessId as string;
  const created = await post(
    "/admin/accounts",
    {
      businessId,
      providerCode: "BANCAMIGA",
      deviceFingerprint: FP,
      channel: "ANDROID",
    },
    ADMIN,
  );
  if (created.status !== 201) throw new Error(`account ${created.status} ${JSON.stringify(created.json)}`);
  const accountRef = created.json.accountRef as string;
  log("account ok:", accountRef);

  const finished = waitFor(ws, (event) => event === "execution.finished", 20_000);
  const steps: string[] = [];

  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString()) as { event: string; data: any };
    if (msg.event !== "step.execute") return;
    const { executionId, stepId, special, args } = msg.data as {
      executionId: string;
      stepId: string;
      special?: string;
      args?: Record<string, unknown>;
    };
    steps.push(`${special ?? "primitives"}:${stepId.slice(-4)}`);
    const result =
      special === "confirm"
        ? {
            executionId,
            stepId,
            ok: true,
            terminalStatus: "completed",
            providerPaymentId: "SMOKE-PAY-1",
            reads: { receipt: "SMOKE-PAY-1" },
          }
        : { executionId, stepId, ok: true, reads: {} };
    setTimeout(() => ws.send(JSON.stringify({ event: "step.result", data: result })), 30);
    if (special === "confirm") log("confirm args keys:", Object.keys(args ?? {}).length);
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
        destinationHolder: "Smoke Test",
        destinationBankCode: "0102",
      },
    }),
  );

  const done = await finished;
  log("execution.finished:", done.data.status, "ref:", done.data.reference, "steps:", steps.join(","));

  const bad = await post(
    "/admin/credits",
    { businessId: "nope", deltaMinor: -1 },
    ADMIN,
  );
  log("credit guard:", bad.status, bad.json.error ? "rejected" : "accepted");

  ws.close();
  log("OK");
}

main().catch((error) => {
  console.error("[smoke] FAIL", error);
  process.exit(1);
});
