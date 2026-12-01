import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = Number(process.env.NOTIFY_E2E_PORT ?? 18890);
const HOOK_PORT = PORT + 1;
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = "notify-admin-token";
const OWNER = "notify-owner@goat7.local";
const PASSWORD = "owner1234";

let failures = 0;
let childLog = "";

interface Captured {
  to: string;
  subject: string;
  text: string;
  from?: string;
}

const captured: Captured[] = [];
let hookMode: "ok" | "reject" | "flaky" = "ok";
let hookHits = 0;

function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    console.log(`PASS ${name}${detail ? ` — ${detail}` : ""}`);
  } else {
    failures += 1;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

async function request(
  path: string,
  options: { method?: string; token?: string; admin?: boolean; body?: unknown } = {},
): Promise<{ status: number; json: any; text: string }> {
  const headers: Record<string, string> = {};
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.admin) headers.authorization = `Bearer ${ADMIN}`;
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

async function waitFor(check: () => boolean, timeoutMs = 8_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  return check();
}

function bootMicro(dbPath: string): ChildProcess {
  const child = spawn(process.execPath, ["--experimental-strip-types", "src/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      SEED_DEMO: "0",
      PORT: String(PORT),
      DB_PATH: dbPath,
      TRIAL_PLAN_CODE: "pro",
      BILLING_AUTO_APPROVE: "0",
      ADS_AUTOMATION_MS: "60000",
      CHAT_OUTBOX_MS: "60000",
      NOTIFY_DELIVERY_MS: "120",
      NOTIFY_RETRY_MS: "150",
      NOTIFY_MAX_ATTEMPTS: "3",
      EMAIL_PROVIDER: "webhook",
      EMAIL_API_URL: `http://127.0.0.1:${HOOK_PORT}/hook`,
      EMAIL_API_TOKEN: "hook-token",
      EMAIL_FROM: "GOAT7 <avisos@goat7.local>",
      LOG_LEVEL: "warn",
      ADMIN_TOKEN: ADMIN,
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

function hookServer(): Server {
  return createServer(async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    hookHits += 1;
    if (hookMode === "reject") {
      res.writeHead(400, { "content-type": "application/json" }).end('{"error":"bad destination"}');
      return;
    }
    if (hookMode === "flaky" && hookHits % 2 === 1) {
      res.writeHead(500).end();
      return;
    }
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      captured.push({
        to: String(body.to ?? ""),
        subject: String(body.subject ?? ""),
        text: String(body.text ?? ""),
        from: body.from === undefined ? undefined : String(body.from),
      });
    } catch {
      res.writeHead(422).end();
      return;
    }
    res.writeHead(202, { "content-type": "application/json" }).end('{"ok":true}');
  });
}

async function stop(child: ChildProcess | null): Promise<void> {
  if (!child) return;
  child.kill();
  await new Promise((resolve) => setTimeout(resolve, 400));
}

async function main(): Promise<void> {
  const mail = hookServer();
  await new Promise<void>((resolve) => mail.listen(HOOK_PORT, "127.0.0.1", resolve));

  const dir = mkdtempSync(join(tmpdir(), "s5-notify-"));
  const dbPath = join(dir, "notify.db");
  const child = bootMicro(dbPath);

  try {
    ok("micro arriba", await waitForHealth());

    const register = await request("/api/auth/register", {
      method: "POST",
      body: { email: OWNER, password: PASSWORD, firstName: "Notify" },
    });
    const token = register.json?.token as string | undefined;
    ok("dueño registrado", register.status === 201 && Boolean(token));
    if (!token) return;

    const first = await request("/api/v1/team/operators", {
      method: "POST",
      token,
      body: { email: "op1-notify@goat7.local", password: "operator1234", role: "operator" },
    });
    ok("operador 1 creado", first.status === 201, `status=${first.status}`);

    const delivered = await waitFor(() => captured.some((item) => item.subject === "Operador creado"));
    const mailItem = captured.find((item) => item.subject === "Operador creado");
    ok(
      "aviso de seguridad sale por email",
      delivered && mailItem?.to === OWNER && mailItem.text.length > 0,
      `to=${mailItem?.to ?? "—"} n=${captured.length}`,
    );

    const outbox = await request("/admin/notifications/outbox?status=sent&channel=email", {
      admin: true,
    });
    ok(
      "outbox admin muestra el envío",
      outbox.status === 200 &&
        (outbox.json?.outbox ?? []).length >= 1 &&
        outbox.json?.outbox?.[0]?.status === "sent" &&
        typeof outbox.json?.outbox?.[0]?.sentAt === "string",
      `n=${(outbox.json?.outbox ?? []).length} pending=${outbox.json?.pending}`,
    );

    const summary = outbox.json?.summary as Array<{ channel: string; status: string; total: number }> | undefined;
    ok(
      "resumen por canal y estado",
      Array.isArray(summary) && summary.some((row) => row.channel === "email" && row.status === "sent"),
    );

    const disableEmail = await request("/api/v1/notifications/preferences", {
      method: "PUT",
      token,
      body: { email: { security: false } },
    });
    ok(
      "preferencia de email desactivada",
      disableEmail.status === 200 && disableEmail.json?.data?.email?.security === false,
    );

    const beforeOwner = captured.filter((item) => item.to === OWNER).length;
    const second = await request("/api/v1/team/operators", {
      method: "POST",
      token,
      body: { email: "op2-notify@goat7.local", password: "operator1234", role: "operator" },
    });
    await new Promise((resolve) => setTimeout(resolve, 700));
    const afterOwner = captured.filter((item) => item.to === OWNER).length;
    ok(
      "sin email no encola aunque haya aviso en el panel",
      second.status === 201 && afterOwner === beforeOwner,
      `mails=${afterOwner - beforeOwner}`,
    );

    const inbox = await request("/api/v1/notifications?limit=50", { token });
    const panelNotices = ((inbox.json?.data?.items ?? []) as Array<{ title: string }>).filter(
      (item) => item.title === "Operador creado",
    );
    ok(
      "el aviso del panel sigue existiendo",
      inbox.status === 200 && panelNotices.length === 2,
      `n=${panelNotices.length}`,
    );

    await request("/api/v1/notifications/preferences", {
      method: "PUT",
      token,
      body: { email: { security: true } },
    });

    const kycBase = {
      legalName: "Notify Owner",
      documentType: "cedula",
      documentNumber: "V-55512345",
      country: "VE",
      phone: "+584141234567",
    };

    hookMode = "reject";
    const kycRejected = await request("/api/v1/kyc/submissions", {
      method: "POST",
      token,
      body: { ...kycBase, level: 1 },
    });
    const failedRow = await waitForOutbox((rows) =>
      rows.some((row) => row.status === "failed" && String(row.lastError ?? "").includes("400")),
    );
    const debugOutbox = failedRow ? null : await request("/admin/notifications/outbox?limit=100", { admin: true });
    ok(
      "rechazo permanente marca failed",
      kycRejected.status === 201 && Boolean(failedRow),
      failedRow
        ? `error=${failedRow.lastError}`
        : `kyc=${kycRejected.status} outbox=${JSON.stringify(
            (debugOutbox?.json?.outbox ?? []).map((row: any) => [row.status, row.lastError]),
          )}`,
    );

    hookMode = "flaky";
    hookHits = 0;
    const kycRetry = await request("/api/v1/kyc/submissions", {
      method: "POST",
      token,
      body: { ...kycBase, level: 2, address: "Av. Principal, Torre Silver, piso 4" },
    });
    const recovered = await waitForOutbox((rows) =>
      rows.some((row) => row.status === "sent" && row.subject === "KYC enviado" && row.attempts >= 1),
    );
    ok(
      "fallo transitorio reintenta y termina enviado",
      kycRetry.status === 201 && Boolean(recovered),
      recovered ? `attempts=${recovered.attempts}` : "sin reintento",
    );

    hookMode = "ok";
    const dispatch = await request("/admin/notifications/dispatch", { method: "POST", admin: true });
    ok(
      "dispatch manual responde",
      dispatch.status === 200 &&
        typeof dispatch.json?.dispatch?.sent === "number" &&
        typeof dispatch.json?.pending === "number",
      `sent=${dispatch.json?.dispatch?.sent} pending=${dispatch.json?.pending}`,
    );

    const noAuth = await request("/admin/notifications/outbox");
    ok("outbox exige token admin", noAuth.status === 401);

    const badFilter = await request("/admin/notifications/outbox?status=weird", { admin: true });
    ok("filtro inválido no rompe", badFilter.status === 200 && (badFilter.json?.outbox ?? []).length === 0);
  } finally {
    await stop(child);
    await new Promise<void>((resolve) => mail.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }

  if (failures) {
    console.log(`\nFAIL notify-e2e (${failures})`);
    if (childLog) console.log(childLog.slice(-4_000));
    process.exit(1);
  }
  console.log("\nPASS notify-e2e");
  process.exit(0);
}

async function waitForOutbox(
  predicate: (rows: Array<{ status: string; subject: string; attempts: number; lastError: string | null }>) => boolean,
  timeoutMs = 10_000,
): Promise<{ status: string; subject: string; attempts: number; lastError: string | null } | null> {
  const deadline = Date.now() + timeoutMs;
  let match: { status: string; subject: string; attempts: number; lastError: string | null } | null = null;
  while (Date.now() < deadline) {
    const response = await request("/admin/notifications/outbox?limit=100", { admin: true });
    const rows = (response.json?.outbox ?? []) as Array<{
      status: string;
      subject: string;
      attempts: number;
      lastError: string | null;
    }>;
    const found = rows.find((row) => predicate([row]));
    if (found) {
      match = found;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return match;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
