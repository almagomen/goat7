import WebSocket from "ws";
import { DatabaseSync } from "node:sqlite";

/**
 * Prueba de punta a punta de las recetas BDV contra el micro del clon, sin telefono:
 * un agente falso responde `step.result` como lo haria el agente real y se verifica el grafo
 * dinamico (login condicional + reintento, cuenta a debitar condicional, comprobante solo tras
 * confirmar). Usa la base del micro de pruebas; no toca la captura.
 */

const BASE = process.env.BDV_BASE ?? "http://127.0.0.1:8799";
const WS = BASE.replace(/^http/, "ws") + "/device-agent";
const DB_PATH = process.env.BDV_DB ?? "C:\\Users\\almag\\AppData\\Local\\Temp\\opencode\\s5-web\\web.db";
const ADMIN = process.env.BDV_ADMIN ?? "dev-admin-token";
const EMAIL = process.env.BDV_EMAIL ?? "demo@goat7.local";
const PASSWORD = process.env.BDV_PASSWORD ?? "demo1234";
const FP = "BDV-E2E-FP";

const log = (...parts: unknown[]) => console.log("[bdv-e2e]", ...parts);

let failures = 0;
function check(label: string, condition: boolean, detail?: unknown): void {
  if (condition) return;
  failures += 1;
  console.error(`FALLA ${label}${detail === undefined ? "" : `: ${JSON.stringify(detail)}`}`);
}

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

interface Scenario {
  sessionLive: boolean;
  debitEmpty: boolean;
  failLoginFirst: boolean;
  pid: string;
  dryRun: boolean;
}

interface Observed {
  executionId: string;
  steps: Array<{ kind: string; stepId: string }>;
  loginStepIds: string[];
  loginAttempts: number;
}

function classify(data: any): string {
  if (data.special === "login") return "login";
  if (data.special === "confirm") return "confirm";
  if (data.special === "receipt") return "receipt";
  const prims = (data.primitives ?? []) as Array<Record<string, any>>;
  if (prims.some((p) => p.readKey === "sessionLive")) return "probe_login";
  if (prims.some((p) => p.readKey === "debitEmpty")) return "debit_probe";
  if (prims.some((p) => p.readKey === "receiptPng")) return "receipt";
  if (prims.some((p) => p.args?.content_desc === "Cuenta a debitar:" && !p.readKey)) return "pick_debit";
  if (prims.some((p) => p.args?.content_desc === "Ver/Esconder Saldo")) return "probe_login";
  return "primitives";
}

