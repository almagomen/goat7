import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const BASE = process.env.BASE ?? "http://127.0.0.1:8799";
const CODE_FILE = resolve(process.env.EMAIL_CODE_FILE ?? "./data/email-codes.log");

interface Json {
  [key: string]: unknown;
}

async function call(
  method: string,
  path: string,
  body?: unknown,
  token?: string,
): Promise<{ status: number; json: Json; text: string }> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: Json = {};
  try {
    json = text ? (JSON.parse(text) as Json) : {};
  } catch {
    json = {};
  }
  return { status: response.status, json, text };
}

function codeFor(email: string): string {
  if (!existsSync(CODE_FILE)) throw new Error(`no existe ${CODE_FILE}`);
  const lines = readFileSync(CODE_FILE, "utf8").trim().split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const parts = lines[index].trim().split(/\s+/);
    if (parts.length >= 3 && parts[1] === email) return parts[2];
  }
  throw new Error(`sin código para ${email} en ${CODE_FILE}`);
}

function pair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function main(): Promise<void> {
  const demo = await call("POST", "/api/v1/auth/login", {
    email: "demo@goat7.local",
    password: "demo1234",
  });
  assert(demo.status === 200 && typeof demo.json.token === "string", "login demo");
  const demoToken = demo.json.token as string;

  const page = await fetch(
    `${BASE}/autorizar-app?challenge=${"A".repeat(43)}&state=state123&puerto=5555&equipo=PC-TEST`,
  );
  assert(page.status === 200, "GET /autorizar-app");
  const pageHtml = await page.text();
  assert(pageHtml.includes("Autorizar este equipo"), "html autorizar");

  const registerPage = await fetch(`${BASE}/register?challenge=${"A".repeat(43)}&state=state123&puerto=5555`);
  assert(registerPage.status === 200, "GET /register");
  assert((await registerPage.text()).includes("Crear cuenta"), "html register");

  const send = await call("POST", "/api/v1/users/me/2fa/send-email-code", {}, demoToken);
  assert(send.status === 200 && send.json.success === true, "send-email-code");

  const limited = await call("POST", "/api/v1/users/me/2fa/send-email-code", {}, demoToken);
  assert(limited.status === 429, "rate limit");
  assert(typeof limited.json.remainingSeconds === "number", "remainingSeconds");

  const badChallenge = await call(
    "POST",
    "/api/v1/auth/desktop/authorize",
    { challenge: "corto", twoFactorCode: "000000" },
    demoToken,
  );
  assert(badChallenge.status === 400, "challenge inválido");

  const wrong = await call(
    "POST",
    "/api/v1/auth/desktop/authorize",
    { challenge: pair().challenge, twoFactorCode: "999999" },
    demoToken,
  );
  assert(wrong.status === 401, "2FA inválido");

  const emailCode = codeFor("demo@goat7.local");
  const { verifier, challenge } = pair();
  const authorize = await call(
    "POST",
    "/api/v1/auth/desktop/authorize",
    { challenge, twoFactorCode: emailCode },
    demoToken,
  );
  assert(authorize.status === 200 && typeof authorize.json.code === "string", "desktop/authorize");
  const code = authorize.json.code as string;
  assert(code.length === 43, `código de 43 chars (vino ${code.length})`);

  const exchange = await call("POST", "/api/v1/auth/desktop/token", { code, verifier });
  assert(exchange.status === 200, "desktop/token");
  assert(typeof exchange.json.accessToken === "string", "accessToken");
  assert(typeof exchange.json.refreshToken === "string", "refreshToken");

  const reuse = await call("POST", "/api/v1/auth/desktop/token", { code, verifier });
  assert(reuse.status === 401, "code one-time");

  const me = await call("GET", "/api/v1/users/me", undefined, demoToken);
  assert(me.status === 200, "users/me con sesión");

  const cancel = await call("DELETE", "/api/desktop-app/authorize-request", undefined, demoToken);
  assert(cancel.status === 204, "cancel 204");

  const email = `flow-${Date.now()}@test.local`;
  const register = await call("POST", "/api/auth/register", {
    firstName: "Flow",
    lastName: "Test",
    email,
    password: "flowtest123",
    country: "VE",
    phone: "+580000000000",
  });
  assert(register.status === 201 && typeof register.json.token === "string", "register");
  const userToken = register.json.token as string;

  const sendUser = await call("POST", "/api/v1/users/me/2fa/send-email-code", {}, userToken);
  assert(sendUser.status === 200, "send código usuario nuevo");
  const userCode = codeFor(email);
  const userPair = pair();
  const userAuthorize = await call(
    "POST",
    "/api/v1/auth/desktop/authorize",
    { challenge: userPair.challenge, twoFactorCode: userCode },
    userToken,
  );
  assert(userAuthorize.status === 200, "authorize usuario nuevo");
  const userExchange = await call("POST", "/api/v1/auth/desktop/token", {
    code: userAuthorize.json.code,
    verifier: userPair.verifier,
  });
  assert(userExchange.status === 200, "exchange usuario nuevo");

  console.log("desktop flow ok");
  console.log(`demo code=${code.slice(0, 6)}… access=${String(exchange.json.accessToken).slice(0, 8)}…`);
  console.log(`register=${email} code=${userCode}`);
}

await main();
