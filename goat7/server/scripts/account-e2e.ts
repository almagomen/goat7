import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = Number(process.env.MICRO_PORT ?? 18881);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = "account-admin-token";
const EMAIL = "cuenta-e2e@goat7.local";
const PASSWORD = "owner1234";
const NEW_EMAIL = "cuenta-nueva@goat7.local";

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
      TRIAL_PLAN_CODE: "pro",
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

function notificationTitles(payload: any): string[] {
  return ((payload?.data?.items ?? []) as Array<{ title: string }>).map((item) => item.title);
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "s5-account-"));
  const dbPath = join(dir, "account.db");
  const child = bootMicro(dbPath);
  try {
    ok("micro arriba", await waitForHealth());

    const register = await request("/api/auth/register", {
      method: "POST",
      body: {
        email: EMAIL,
        password: PASSWORD,
        firstName: "Cuenta",
        lastName: "E2E",
        phone: "+584141234567",
        country: "ve",
      },
    });
    let token = register.json?.token as string | undefined;
    const businessId = register.json?.user?.businessId as string | undefined;
    ok(
      "registro del dueño con datos",
      register.status === 201 &&
        Boolean(token) &&
        register.json?.user?.firstName === "Cuenta" &&
        register.json?.user?.country === "VE" &&
        Boolean(businessId),
      `country=${register.json?.user?.country}`,
    );
    if (!token || !businessId) return;

    const unauthorized = await request("/api/v1/profile");
    ok("perfil sin sesión", unauthorized.status === 401 && unauthorized.json?.error?.code === "UNAUTHORIZED");

    const profile = await request("/api/v1/profile", { token });
    ok(
      "perfil inicial",
      profile.status === 200 &&
        profile.json?.data?.email === EMAIL &&
        profile.json?.data?.role === "owner" &&
        profile.json?.data?.firstName === "Cuenta" &&
        profile.json?.data?.lastLoginAt,
      `name=${profile.json?.data?.firstName} last=${profile.json?.data?.lastLoginAt}`,
    );

    const updated = await request("/api/v1/profile", {
      method: "PATCH",
      token,
      body: {
        firstName: "Dueño",
        lastName: "Silver",
        phone: "+58 414-1234567",
        country: "ve",
        timezone: "America/Caracas",
        businessName: "Operaciones Silver",
      },
    });
    ok(
      "perfil actualizado",
      updated.status === 200 &&
        updated.json?.data?.firstName === "Dueño" &&
        updated.json?.data?.country === "VE" &&
        updated.json?.data?.timezone === "America/Caracas" &&
        updated.json?.data?.business?.name === "Operaciones Silver",
      `business=${updated.json?.data?.business?.name}`,
    );

    const badCountry = await request("/api/v1/profile", {
      method: "PATCH",
      token,
      body: { country: "VEN" },
    });
    ok(
      "país inválido",
      badCountry.status === 422 && badCountry.json?.error?.code === "VALIDATION",
      `status=${badCountry.status}`,
    );

    const bob = await request("/api/auth/register", {
      method: "POST",
      body: { email: "bob-e2e@goat7.local", password: "bob12345", firstName: "Bob" },
    });
    ok("segundo negocio registrado", bob.status === 201);

    const wrongPassword = await request("/api/v1/profile/email", {
      method: "POST",
      token,
      body: { email: NEW_EMAIL, password: "no-es-la-clave" },
    });
    ok(
      "cambio de email exige la clave",
      wrongPassword.status === 401 && wrongPassword.json?.error?.code === "INVALID_PASSWORD",
    );

    const takenEmail = await request("/api/v1/profile/email", {
      method: "POST",
      token,
      body: { email: "bob-e2e@goat7.local", password: PASSWORD },
    });
    ok(
      "email ocupado",
      takenEmail.status === 409 && takenEmail.json?.error?.code === "EMAIL_TAKEN",
      `status=${takenEmail.status}`,
    );

    const changedEmail = await request("/api/v1/profile/email", {
      method: "POST",
      token,
      body: { email: NEW_EMAIL, password: PASSWORD },
    });
    const oldLogin = await login(EMAIL, PASSWORD);
    const newLogin = await login(NEW_EMAIL, PASSWORD);
    ok(
      "email cambiado",
      changedEmail.status === 200 &&
        changedEmail.json?.data?.email === NEW_EMAIL &&
        oldLogin.status === 401 &&
        newLogin.status === 200,
      `old=${oldLogin.status} new=${newLogin.status}`,
    );

    const operatorEmail = "operador-cuenta@goat7.local";
    const operator = await request("/api/v1/team/operators", {
      method: "POST",
      token,
      body: { email: operatorEmail, password: "operator1234", role: "operator" },
    });
    ok(
      "operador creado",
      operator.status === 201 && Boolean(operator.json?.data?.id),
      `status=${operator.status}`,
    );

    const inbox = await request("/api/v1/notifications?limit=50", { token });
    const createdNotice = ((inbox.json?.data?.items ?? []) as Array<{ kind: string; title: string }>).find(
      (item) => item.kind === "security" && item.title === "Operador creado",
    );
    ok(
      "alta de operador notifica seguridad",
      inbox.status === 200 && Boolean(createdNotice) && inbox.json?.data?.unreadCount >= 1,
      `unread=${inbox.json?.data?.unreadCount}`,
    );

    const unread = await request("/api/v1/notifications/unread-count", { token });
    ok(
      "contador de no leídas",
      unread.status === 200 && unread.json?.data?.unreadCount === inbox.json?.data?.unreadCount,
      `count=${unread.json?.data?.unreadCount}`,
    );

    const firstNotification = inbox.json?.data?.items?.[0];
    const readOne = firstNotification
      ? await request(`/api/v1/notifications/${encodeURIComponent(firstNotification.id)}/read`, {
          method: "POST",
          token,
          body: {},
        })
      : null;
    const missingRead = await request("/api/v1/notifications/ntf_inexistente/read", {
      method: "POST",
      token,
      body: {},
    });
    ok(
      "marcar una notificación",
      readOne?.status === 200 &&
        readOne?.json?.data?.unreadCount === inbox.json?.data?.unreadCount - 1 &&
        missingRead.status === 404 &&
        missingRead.json?.error?.code === "NOT_FOUND",
      `unread=${readOne?.json?.data?.unreadCount}`,
    );

    const readAll = await request("/api/v1/notifications/read-all", {
      method: "POST",
      token,
      body: {},
    });
    const unreadAfter = await request("/api/v1/notifications/unread-count", { token });
    ok(
      "marcar todas",
      readAll.status === 200 &&
        readAll.json?.data?.read >= 1 &&
        unreadAfter.json?.data?.unreadCount === 0,
      `read=${readAll.json?.data?.read}`,
    );

    const prefs = await request("/api/v1/notifications/preferences", {
      method: "PUT",
      token,
      body: { inapp: { orders: false }, email: { orders: true } },
    });
    const prefsRead = await request("/api/v1/notifications/preferences", { token });
    ok(
      "preferencias de avisos",
      prefs.status === 200 &&
        prefsRead.json?.data?.inapp?.orders === false &&
        prefsRead.json?.data?.email?.orders === true &&
        prefsRead.json?.data?.inapp?.security === true,
      `orders=${prefsRead.json?.data?.inapp?.orders}`,
    );

    const operatorLogin = await login(operatorEmail, "operator1234");
    const operatorToken = operatorLogin.json?.token as string | undefined;
    ok(
      "operador entra",
      operatorLogin.status === 200 && Boolean(operatorToken) && operatorLogin.json?.user?.role === "operator",
    );
    if (!operatorToken) return;

    const operatorProfile = await request("/api/v1/profile", { token: operatorToken });
    ok(
      "operador ve su perfil",
      operatorProfile.status === 200 && operatorProfile.json?.data?.email === operatorEmail,
    );

    const operatorBusiness = await request("/api/v1/profile", {
      method: "PATCH",
      token: operatorToken,
      body: { businessName: "Negocio ajeno" },
    });
    ok(
      "operador no cambia el negocio",
      operatorBusiness.status === 403 && operatorBusiness.json?.error?.code === "FORBIDDEN",
      `status=${operatorBusiness.status}`,
    );

    const operatorKyc = await request("/api/v1/kyc/submissions", {
      method: "POST",
      token: operatorToken,
      body: {
        level: 1,
        legalName: "Operador",
        documentType: "cedula",
        documentNumber: "V12345678",
        country: "VE",
      },
    });
    ok(
      "operador no envía KYC",
      operatorKyc.status === 403 && operatorKyc.json?.error?.code === "FORBIDDEN",
    );

    const kycEmpty = await request("/api/v1/kyc", { token });
    ok(
      "KYC del plan pro",
      kycEmpty.status === 200 &&
        kycEmpty.json?.data?.limit === 3 &&
        kycEmpty.json?.data?.approvedLevels === 0 &&
        (kycEmpty.json?.data?.levels ?? []).length === 3,
      `limit=${kycEmpty.json?.data?.limit}`,
    );

    const kycBase = {
      legalName: "Dueño Silver",
      documentType: "cedula",
      documentNumber: "V-12345678",
      country: "VE",
      phone: "+584141234567",
    };

    const levelOne = await request("/api/v1/kyc/submissions", {
      method: "POST",
      token,
      body: { ...kycBase, level: 1, notes: "Titular del negocio" },
    });
    const levelOneId = levelOne.json?.data?.id as string | undefined;
    ok(
      "KYC nivel 1 enviado",
      levelOne.status === 201 &&
        levelOne.json?.data?.status === "pending" &&
        levelOne.json?.data?.documentNumber.includes("5678") &&
        Boolean(levelOneId),
      `status=${levelOne.json?.data?.status}`,
    );
    if (!levelOneId) return;

    const duplicate = await request("/api/v1/kyc/submissions", {
      method: "POST",
      token,
      body: { ...kycBase, level: 1 },
    });
    ok(
      "no se duplica un nivel pendiente",
      duplicate.status === 409 && duplicate.json?.error?.code === "KYC_PENDING",
      `status=${duplicate.status}`,
    );

    const levelTwoNoAddress = await request("/api/v1/kyc/submissions", {
      method: "POST",
      token,
      body: { ...kycBase, level: 2 },
    });
    ok(
      "nivel 2 exige dirección",
      levelTwoNoAddress.status === 422 && levelTwoNoAddress.json?.error?.code === "VALIDATION",
    );

    const levelTwo = await request("/api/v1/kyc/submissions", {
      method: "POST",
      token,
      body: {
        ...kycBase,
        level: 2,
        address: "Av. Principal, Torre Silver, piso 4",
      },
    });
    const levelTwoId = levelTwo.json?.data?.id as string | undefined;
    ok("KYC nivel 2 enviado", levelTwo.status === 201 && Boolean(levelTwoId), `status=${levelTwo.status}`);
    if (!levelTwoId) return;

    const levelThreeNoFunds = await request("/api/v1/kyc/submissions", {
      method: "POST",
      token,
      body: { ...kycBase, level: 3 },
    });
    ok(
      "nivel 3 exige origen de fondos",
      levelThreeNoFunds.status === 422 && levelThreeNoFunds.json?.error?.code === "VALIDATION",
    );

    const levelFour = await request("/api/v1/kyc/submissions", {
      method: "POST",
      token,
      body: { ...kycBase, level: 4, sourceOfFunds: "Ventas" },
    });
    ok(
      "nivel fuera de rango",
      levelFour.status === 422 && levelFour.json?.error?.code === "VALIDATION",
    );

    const adminNoToken = await request("/admin/kyc");
    const pendingList = await request(`/admin/kyc?status=pending&businessId=${encodeURIComponent(businessId)}`, {
      admin: true,
    });
    ok(
      "admin lista pendientes",
      adminNoToken.status === 401 &&
        pendingList.status === 200 &&
        (pendingList.json?.kyc ?? []).length === 2 &&
        pendingList.json?.kyc?.[0]?.documentNumberFull,
      `n=${(pendingList.json?.kyc ?? []).length}`,
    );

    const approved = await request(`/admin/kyc/${encodeURIComponent(levelOneId)}/review`, {
      method: "POST",
      admin: true,
      body: { status: "approved", notes: "Documento legible" },
    });
    const rejected = await request(`/admin/kyc/${encodeURIComponent(levelTwoId)}/review`, {
      method: "POST",
      admin: true,
      body: { status: "rejected", notes: "Comprobante vencido" },
    });
    const reviewAgain = await request(`/admin/kyc/${encodeURIComponent(levelOneId)}/review`, {
      method: "POST",
      admin: true,
      body: { status: "approved" },
    });
    ok(
      "admin aprueba y rechaza KYC",
      approved.status === 200 &&
        approved.json?.kyc?.status === "approved" &&
        rejected.status === 200 &&
        rejected.json?.kyc?.status === "rejected" &&
        reviewAgain.status === 409 &&
        reviewAgain.json?.error?.code === "KYC_ALREADY_REVIEWED",
      `approved=${approved.status} rejected=${rejected.status} again=${reviewAgain.status}`,
    );

    const kycAfter = await request("/api/v1/kyc", { token });
    const levelTwoAfter = (kycAfter.json?.data?.levels ?? []).find((level: any) => level.level === 2);
    ok(
      "KYC refleja la revisión",
      kycAfter.json?.data?.approvedLevels === 1 &&
        levelTwoAfter?.status === "rejected" &&
        levelTwoAfter?.submission?.reviewNotes === "Comprobante vencido",
      `approved=${kycAfter.json?.data?.approvedLevels} level2=${levelTwoAfter?.status}`,
    );

    const resubmit = await request("/api/v1/kyc/submissions", {
      method: "POST",
      token,
      body: {
        ...kycBase,
        level: 2,
        address: "Av. Principal, Torre Silver, piso 4",
        notes: "Comprobante actualizado",
      },
    });
    ok(
      "reenviar un nivel rechazado",
      resubmit.status === 201 && resubmit.json?.data?.status === "pending",
      `status=${resubmit.status}`,
    );

    const approvedList = await request(`/admin/kyc?status=approved&businessId=${encodeURIComponent(businessId)}`, {
      admin: true,
    });
    ok(
      "filtro admin por estado",
      approvedList.status === 200 &&
        (approvedList.json?.kyc ?? []).length === 1 &&
        approvedList.json?.kyc?.[0]?.status === "approved",
      `n=${(approvedList.json?.kyc ?? []).length}`,
    );

    const checkout = await request("/api/v1/subscription/checkout", {
      method: "POST",
      token,
      body: { planCode: "pro", provider: "manual" },
    });
    const invoiceId = checkout.json?.data?.invoice?.id as string | undefined;
    ok(
      "checkout manual pendiente",
      checkout.status === 200 && checkout.json?.data?.invoice?.status === "pending" && Boolean(invoiceId),
      `status=${checkout.status}`,
    );
    if (!invoiceId) return;
    const confirmed = await request("/admin/invoices/confirm", {
      method: "POST",
      admin: true,
      body: { invoiceId },
    });
    const billingInbox = await request("/api/v1/notifications?limit=100", { token });
    const billingNotice = ((billingInbox.json?.data?.items ?? []) as Array<{ kind: string; title: string }>).find(
      (item) => item.kind === "billing" && item.title === "Pago confirmado",
    );
    ok(
      "pago confirmado notifica",
      confirmed.status === 200 && confirmed.json?.invoice?.status === "paid" && Boolean(billingNotice),
      `status=${confirmed.status}`,
    );

    const kycTitles = notificationTitles(billingInbox.json);
    ok(
      "avisos de KYC",
      kycTitles.includes("KYC enviado") && kycTitles.includes("KYC aprobado") && kycTitles.includes("KYC rechazado"),
      `titles=${kycTitles.length}`,
    );

    const audit = await request("/api/v1/team/audit?limit=200", { token });
    const actions = ((audit.json?.data ?? []) as Array<{ action: string }>).map((entry) => entry.action);
    ok(
      "auditoría de cuenta",
      audit.status === 200 &&
        actions.includes("profile.update") &&
        actions.includes("profile.email") &&
        actions.includes("profile.notifications") &&
        actions.includes("kyc.submit") &&
        actions.includes("kyc.review"),
      `events=${actions.length}`,
    );

    const auditKyc = await request(`/admin/audit?businessId=${encodeURIComponent(businessId)}&action=kyc.review`, {
      admin: true,
    });
    ok(
      "auditoría admin de KYC",
      auditKyc.status === 200 &&
        Array.isArray(auditKyc.json?.audit) &&
        auditKyc.json.audit.some((entry: any) => entry.action === "kyc.review"),
      `n=${(auditKyc.json?.audit ?? []).length}`,
    );

    const me = await request("/api/v1/users/me", { token });
    ok(
      "users/me incluye perfil",
      me.status === 200 &&
        me.json?.user?.email === NEW_EMAIL &&
        me.json?.user?.firstName === "Dueño" &&
        me.json?.user?.country === "VE",
      `email=${me.json?.user?.email}`,
    );
  } finally {
    await stop(child);
    rmSync(dir, { recursive: true, force: true });
  }
  if (failures) {
    console.log(`\nFAIL account-e2e (${failures})`);
    if (childLog) console.log(childLog.slice(-4_000));
    process.exit(1);
  }
  console.log("\nPASS account-e2e");
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
