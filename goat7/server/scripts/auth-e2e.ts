import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = Number(process.env.AUTH_E2E_PORT ?? 18900);
const HOOK_PORT = PORT + 1;
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = "auth-admin-token";
const OWNER = "auth-owner@goat7.local";
const OTHER = "auth-other@goat7.local";
const PASSWORD = "owner1234";

let failures = 0;
let childLog = "";

interface Mail {
  to: string;
  subject: string;
  text: string;
}

const mails: Mail[] = [];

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
): Promise<{ status: number; json: any; text: string; retryAfter: string | null }> {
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
  return { status: response.status, json, text, retryAfter: response.headers.get("retry-after") };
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
    await new Promise((resolve) => setTimeout(resolve, 100));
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
      EMAIL_PROVIDER: "webhook",
      EMAIL_API_URL: `http://127.0.0.1:${HOOK_PORT}/hook`,
      EMAIL_API_TOKEN: "hook-token",
      EMAIL_FROM: "GOAT7 <avisos@goat7.local>",
      EMAIL_CODE_COOLDOWN_SEC: "1",
      EMAIL_CODE_FILE: join(tmpdir(), "s5-auth-email-codes.log"),
      DEV_2FA_CODE: "",
      DEV_EMAIL_CODE: "",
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
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      mails.push({ to: String(body.to ?? ""), subject: String(body.subject ?? ""), text: String(body.text ?? "") });
    } catch {
      res.writeHead(422).end();
      return;
    }
    res.writeHead(202, { "content-type": "application/json" }).end('{"ok":true}');
  });
}

function lastCode(to: string, subject: string): string | null {
  for (let index = mails.length - 1; index >= 0; index -= 1) {
    const mail = mails[index]!;
    if (mail.to !== to || mail.subject !== subject) continue;
    const match = mail.text.match(/\b(\d{6})\b/);
    if (match) return match[1]!;
  }
  return null;
}

async function stop(child: ChildProcess | null): Promise<void> {
  if (!child) return;
  child.kill();
  await new Promise((resolve) => setTimeout(resolve, 400));
}