async function main(): Promise<void> {
  const login = await post("/api/v1/auth/login", { email: EMAIL, password: PASSWORD });
  if (login.status !== 200) throw new Error(`login ${login.status}`);
  const session = login.json.token as string;
  const issued = await post("/api/v1/users/me/agent-tokens", { label: "bdv-e2e" }, session);
  if (issued.status !== 200) throw new Error(`tokens ${issued.status}`);
  const access = issued.json.accessToken as string;
  const businessId = (login.json.user as Record<string, unknown>).businessId as string;

  const ws = new WebSocket(WS, {
    headers: {
      "x-agent-token": access,
      "x-agent-version": "v0.0.0-bdv-e2e",
      "x-agent-install-id": "bdv-e2e-install",
      "x-agent-build-sha": "e2e",
      "x-agent-built-at": new Date().toISOString(),
      "x-agent-os": "win32",
      "x-agent-id": "bdv-e2e-agent",
    },
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });

  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString()) as { event: string; data: any };
    if (msg.event === "message.rejected") {
      console.error("[bdv-e2e] rechazado:", msg.data.event, msg.data.code, String(msg.data.errors).slice(0, 160));
    }
  });

  const announce = () => {
    ws.send(
      JSON.stringify({
        event: "devices.announce",
        data: {
          devices: [
            {
              fingerprint: FP,
              online: true,
              packages: ["com.bancodevenezuela.bdvdigital"],
              serial: "bdv-e2e",
              label: "BDV E2E",
              deviceType: "EMULATOR",
            },
          ],
          capabilities: ["payment_2fa"],
        },
      }),
    );
  };

  const firstAccounts = waitFor(ws, (event) => event === "accounts.available");
  announce();
  await firstAccounts;

  const created = await post(
    "/admin/accounts",
    { businessId, providerCode: "BANCO_DE_VENEZUELA_VE", deviceFingerprint: FP, channel: "ANDROID" },
    ADMIN,
  );
  if (created.status !== 201) throw new Error(`account ${created.status} ${JSON.stringify(created.json)}`);
  const accountRef = created.json.accountRef as string;
  log("cuenta BDV:", accountRef);

  const accountsAgain = waitFor(
    ws,
    (event, data) => event === "accounts.available" && (data.accounts ?? []).some((a: any) => a.accountRef === accountRef),
  );
  const credentials = waitFor(ws, (event) => event === "credentials.needed");
  announce();
  const [avail, creds] = await Promise.all([accountsAgain, credentials]);

  const account = (avail.data.accounts as any[]).find((a) => a.accountRef === accountRef);
  check("cuenta/rails", Array.isArray(account?.rails) && account.rails.includes("TRANSFER_INTRABANK_VE"), account?.rails);
  check(
    "cuenta/rails string",
    (account?.rails ?? []).every((rail: unknown) => typeof rail === "string"),
    account?.rails,
  );
  const secretRefs = (creds.data.secrets as any[]).map((spec) => spec.ref);
  check("credentials/bdv_pass", secretRefs.includes("bdv_pass"), secretRefs);
  check("credentials/bdv_user", secretRefs.includes("bdv_user"), secretRefs);
  check(
    "credentials/fingerprint",
    (creds.data.secrets as any[]).filter((spec) => spec.ref.startsWith("bdv_")).every((spec) => spec.deviceFingerprint === FP),
    creds.data.secrets,
  );
  const override = avail.data.railFieldsByProvider?.BANCO_DE_VENEZUELA_VE?.TRANSFER_INTRABANK_VE?.fields ?? [];
  check("railFieldsByProvider/override", override.length === 1 && override[0].pattern === "0102\\d{16}", override);

  const db = new DatabaseSync(DB_PATH);
  const executionIds = () =>
    new Set(
      (db.prepare("SELECT id FROM executions WHERE account_ref = ?").all(accountRef) as Array<{ id: string }>).map(
        (row) => row.id,
      ),
    );

  let current: Scenario | null = null;
  let observed: Observed | null = null;
  let expectedExecutionId = "";
  const buffered: any[] = [];

  function handleStep(data: any): void {
    if (!current || data.executionId !== expectedExecutionId) return;
    const kind = classify(data);
    if (!observed) {
      observed = { executionId: data.executionId, steps: [], loginStepIds: [], loginAttempts: 0 };
    }
    observed.steps.push({ kind, stepId: data.stepId });

    const base = { executionId: data.executionId, stepId: data.stepId };
    let result: Record<string, unknown> = { ...base, ok: true, reads: {} };
    if (kind === "probe_login") {
      result.reads = { sessionLive: current.sessionLive };
    } else if (kind === "debit_probe") {
      result.reads = { formBody: true, debitEmpty: current.debitEmpty };
    } else if (kind === "login") {
      observed.loginAttempts += 1;
      if (!observed.loginStepIds.includes(data.stepId)) observed.loginStepIds.push(data.stepId);
      if (current.failLoginFirst && observed.loginAttempts === 1) {
        result = { ...base, ok: false, error: { type: "LoginFailed", message: "clave rechazada" } };
      }
    } else if (kind === "confirm") {
      result = {
        ...base,
        ok: true,
        terminalStatus: "completed",
        providerPaymentId: current.pid,
      };
    } else if (kind === "receipt") {
      result = { ...base, ok: true, reads: { receiptPng: "E2E" } };
    }
    setTimeout(() => ws.send(JSON.stringify({ event: "step.result", data: result })), 20);
  }

  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString()) as { event: string; data: any };
    if (msg.event !== "step.execute" || !current) return;
    if (!expectedExecutionId) {
      buffered.push(msg.data);
      return;
    }
    handleStep(msg.data);
  });

  async function waitExecution(before: Set<string>): Promise<{ id: string; reference: string }> {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const rows = db
        .prepare(
          `SELECT e.id, o.reference FROM executions e
             JOIN orders o ON o.external_id = e.order_id
            WHERE e.account_ref = ? ORDER BY e.created_at DESC LIMIT 1`,
        )
        .all(accountRef) as Array<{ id: string; reference: string }>;
      const row = rows[0];
      if (row && !before.has(row.id)) return { id: row.id, reference: row.reference };
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("no aparecio la ejecucion nueva");
  }

  async function runPayment(
    label: string,
    scenario: Scenario,
    payload: Record<string, unknown>,
  ): Promise<Observed> {
    const before = executionIds();
    current = scenario;
    observed = null;
    expectedExecutionId = "";
    buffered.length = 0;
    ws.send(
      JSON.stringify({
        event: "payment.initiate",
        data: {
          accountRef,
          amount: "10",
          executionRail: "TRANSFER_INTRABANK_VE",
          dryRun: scenario.dryRun,
          destinationAccount: "01020427510000147743",
          ...payload,
        },
      }),
    );
    const execution = await waitExecution(before);
    expectedExecutionId = execution.id;
    for (const data of buffered.splice(0)) handleStep(data);
    const finished = waitFor(
      ws,
      (event, data) => event === "execution.finished" && data.reference === execution.reference,
      30_000,
    );
    const done = await finished;
    const record = observed as Observed | null;
    if (!record) throw new Error(`${label}: no se observo ningun paso`);
    current = null;
    log(
      `${label}: ${done.data.status}, pasos=${record.steps.map((s) => s.kind).join(",")}`,
    );
    return record;
  }

  // A: sesion caida, login falla una vez, cuenta a debitar vacia. Pago real.
  const a = await runPayment("A/intrabank", {
    sessionLive: false,
    debitEmpty: true,
    failLoginFirst: true,
    pid: "BDV-E2E-0001",
    dryRun: false,
  }, {});
  const aKinds = a.steps.map((s) => s.kind);
  check("A/probe antes de login", aKinds.indexOf("probe_login") < aKinds.indexOf("login"), aKinds);
  check("A/login reintentado", aKinds.filter((k) => k === "login").length === 2, aKinds);
  check("A/mismo stepId", a.loginStepIds.length === 1, a.loginStepIds);
  check("A/pick_debit una vez", aKinds.filter((k) => k === "pick_debit").length === 1, aKinds);
  check("A/receipt una vez", aKinds.filter((k) => k === "receipt").length === 1, aKinds);
  check("A/receipt al final", aKinds[aKinds.length - 1] === "receipt", aKinds);

  const exec = db
    .prepare("SELECT status, provider_payment_id FROM executions WHERE id = ?")
    .get(a.executionId) as { status: string; provider_payment_id: string | null } | undefined;
  check("A/execution completed", exec?.status === "completed", exec);
  check("A/provider_payment_id", exec?.provider_payment_id === "BDV-E2E-0001", exec);
  const order = db
    .prepare("SELECT status FROM orders WHERE external_id = (SELECT order_id FROM executions WHERE id = ?)")
    .get(a.executionId) as { status: string } | undefined;
  check("A/order paid", order?.status === "paid", order);

  // B: sesion viva, cuenta ya elegida, dry-run. Sin login, sin pick, sin comprobante.
  const b = await runPayment("B/intrabank-dry", {
    sessionLive: true,
    debitEmpty: false,
    failLoginFirst: false,
    pid: "BDV-E2E-0002",
    dryRun: true,
  }, {});
  const bKinds = b.steps.map((s) => s.kind);
  check("B/sin login", !bKinds.includes("login"), bKinds);
  check("B/sin pick_debit", !bKinds.includes("pick_debit"), bKinds);
  check("B/sin receipt", !bKinds.includes("receipt"), bKinds);
  const execB = db
    .prepare("SELECT status FROM executions WHERE id = ?")
    .get(b.executionId) as { status: string } | undefined;
  check("B/execution dry_run", execB?.status === "dry_run", execB);

  ws.close();
  db.close();
  if (failures > 0) {
    console.error(`\n${failures} fallas`);
    process.exit(1);
  }
  console.log("\nBDV e2e OK");
}

main().catch((error) => {
  console.error("[bdv-e2e] FAIL", error);
  process.exit(1);
});
