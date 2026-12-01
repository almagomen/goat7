import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { totp } from "../src/totp.ts";

const PORT = Number(process.env.MICRO_PORT ?? 18871);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = "team-admin-token";
const EMAIL = "team-e2e@goat7.local";
const PASSWORD = "owner1234";

let failures = 0;
let childLog = "";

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

function bootMicro(dbPath: string): ChildProcess {
  const child = spawn(process.execPath, ["--experimental-strip-types", "src/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      SEED_DEMO: "0",
      PORT: String(PORT),
      DB_PATH: dbPath,
      TRIAL_PLAN_CODE: "basico",
      BILLING_AUTO_APPROVE: "0",
      ADS_AUTOMATION_MS: "60000",
      CHAT_OUTBOX_MS: "60000",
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

async function stop(child: ChildProcess | null): Promise<void> {
  if (!child) return;
  child.kill();
  await new Promise((resolve) => setTimeout(resolve, 400));
}

async function login(email: string, password: string) {
  return request("/api/v1/auth/login", { method: "POST", body: { email, password } });
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "s5-team-"));
  const dbPath = join(dir, "team.db");
  const child = bootMicro(dbPath);
  try {
    ok("micro arriba", await waitForHealth());

    const register = await request("/api/auth/register", {
      method: "POST",
      body: { email: EMAIL, password: PASSWORD, firstName: "Team", lastName: "E2E" },
    });
    let token = register.json?.token as string | undefined;
    const businessId = register.json?.user?.businessId as string | undefined;
    ok("registro del dueño", register.status === 201 && Boolean(token) && Boolean(businessId));
    if (!token || !businessId) return;
    ok(
      "dueño con 2FA pendiente de configurar",
      register.json?.user?.mustChangePassword === false && register.json?.user?.active === true,
    );

    const security = await request("/api/v1/team/security", { token });
    ok(
      "seguridad inicial",
      security.status === 200 &&
        security.json?.data?.twoFactor === false &&
        security.json?.data?.activeSessions === 1,
      `sessions=${security.json?.data?.activeSessions}`,
    );

    const operatorEmail = "operador-e2e@goat7.local";
    const operator = await request("/api/v1/team/operators", {
      method: "POST",
      token,
      body: { email: operatorEmail, password: "operator1234", role: "operator" },
    });
    const operatorId = operator.json?.data?.id as string | undefined;
    ok(
      "dueño crea operador",
      operator.status === 201 &&
        operator.json?.data?.role === "operator" &&
        operator.json?.data?.mustChangePassword === true &&
        Boolean(operatorId),
      `status=${operator.status}`,
    );

    const overflow = await request("/api/v1/team/operators", {
      method: "POST",
      token,
      body: { email: "operador-dos@goat7.local", password: "operator1234", role: "operator" },
    });
    ok(
      "plan básico limita a un operador",
      overflow.status === 403 && overflow.json?.error?.code === "PLAN_LIMIT_REACHED",
      `status=${overflow.status} code=${overflow.json?.error?.code}`,
    );

    const operatorLogin = await login(operatorEmail, "operator1234");
    const operatorToken = operatorLogin.json?.token as string | undefined;
    ok(
      "operador entra con clave inicial",
      operatorLogin.status === 200 &&
        Boolean(operatorToken) &&
        operatorLogin.json?.user?.mustChangePassword === true,
    );
    if (!operatorToken) return;

    const operatorList = await request("/api/v1/team/operators", { token: operatorToken });
    ok(
      "operador no gestiona el equipo",
      operatorList.status === 403 && operatorList.json?.error?.code === "FORBIDDEN",
      `status=${operatorList.status}`,
    );
    const operatorSecurity = await request("/api/v1/team/security", { token: operatorToken });
    ok(
      "operador ve su seguridad",
      operatorSecurity.status === 200 && operatorSecurity.json?.data?.activeSessions === 1,
    );

    const secondLogin = await login(EMAIL, PASSWORD);
    const secondToken = secondLogin.json?.token as string | undefined;
    ok("segunda sesión del dueño", secondLogin.status === 200 && Boolean(secondToken));
    if (!secondToken) return;
    const sessions = await request("/api/v1/team/sessions", { token: secondToken });
    const firstSession = (sessions.json?.data ?? []).find((item: any) => !item.current);
    ok(
      "listado de sesiones",
      sessions.status === 200 && (sessions.json?.data ?? []).length === 2 && Boolean(firstSession?.id),
      `n=${(sessions.json?.data ?? []).length}`,
    );
    if (!firstSession) return;

    const revokedOld = await request(`/api/v1/team/sessions/${firstSession.id}`, {
      method: "DELETE",
      token: secondToken,
    });
    const oldTokenCheck = await request("/api/v1/users/me", { token });
    ok(
      "revocar una sesión la invalida",
      revokedOld.status === 200 && oldTokenCheck.status === 401,
      `revoke=${revokedOld.status} check=${oldTokenCheck.status}`,
    );
    token = secondToken;

    const revokeOthers = await request("/api/v1/team/sessions/revoke-others", {
      method: "POST",
      token,
      body: {},
    });
    ok(
      "cerrar las demás sesiones",
      revokeOthers.status === 200 && revokeOthers.json?.data?.revoked === 0,
      `revoked=${revokeOthers.json?.data?.revoked}`,
    );

    const promoted = await request(`/api/v1/team/operators/${operatorId}`, {
      method: "PATCH",
      token,
      body: { role: "admin" },
    });
    ok(
      "dueño asciende a administrador",
      promoted.status === 200 && promoted.json?.data?.role === "admin",
      `role=${promoted.json?.data?.role}`,
    );
    const demoted = await request(`/api/v1/team/operators/${operatorId}`, {
      method: "PATCH",
      token,
      body: { role: "operator" },
    });
    ok("dueño vuelve a operador", demoted.status === 200 && demoted.json?.data?.role === "operator");

    const disabled = await request(`/api/v1/team/operators/${operatorId}`, {
      method: "PATCH",
      token,
      body: { active: false },
    });
    const disabledLogin = await login(operatorEmail, "operator1234");
    const disabledSession = await request("/api/v1/users/me", { token: operatorToken });
    ok(
      "desactivar operador corta acceso",
      disabled.status === 200 &&
        disabled.json?.data?.active === false &&
        disabledLogin.status === 403 &&
        disabledLogin.json?.error?.code === "USER_DISABLED" &&
        disabledSession.status === 401,
      `login=${disabledLogin.status} session=${disabledSession.status}`,
    );

    const enabled = await request(`/api/v1/team/operators/${operatorId}`, {
      method: "PATCH",
      token,
      body: { active: true },
    });
    ok("reactivar operador", enabled.status === 200 && enabled.json?.data?.active === true);

    const reset = await request(`/api/v1/team/operators/${operatorId}/reset-password`, {
      method: "POST",
      token,
      body: {},
    });
    const tempPassword = reset.json?.data?.password as string | undefined;
    const oldLogin = await login(operatorEmail, "operator1234");
    const tempLogin = tempPassword ? await login(operatorEmail, tempPassword) : null;
    ok(
      "clave temporal reemplaza la anterior",
      reset.status === 200 &&
        Boolean(tempPassword) &&
        oldLogin.status === 401 &&
        tempLogin?.status === 200 &&
        tempLogin?.json?.user?.mustChangePassword === true,
      `old=${oldLogin.status} temp=${tempLogin?.status}`,
    );
    if (!tempPassword || !tempLogin?.json?.token) return;

    const operatorPassword = await request("/api/v1/users/me/password", {
      method: "POST",
      token: tempLogin.json.token,
      body: { currentPassword: tempPassword, newPassword: "operator5678" },
    });
    const operatorMe = await request("/api/v1/users/me", { token: tempLogin.json.token });
    ok(
      "operador cambia su clave",
      operatorPassword.status === 200 && operatorMe.json?.user?.mustChangePassword === false,
    );

    const wrongPassword = await request("/api/v1/users/me/password", {
      method: "POST",
      token,
      body: { currentPassword: "no-es-la-clave", newPassword: "otra12345" },
    });
    ok(
      "cambio de clave exige la actual",
      wrongPassword.status === 401 && wrongPassword.json?.error?.code === "INVALID_PASSWORD",
    );

    const setup = await request("/api/v1/team/security/2fa/setup", {
      method: "POST",
      token,
      body: {},
    });
    const secret = setup.json?.data?.secret as string | undefined;
    ok(
      "2FA entrega secreto y otpauth",
      setup.status === 200 &&
        Boolean(secret) &&
        String(setup.json?.data?.otpauth ?? "").startsWith("otpauth://totp/"),
    );
    if (!secret) return;

    const wrongConfirm = await request("/api/v1/team/security/2fa/confirm", {
      method: "POST",
      token,
      body: { code: "000000" },
    });
    ok(
      "2FA rechaza código incorrecto",
      wrongConfirm.status === 401 && wrongConfirm.json?.error?.code === "INVALID_2FA",
      `status=${wrongConfirm.status}`,
    );

    const code = totp(secret);
    const confirm = await request("/api/v1/team/security/2fa/confirm", {
      method: "POST",
      token,
      body: { code },
    });
    const recoveryCodes = (confirm.json?.data?.recoveryCodes ?? []) as string[];
    ok(
      "2FA activado con códigos de recuperación",
      confirm.status === 200 && recoveryCodes.length === 10,
      `codes=${recoveryCodes.length}`,
    );
    const securityAfter = await request("/api/v1/team/security", { token });
    ok(
      "seguridad refleja 2FA",
      securityAfter.json?.data?.twoFactor === true &&
        securityAfter.json?.data?.recoveryCodesLeft === 10,
      `left=${securityAfter.json?.data?.recoveryCodesLeft}`,
    );

    const pendingLogin = await login(EMAIL, PASSWORD);
    ok(
      "login pide segundo factor",
      pendingLogin.status === 200 && Boolean(pendingLogin.json?.pending2FAToken),
    );
    if (!pendingLogin.json?.pending2FAToken) return;

    const verified = await request("/api/v1/auth/verify-2fa", {
      method: "POST",
      body: { pending2FAToken: pendingLogin.json.pending2FAToken, totpCode: totp(secret) },
    });
    ok("login con TOTP", verified.status === 200 && Boolean(verified.json?.token));

    const recoveryPending = await login(EMAIL, PASSWORD);
    const recoveryVerified = await request("/api/v1/auth/verify-2fa", {
      method: "POST",
      body: { pending2FAToken: recoveryPending.json?.pending2FAToken, totpCode: recoveryCodes[0] },
    });
    ok(
      "login con código de recuperación",
      recoveryVerified.status === 200 && Boolean(recoveryVerified.json?.token),
      `status=${recoveryVerified.status}`,
    );
    const afterRecovery = await request("/api/v1/team/security", { token });
    ok(
      "el código de recuperación se consume",
      afterRecovery.json?.data?.recoveryCodesLeft === 9,
      `left=${afterRecovery.json?.data?.recoveryCodesLeft}`,
    );

    const regenerateWrong = await request("/api/v1/team/security/recovery-codes", {
      method: "POST",
      token,
      body: { password: "otra-clave" },
    });
    ok(
      "regenerar códigos exige la clave",
      regenerateWrong.status === 401 && regenerateWrong.json?.error?.code === "INVALID_PASSWORD",
    );

    const disableWrong = await request("/api/v1/team/security/2fa/disable", {
      method: "POST",
      token,
      body: { password: PASSWORD, code: "000000" },
    });
    ok(
      "desactivar 2FA exige código válido",
      disableWrong.status === 401 && disableWrong.json?.error?.code === "INVALID_2FA",
    );

    const disabled2fa = await request("/api/v1/team/security/2fa/disable", {
      method: "POST",
      token,
      body: { password: PASSWORD, code: recoveryCodes[1] },
    });
    const securityOff = await request("/api/v1/team/security", { token });
    ok(
      "2FA desactivado",
      disabled2fa.status === 200 &&
        securityOff.json?.data?.twoFactor === false &&
        securityOff.json?.data?.recoveryCodesLeft === 0,
    );

    const audit = await request("/api/v1/team/audit?limit=200", { token });
    const actions = ((audit.json?.data ?? []) as Array<{ action: string }>).map((entry) => entry.action);
    ok(
      "auditoría registra el equipo",
      audit.status === 200 &&
        actions.includes("team.operator.create") &&
        actions.includes("team.operator.disable") &&
        actions.includes("team.operator.password.reset") &&
        actions.includes("security.2fa.enable") &&
        actions.includes("security.2fa.disable"),
      `events=${actions.length}`,
    );

    const operatorAudit = await request("/api/v1/team/audit", { token: tempLogin.json.token });
    ok(
      "operador no ve auditoría",
      operatorAudit.status === 403 && operatorAudit.json?.error?.code === "FORBIDDEN",
      `status=${operatorAudit.status}`,
    );

    const adminAuditNoToken = await request("/admin/audit");
    const adminAudit = await request(`/admin/audit?businessId=${encodeURIComponent(businessId)}&limit=50`, {
      admin: true,
    });
    ok(
      "auditoría admin",
      adminAuditNoToken.status === 401 &&
        adminAudit.status === 200 &&
        Array.isArray(adminAudit.json?.audit) &&
        adminAudit.json.audit.length > 0,
      `n=${(adminAudit.json?.audit ?? []).length}`,
    );

    const currentSessions = await request("/api/v1/team/sessions", { token });
    const currentSessionId = ((currentSessions.json?.data ?? []) as Array<{ id: string; current: boolean }>).find(
      (item) => item.current,
    )?.id;
    const currentRevoke = currentSessionId
      ? await request(`/api/v1/team/sessions/${encodeURIComponent(currentSessionId)}`, {
          method: "DELETE",
          token,
        })
      : null;
    const missingRevoke = await request("/api/v1/team/sessions/0000000000000000000000000000000000000000000000000000000000000000", {
      method: "DELETE",
      token,
    });
    ok(
      "no se cierra la sesión actual",
      currentRevoke?.status === 422 && currentRevoke?.json?.error?.code === "VALIDATION",
      `status=${currentRevoke?.status}`,
    );
    ok(
      "sesión inexistente",
      missingRevoke.status === 404 && missingRevoke.json?.error?.code === "NOT_FOUND",
    );

    const me = await request("/api/v1/users/me", { token });
    ok(
      "users/me expone rol y estado",
      me.status === 200 &&
        me.json?.user?.role === "owner" &&
        me.json?.user?.active === true &&
        me.json?.user?.mustChangePassword === false,
      `role=${me.json?.user?.role}`,
    );
  } finally {
    await stop(child);
    rmSync(dir, { recursive: true, force: true });
  }
  if (failures) {
    console.log(`\nFAIL team-e2e (${failures})`);
    if (childLog) console.log(childLog.slice(-4_000));
    process.exit(1);
  }
  console.log("\nPASS team-e2e");
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