async function main(): Promise<void> {
  const mail = hookServer();
  await new Promise<void>((resolve) => mail.listen(HOOK_PORT, "127.0.0.1", resolve));

  const dir = mkdtempSync(join(tmpdir(), "s5-auth-"));
  const dbPath = join(dir, "auth.db");
  const child = bootMicro(dbPath);

  try {
    ok("micro arriba", await waitForHealth());

    const register = await request("/api/auth/register", {
      method: "POST",
      body: { email: OWNER, password: PASSWORD, firstName: "Auth" },
    });
    const token = register.json?.token as string | undefined;
    ok("dueño registrado", register.status === 201 && Boolean(token));
    if (!token) return;

    const unknown = await request("/api/v1/auth/password/forgot", {
      method: "POST",
      body: { email: "nadie@goat7.local" },
    });
    ok(
      "forgot no revela si el email existe",
      unknown.status === 200 && unknown.json?.success === true,
      `status=${unknown.status}`,
    );

    const forgot = await request("/api/v1/auth/password/forgot", {
      method: "POST",
      body: { email: OWNER },
    });
    const firstCode = await waitFor(() => Boolean(lastCode(OWNER, "Recuperar contraseña — GOAT7")))
      ? lastCode(OWNER, "Recuperar contraseña — GOAT7")
      : null;
    ok(
      "código de recuperación por email",
      forgot.status === 200 && Boolean(firstCode),
      `code=${firstCode ? "6 dígitos" : "sin código"}`,
    );
    if (!firstCode) return;

    const wrong = await request("/api/v1/auth/password/reset", {
      method: "POST",
      body: { email: OWNER, code: "000000", password: "nueva-clave-1" },
    });
    ok(
      "código inválido rechazado",
      wrong.status === 401 && wrong.json?.error?.code === "INVALID_CODE",
      `status=${wrong.status}`,
    );

    const same = await request("/api/v1/auth/password/reset", {
      method: "POST",
      body: { email: OWNER, code: firstCode, password: PASSWORD },
    });
    ok(
      "no reusa la contraseña actual",
      same.status === 400 && same.json?.error?.code === "VALIDATION",
    );

    await new Promise((resolve) => setTimeout(resolve, 1_200));
    await request("/api/v1/auth/password/forgot", { method: "POST", body: { email: OWNER } });
    const secondCode = await waitFor(() => mails.filter((item) => item.subject === "Recuperar contraseña — GOAT7").length >= 2)
      ? lastCode(OWNER, "Recuperar contraseña — GOAT7")
      : null;
    ok("segundo código emitido", Boolean(secondCode), "");
    if (!secondCode) return;

    const reset = await request("/api/v1/auth/password/reset", {
      method: "POST",
      body: { email: OWNER, code: secondCode, password: "nueva-clave-2" },
    });
    ok(
      "reset cambia la clave y revoca sesiones",
      reset.status === 200 && reset.json?.success === true && reset.json?.sessionsRevoked >= 1,
      `revoked=${reset.json?.sessionsRevoked}`,
    );

    const oldSession = await request("/api/v1/users/me", { token });
    ok("la sesión vieja murió", oldSession.status === 401);

    const oldLogin = await request("/api/v1/auth/login", {
      method: "POST",
      body: { email: OWNER, password: PASSWORD },
    });
    const newLogin = await request("/api/v1/auth/login", {
      method: "POST",
      body: { email: OWNER, password: "nueva-clave-2" },
    });
    const freshToken = newLogin.json?.token as string | undefined;
    ok(
      "login con clave vieja falla y con la nueva entra",
      oldLogin.status === 401 && newLogin.status === 200 && Boolean(freshToken),
      `old=${oldLogin.status} new=${newLogin.status}`,
    );
    if (!freshToken) return;

    const resetNotice = await waitFor(() => mails.some((item) => item.to === OWNER && item.subject === "Contraseña restablecida"));
    ok("aviso de seguridad del reset entregado", resetNotice);

    await new Promise((resolve) => setTimeout(resolve, 1_200));
    const sendCode = await request("/api/v1/users/me/2fa/send-email-code", {
      method: "POST",
      token: freshToken,
      body: {},
    });
    const verificationMail = await waitFor(() =>
      mails.some((item) => item.to === OWNER && item.subject === "Código de verificación — GOAT7"),
    );
    ok(
      "código de 2FA sale por el proveedor",
      sendCode.status === 200 && verificationMail,
      `status=${sendCode.status}`,
    );

    const otherRegister = await request("/api/auth/register", {
      method: "POST",
      body: { email: OTHER, password: "other1234" },
    });
    ok("segundo usuario registrado", otherRegister.status === 201);

    let blockedAt = 0;
    let lastStatus = 0;
    for (let attempt = 1; attempt <= 9; attempt += 1) {
      const response = await request("/api/v1/auth/login", {
        method: "POST",
        body: { email: OTHER, password: "clave-mala" },
      });
      lastStatus = response.status;
      if (response.status === 429) {
        blockedAt = attempt;
        ok(
          "login bloquea tras 8 fallos",
          response.json?.error?.code === "RATE_LIMIT" && Boolean(response.retryAfter),
          `attempt=${attempt} retry=${response.retryAfter}`,
        );
        break;
      }
    }
    if (!blockedAt) {
      ok("login bloquea tras 8 fallos", false, `último=${lastStatus}`);
    }

    const stillBlocked = await request("/api/v1/auth/login", {
      method: "POST",
      body: { email: OTHER, password: "other1234" },
    });
    ok(
      "el bloqueo no se salta con la clave correcta",
      stillBlocked.status === 429,
      `status=${stillBlocked.status}`,
    );

    const otherLogin = await request("/api/v1/auth/login", {
      method: "POST",
      body: { email: OWNER, password: "nueva-clave-2" },
    });
    ok("otro email no queda bloqueado", otherLogin.status === 200);

    const audit = await request("/admin/audit?action=password", { admin: true });
    const actions = ((audit.json?.audit ?? []) as Array<{ action: string }>).map((entry) => entry.action);
    ok(
      "auditoría del reset",
      actions.includes("auth.password_reset.request") && actions.includes("auth.password.reset"),
      `n=${actions.length}`,
    );
  } finally {
    await stop(child);
    await new Promise<void>((resolve) => mail.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }

  if (failures) {
    console.log(`\nFAIL auth-e2e (${failures})`);
    if (childLog) console.log(childLog.slice(-4_000));
    process.exit(1);
  }
  console.log("\nPASS auth-e2e");
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
