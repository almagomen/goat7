import type { IncomingMessage, ServerResponse } from "node:http";
import { randomInt, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  adminAuthorized,
  bumpPending2faAttempts,
  consumePending2fa,
  createDesktopCode,
  createPending2fa,
  createSession,
  exchangeDesktopCode,
  hashPassword,
  issueDeviceTokens,
  issueEmailCode,
  lastEmailCodeAt,
  pending2faUser,
  refreshTokens,
  revokeAllSessions,
  revokeRefresh,
  revokeSession,
  verifyAccess,
  verifyEmailCode,
  verifyPassword,
  verifySession,
  type EmailCodeCheck,
} from "./auth.ts";
import { config } from "./config.ts";
import { all, audit, newId, nowIso, one, run, tx } from "./db.ts";
import { logEmailCode } from "./mail.ts";
import { creditsView, ledger, topUp, verifyLedger } from "./credits.ts";
import { generateTotpSecret, verifyTotp } from "./totp.ts";
import { bankByProvider, railDef, railsForProvider, BANK_CATALOG } from "./rails.ts";
import { DEMO_BANK_HTML } from "./demo-bank.ts";
import { handleBinance } from "./binance-http.ts";
import { handleRecon } from "./recon-http.ts";
import { handleP2p } from "./p2p-http.ts";
import { handleChat } from "./chat-http.ts";
import { handleAds } from "./ads-http.ts";
import { handleBilling } from "./billing-http.ts";
import { handleAccount } from "./account-http.ts";
import { notifyUser } from "./account.ts";
import { handleTeam, sessionMeta } from "./team-http.ts";
import { channelConfigured, sendEmailNow } from "./delivery.ts";
import { checkLimit, clearLimit, recordFailure } from "./rate-limit.ts";
import { verifySecondFactor } from "./team.ts";
import { ensureSubscription, summary as subscriptionSummary } from "./subscriptions.ts";
import {
  publicKeyConfigured,
  publishManifest,
  readManifest,
  resolveUpdateRequest,
  signingKeyConfigured,
} from "./updates.ts";
import type { Orchestrator } from "./orchestrator.ts";
import type { RailDef } from "./protocol.ts";

const MAX_BODY = 1_000_000;

interface UserRow {
  id: string;
  business_id: string;
  email: string;
  password_hash: string;
  role: string;
  totp_secret: string | null;
  active: number;
  must_change_password: number;
  first_name: string | null;
  last_name: string | null;
  phone: string | null;
  country: string | null;
  timezone: string | null;
}

interface BusinessRow {
  id: string;
  name: string;
  plan_name: string | null;
  plan_status: string;
  plan_end: string | null;
  credit_balance: number;
  credit_low: number;
  fee_minor: number;
  payments_enabled: number;
  twofa_method: string | null;
  thresholds: string;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "authorization, content-type",
    "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  });
  res.end(payload);
}

function html(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

function file(res: ServerResponse, path: string, contentType: string): void {
  const data = readFileSync(path);
  res.writeHead(200, {
    "content-type": contentType,
    "content-length": data.byteLength,
    "cache-control": "no-store",
  });
  res.end(data);
}

let cachedPanel: string | null = null;

function panelHtml(): string {
  if (!cachedPanel) {
    cachedPanel = readFileSync(new URL("./panel.html", import.meta.url), "utf8");
  }
  return cachedPanel;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY) throw new Error("body demasiado grande");
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readBody(req);
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("body debe ser un objeto JSON");
  }
  return parsed as Record<string, unknown>;
}

function bearer(req: IncomingMessage): string {
  const raw = req.headers.authorization;
  if (!raw) return "";
  return raw.startsWith("Bearer ") ? raw.slice(7) : raw;
}

function str(value: unknown, field: string, max = 500): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`campo ${field} requerido`);
  }
  return value.trim().slice(0, max);
}

function optStr(value: unknown, max = 500): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  return value.trim().slice(0, max);
}

function int(value: unknown, field: string): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(parsed)) throw new Error(`campo ${field} debe ser entero`);
  return parsed;
}

function userPublic(row: UserRow) {
  return {
    id: row.id,
    email: row.email,
    role: row.role,
    businessId: row.business_id,
    active: row.active !== 0,
    mustChangePassword: row.must_change_password === 1,
    firstName: row.first_name ?? "",
    lastName: row.last_name ?? "",
    phone: row.phone ?? "",
    country: row.country ?? "",
    timezone: row.timezone ?? "",
  };
}

function tokensJson(tokens: {
  access: string;
  accessExpires: string;
  refresh: string;
  refreshExpires: string;
}) {
  return {
    accessToken: tokens.access,
    accessExpiresAt: tokens.accessExpires,
    refreshToken: tokens.refresh,
    refreshExpiresAt: tokens.refreshExpires,
  };
}

function userById(id: string): UserRow | undefined {
  return one<UserRow>("SELECT * FROM users WHERE id = ?", id);
}

function userByEmail(email: string): UserRow | undefined {
  return one<UserRow>("SELECT * FROM users WHERE email = ?", email.toLowerCase());
}

function checkTotp(row: UserRow, code: unknown): boolean {
  const dev = process.env.DEV_2FA_CODE;
  if (dev && typeof code === "string" && code === dev) return true;
  if (!row.totp_secret) return true;
  if (typeof code !== "string") return false;
  return verifyTotp(row.totp_secret, code);
}

function checkLoginSecondFactor(row: UserRow, code: unknown): boolean {
  const dev = process.env.DEV_2FA_CODE;
  if (dev && typeof code === "string" && code === dev) return true;
  if (typeof code !== "string" || code.trim() === "") return false;
  return verifySecondFactor(row.id, code.trim());
}

function isLoopbackRedirect(uri: string): boolean {
  try {
    const url = new URL(uri);
    if (url.protocol !== "http:") return false;
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") return false;
    return url.pathname === "/callback";
  } catch {
    return false;
  }
}

function authorizePage(params: URLSearchParams, error = ""): string {
  const redirect = params.get("redirect_uri") ?? "";
  const state = params.get("state") ?? "";
  const challenge = params.get("code_challenge") ?? "";
  const method = params.get("code_challenge_method") ?? "S256";
  const escape = (value: string) =>
    value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>GOAT7 — autorizar equipo</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0b0d10; color: #e6e8eb;
         font: 15px/1.5 system-ui, -apple-system, Segoe UI, sans-serif; }
  form { width: 360px; padding: 28px; border: 1px solid #232830; border-radius: 14px; background: #12151a; }
  h1 { margin: 0 0 4px; font-size: 20px; }
  p { margin: 0 0 20px; color: #8b93a1; font-size: 13px; }
  label { display: block; margin: 14px 0 6px; font-size: 13px; color: #b6bdc9; }
  input { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #2b313b;
          background: #0d1014; color: #e6e8eb; font: inherit; }
  button { width: 100%; margin-top: 20px; padding: 11px; border: 0; border-radius: 8px; background: #3b82f6;
           color: white; font: inherit; font-weight: 600; cursor: pointer; }
  .err { color: #f87171; font-size: 13px; min-height: 18px; margin-top: 12px; }
  .meta { margin-top: 16px; font-size: 12px; color: #6b7280; word-break: break-all; }
</style>
</head>
<body>
<form method="post" action="/oauth/authorize">
  <h1>Autorizar GOAT7</h1>
  <p>Ingresá tu cuenta para vincular este equipo.</p>
  <input type="hidden" name="redirect_uri" value="${escape(redirect)}">
  <input type="hidden" name="state" value="${escape(state)}">
  <input type="hidden" name="code_challenge" value="${escape(challenge)}">
  <input type="hidden" name="code_challenge_method" value="${escape(method)}">
  <label for="email">Email</label>
  <input id="email" name="email" type="email" autocomplete="username" required>
  <label for="password">Contraseña</label>
  <input id="password" name="password" type="password" autocomplete="current-password" required>
  <label for="totp">Código de verificación (si tenés 2FA)</label>
  <input id="totp" name="totp" inputmode="numeric" autocomplete="one-time-code" maxlength="6">
  <div class="err">${escape(error)}</div>
  <button type="submit">Autorizar</button>
  <div class="meta">redirige a ${escape(redirect)}</div>
</form>
</body>
</html>`;
}

function pageShell(title: string, body: string, script: string): string {
  return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #060b1f; color: #f7f9fc;
         font: 15px/1.5 system-ui, -apple-system, Segoe UI, sans-serif; }
  .card { width: 400px; max-width: calc(100vw - 32px); padding: 28px; border: 1px solid #23325e;
          border-radius: 14px; background: #0a1230; }
  .brand { color: #2ebbff; font-size: 13px; letter-spacing: .4px; }
  h1 { margin: 6px 0 6px; font-size: 21px; }
  p { margin: 0 0 14px; color: #a8b3d1; font-size: 13px; }
  label { display: block; margin: 14px 0 6px; font-size: 12px; color: #a8b3d1; }
  input { width: 100%; padding: 10px 12px; border-radius: 8px; border: 1px solid #2e437a;
          background: #060b1f; color: #f7f9fc; font: inherit; }
  textarea { width: 100%; min-height: 120px; resize: vertical; padding: 10px 12px; border-radius: 8px;
             border: 1px solid #2e437a; background: #060b1f; color: #f7f9fc; font: inherit; }
  input:focus, textarea:focus { outline: none; border-color: #2ebbff; }
  button { width: 100%; margin-top: 16px; padding: 11px; border: 0; border-radius: 8px;
           background: #2d6bff; color: #fff; font: inherit; font-weight: 700; cursor: pointer; }
  button:disabled { opacity: .55; cursor: default; }
  .err { color: #fb7185; font-size: 13px; min-height: 18px; margin-top: 10px; }
  .hint { color: #6b7a9f; font-size: 12px; margin-top: 10px; }
  .who { color: #a8b3d1; font-size: 12px; }
  a { color: #2ebbff; text-decoration: none; }
  .ok { color: #16d98a; }
</style>
</head>
<body>
<div class="card">
<div class="brand">goat7</div>
${body}
<div id="err" class="err"></div>
</div>
<script>${script}</script>
</body>
</html>`;
}

const AUTH_BODY = `
<h1>Autorizar este equipo</h1>
<p>Conectá <b id="equipo">este equipo</b> a tu cuenta de GOAT7.</p>

<section id="login">
  <label for="email">Email</label>
  <input id="email" type="email" autocomplete="username" required>
  <label for="password">Contraseña</label>
  <input id="password" type="password" autocomplete="current-password" required>
  <div id="totpBox" hidden>
    <label for="totp">Código 2FA · app autenticadora</label>
    <input id="totp" inputmode="numeric" autocomplete="one-time-code" maxlength="6">
  </div>
  <button id="loginBtn">Entrar</button>
</section>

<section id="auth" hidden>
  <p class="who">Sesión: <span id="who"></span> · <a href="#" id="logout">cambiar</a></p>
  <button id="sendBtn">Enviar código por email</button>
  <p id="sent" class="hint" hidden>Te mandamos un código de 6 dígitos. En el clone queda en <code>data/email-codes.log</code> y en la consola del servidor.</p>
  <label for="code">Código del email</label>
  <input id="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6">
  <button id="authBtn">Autorizar equipo</button>
  <p class="hint">¿No es tu equipo? <a href="#" id="cancel">cancelar</a></p>
</section>

<section id="done" hidden>
  <h1 class="ok">Listo</h1>
  <p>Volvé a la app de escritorio para terminar de conectarte.</p>
</section>
`;

const AUTH_SCRIPT = `
(function () {
  'use strict';
  var q = new URLSearchParams(location.search);
  var challenge = q.get('challenge') || '';
  var state = q.get('state') || '';
  var puerto = q.get('puerto') || '';
  var KEY = 's5_session';
  var token = sessionStorage.getItem(KEY) || '';
  var pending = '';
  function el(id) { return document.getElementById(id); }
  function err(msg) { el('err').textContent = msg || ''; }
  function show(id) {
    ['login', 'auth', 'done'].forEach(function (k) { el(k).hidden = k !== id; });
  }
  function headers() {
    var h = { 'content-type': 'application/json' };
    if (token) h.authorization = 'Bearer ' + token;
    return h;
  }
  function call(path, opts) {
    opts = opts || {};
    opts.headers = headers();
    return fetch(path, opts).then(function (r) {
      return r.text().then(function (t) {
        var body = {};
        try { body = t ? JSON.parse(t) : {}; } catch (e) { body = {}; }
        if (!r.ok) {
          var error = new Error((body.error && body.error.message) || ('HTTP ' + r.status));
          error.status = r.status;
          error.body = body;
          throw error;
        }
        return body;
      });
    });
  }
  function who() {
    return call('/api/v1/users/me').then(function (b) {
      el('who').textContent = (b.user && b.user.email) || '';
      show('auth');
    });
  }
  function afterLogin(b) {
    if (b.requiresPhoneSetup) {
      err('Tu cuenta necesita completar la verificación de teléfono en la web.');
      return;
    }
    if (!b.token) { err('Respuesta inesperada del login.'); return; }
    token = b.token;
    sessionStorage.setItem(KEY, token);
    return who();
  }
  function doLogin() {
    err('');
    var email = el('email').value.trim();
    var password = el('password').value;
    call('/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: email, password: password })
    }).then(function (b) {
      if (b.pending2FAToken) {
        pending = b.pending2FAToken;
        el('totpBox').hidden = false;
        err('Ingresá el código de tu app autenticadora.');
        return;
      }
      return afterLogin(b);
    }).catch(function (e) { err(e.message); });
  }
  function doTotp() {
    err('');
    call('/api/v1/auth/verify-2fa', {
      method: 'POST',
      body: JSON.stringify({ pending2FAToken: pending, totpCode: el('totp').value.trim() })
    }).then(afterLogin).catch(function (e) { err(e.message); });
  }
  function sendCode() {
    err('');
    el('sent').hidden = true;
    call('/api/v1/users/me/2fa/send-email-code', { method: 'POST', body: '{}' })
      .then(function () { el('sent').hidden = false; })
      .catch(function (e) {
        if (e.status === 429 && e.body.remainingSeconds) {
          err('Esperá ' + e.body.remainingSeconds + 's para pedir otro código.');
        } else {
          err(e.message);
        }
      });
  }
  function authorize() {
    err('');
    call('/api/v1/auth/desktop/authorize', {
      method: 'POST',
      body: JSON.stringify({ challenge: challenge, twoFactorCode: el('code').value.trim() })
    }).then(function (b) {
      if (!b.code) { err('El servidor no devolvió el código.'); return; }
      show('done');
      var url = 'http://127.0.0.1:' + encodeURIComponent(puerto) +
        '/callback?code=' + encodeURIComponent(b.code) +
        '&state=' + encodeURIComponent(state);
      setTimeout(function () { location.replace(url); }, 400);
    }).catch(function (e) { err(e.message); });
  }
  el('equipo').textContent = q.get('equipo') || 'este equipo';
  el('loginBtn').onclick = function () { if (pending) { doTotp(); } else { doLogin(); } };
  el('sendBtn').onclick = sendCode;
  el('authBtn').onclick = authorize;
  el('logout').onclick = function (ev) {
    ev.preventDefault();
    sessionStorage.removeItem(KEY);
    token = '';
    pending = '';
    el('totpBox').hidden = true;
    show('login');
  };
  el('cancel').onclick = function (ev) {
    ev.preventDefault();
    if (token) {
      fetch('/api/desktop-app/authorize-request', { method: 'DELETE', headers: headers() });
    }
    show('login');
    err('Autorización cancelada. Podés cerrar esta pestaña.');
  };
  if (token) {
    who().catch(function () {
      sessionStorage.removeItem(KEY);
      token = '';
      show('login');
    });
  } else {
    show('login');
  }
})();
`;

const REGISTER_BODY = `
<h1>Crear cuenta</h1>
<p>Después de crearla volvés acá para autorizar este equipo.</p>
<section id="reg">
  <label for="firstName">Nombre</label>
  <input id="firstName" autocomplete="given-name">
  <label for="lastName">Apellido</label>
  <input id="lastName" autocomplete="family-name">
  <label for="email">Email</label>
  <input id="email" type="email" autocomplete="email" required>
  <label for="password">Contraseña (mínimo 8)</label>
  <input id="password" type="password" autocomplete="new-password" required>
  <label for="country">País (2 letras)</label>
  <input id="country" value="VE" maxlength="2">
  <label for="phone">Teléfono</label>
  <input id="phone" autocomplete="tel">
  <button id="regBtn">Crear cuenta y autorizar</button>
</section>
`;

const REGISTER_SCRIPT = `
(function () {
  'use strict';
  function el(id) { return document.getElementById(id); }
  function err(msg) { el('err').textContent = msg || ''; }
  el('regBtn').onclick = function () {
    err('');
    var payload = {
      firstName: el('firstName').value.trim(),
      lastName: el('lastName').value.trim(),
      email: el('email').value.trim(),
      password: el('password').value,
      country: (el('country').value || 'VE').trim().toUpperCase(),
      phone: el('phone').value.trim()
    };
    fetch('/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    }).then(function (r) {
      return r.text().then(function (t) {
        var body = {};
        try { body = t ? JSON.parse(t) : {}; } catch (e) { body = {}; }
        if (!r.ok) {
          throw new Error((body.error && body.error.message) || ('HTTP ' + r.status));
        }
        return body;
      });
    }).then(function (b) {
      if (!b.token) { err('El servidor no devolvió sesión.'); return; }
      sessionStorage.setItem('s5_session', b.token);
      location.replace('/autorizar-app' + location.search);
    }).catch(function (e) { err(e.message); });
  };
})();
`;

function desktopAuthPage(): string {
  return pageShell("GOAT7 — autorizar equipo", AUTH_BODY, AUTH_SCRIPT);
}

const SUPPORT_BODY = `
<h1>Reportar un pago</h1>
<p>Contanos qué pasó. Si venís de la app, la orden y el equipo ya vienen cargados.</p>

<form id="form">
  <label for="sOrder">Orden</label>
  <input id="sOrder" maxlength="120" placeholder="referencia o id externo">
  <label for="sDevice">Equipo</label>
  <input id="sDevice" maxlength="200" placeholder="teléfono o cuenta">
  <label for="sVersion">Versión</label>
  <input id="sVersion" maxlength="80" placeholder="versión del agente">
  <label for="sEmail">Email de contacto (opcional)</label>
  <input id="sEmail" type="email" maxlength="200" autocomplete="email">
  <label for="sMessage">Qué pasó</label>
  <textarea id="sMessage" maxlength="4000" minlength="10" required
    placeholder="contá el error, el banco y lo que viste"></textarea>
  <button id="sSend" type="button">Enviar reporte</button>
</form>

<section id="done" hidden>
  <h1 class="ok">Reporte enviado</h1>
  <p>Ticket <b id="ticket"></b>. Lo miramos desde el panel.</p>
  <p class="hint">Podés cerrar esta pestaña.</p>
</section>
`;

const SUPPORT_SCRIPT = `
(function () {
  'use strict';
  var q = new URLSearchParams(location.search);
  function el(id) { return document.getElementById(id); }
  function err(msg) { el('err').textContent = msg || ''; }
  var source = q.get('source') || 'exe';
  el('sOrder').value = q.get('order') || '';
  el('sDevice').value = q.get('device') || '';
  el('sVersion').value = q.get('version') || '';
  el('sSend').onclick = function () {
    err('');
    var message = el('sMessage').value.trim();
    if (message.length < 10) { err('contá un poco más: al menos 10 caracteres.'); return; }
    el('sSend').disabled = true;
    fetch('/api/v1/support/reports', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        source: source,
        order: el('sOrder').value.trim(),
        device: el('sDevice').value.trim(),
        version: el('sVersion').value.trim(),
        email: el('sEmail').value.trim(),
        message: message
      })
    }).then(function (r) {
      return r.text().then(function (t) {
        var body = {};
        try { body = t ? JSON.parse(t) : {}; } catch (e) { body = {}; }
        if (!r.ok) {
          throw new Error((body.error && body.error.message) || ('HTTP ' + r.status));
        }
        return body;
      });
    }).then(function (b) {
      el('form').hidden = true;
      el('done').hidden = false;
      el('ticket').textContent = b.ticketId || '';
    }).catch(function (e) {
      el('sSend').disabled = false;
      err(e.message);
    });
  };
})();
`;

function supportPage(): string {
  return pageShell("GOAT7 — reportar un pago", SUPPORT_BODY, SUPPORT_SCRIPT);
}

function registerPage(): string {
  return pageShell("GOAT7 — crear cuenta", REGISTER_BODY, REGISTER_SCRIPT);
}

const SUPPORT_WINDOW_MS = 10 * 60_000;
const SUPPORT_MAX_PER_WINDOW = 20;
const supportHits = new Map<string, number[]>();

function supportRateOk(ip: string): boolean {
  const now = Date.now();
  const recent = (supportHits.get(ip) ?? []).filter((at) => now - at < SUPPORT_WINDOW_MS);
  if (recent.length >= SUPPORT_MAX_PER_WINDOW) {
    supportHits.set(ip, recent);
    return false;
  }
  recent.push(now);
  supportHits.set(ip, recent);
  if (supportHits.size > 2000) {
    for (const [key, hits] of supportHits) {
      if (hits.every((at) => now - at >= SUPPORT_WINDOW_MS)) supportHits.delete(key);
    }
  }
  return true;
}

async function handleSupport(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): Promise<boolean> {
  if (req.method === "GET" && path === "/silver/soporte/nuevo") {
    html(res, 200, supportPage());
    return true;
  }

  if (req.method === "POST" && path === "/api/v1/support/reports") {
    const ip = req.socket.remoteAddress ?? "unknown";
    if (!supportRateOk(ip)) {
      json(res, 429, {
        error: { code: "RATE_LIMIT", message: "demasiados reportes, esperá un rato" },
      });
      return true;
    }
    const body = await readJson(req);
    const message = str(body.message, "message", 4000);
    if (message.length < 10) {
      json(res, 400, { error: { code: "VALIDATION", message: "el mensaje es muy corto" } });
      return true;
    }
    const order = optStr(body.order, 120);
    const device = optStr(body.device, 200);
    const version = optStr(body.version, 80);
    const source = optStr(body.source, 40) ?? "exe";
    const email = optStr(body.email, 200);
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      json(res, 400, { error: { code: "VALIDATION", message: "email de contacto inválido" } });
      return true;
    }
    const match = order
      ? one<{ business_id: string; external_id: string }>(
          `SELECT business_id, external_id FROM orders
            WHERE external_id = ? OR reference = ?
            ORDER BY created_at DESC LIMIT 1`,
          order,
          order,
        )
      : null;
    const ticketId = newId("sup");
    run(
      `INSERT INTO support_reports
         (id, business_id, order_external_id, device_fingerprint, agent_version, source,
          contact_email, message, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
      ticketId,
      match?.business_id ?? null,
      match?.external_id ?? order,
      device,
      version,
      source,
      email,
      message,
      nowIso(),
    );
    audit(
      "support.report",
      { ticketId, order, source },
      match?.business_id ?? null,
      email ?? "anonymous",
    );
    json(res, 201, { success: true, ticketId });
    return true;
  }

  return false;
}

const LOGIN_WINDOW_MS = 15 * 60_000;
const TWOFA_WINDOW_MS = 10 * 60_000;
const RESET_WINDOW_MS = 15 * 60_000;

function clientIp(req: IncomingMessage): string {
  return sessionMeta(req).ip ?? "unknown";
}

function tooManyAttempts(res: ServerResponse, retryAfterSec: number): void {
  res.setHeader("retry-after", String(retryAfterSec));
  json(res, 429, {
    error: { code: "RATE_LIMIT", message: "demasiados intentos, esperá un rato" },
    retryAfterSec,
  });
}

function deliverEmailCode(email: string, code: string, purpose: string): void {
  if (!channelConfigured("email")) {
    logEmailCode(email, code);
    return;
  }
  void sendEmailNow(
    email,
    purpose,
    `Tu código de GOAT7 es ${code}. Vence en ${config.emailCodeTtlMin} minutos. Si no lo pediste, ignorá este mensaje.`,
  ).catch((error) => {
    console.error("[email-code] fallo de entrega", error);
  });
}

async function handleAuth(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
  if (req.method === "POST" && path === "/api/v1/auth/login") {
    const body = await readJson(req);
    const email = str(body.email, "email", 200).toLowerCase();
    const password = str(body.password, "password", 300);
    const ip = clientIp(req);
    const emailGate = checkLimit("login-email", email, 8, LOGIN_WINDOW_MS);
    const ipGate = checkLimit("login-ip", ip, 40, LOGIN_WINDOW_MS);
    if (emailGate.blocked || ipGate.blocked) {
      tooManyAttempts(res, Math.max(emailGate.retryAfterSec, ipGate.retryAfterSec));
      return true;
    }
    const user = userByEmail(email);
    if (!user || !verifyPassword(password, user.password_hash)) {
      recordFailure("login-email", email, LOGIN_WINDOW_MS);
      recordFailure("login-ip", ip, LOGIN_WINDOW_MS);
      json(res, 401, { error: { code: "INVALID_CREDENTIALS", message: "email o contraseña incorrectos" } });
      return true;
    }
    clearLimit("login-email", email);
    clearLimit("login-ip", ip);
    if (user.active === 0) {
      json(res, 403, { error: { code: "USER_DISABLED", message: "la cuenta está desactivada" } });
      return true;
    }
    if (user.totp_secret) {
      const pending = createPending2fa(user.id);
      audit("auth.login.2fa", { email }, user.business_id, email);
      json(res, 200, {
        requiresSMS2FA: false,
        hasTOTP: true,
        pending2FAToken: pending,
      });
      return true;
    }
    const token = createSession(user.id, sessionMeta(req));
    run("UPDATE users SET last_login_at = ? WHERE id = ?", nowIso(), user.id);
    audit("auth.login", { email }, user.business_id, email);
    json(res, 200, { token, user: userPublic(userById(user.id) ?? user) });
    return true;
  }

  if (req.method === "POST" && path === "/api/v1/auth/verify-2fa") {
    const body = await readJson(req);
    const pending = str(body.pending2FAToken, "pending2FAToken", 300);
    const ip = clientIp(req);
    const tokenGate = checkLimit("2fa-token", pending, 8, TWOFA_WINDOW_MS);
    const ipGate = checkLimit("2fa-ip", ip, 40, TWOFA_WINDOW_MS);
    if (tokenGate.blocked || ipGate.blocked) {
      tooManyAttempts(res, Math.max(tokenGate.retryAfterSec, ipGate.retryAfterSec));
      return true;
    }
    const userId = pending2faUser(pending);
    if (!userId) {
      json(res, 401, { error: { code: "INVALID_PENDING", message: "verificación vencida" } });
      return true;
    }
    const user = userById(userId);
    if (!user) {
      json(res, 401, { error: { code: "INVALID_PENDING", message: "usuario inexistente" } });
      return true;
    }
    if (user.active === 0) {
      json(res, 403, { error: { code: "USER_DISABLED", message: "la cuenta está desactivada" } });
      return true;
    }
    const code = body.totpCode ?? body.smsCode;
    if (!checkLoginSecondFactor(user, code)) {
      bumpPending2faAttempts(pending);
      recordFailure("2fa-token", pending, TWOFA_WINDOW_MS);
      recordFailure("2fa-ip", ip, TWOFA_WINDOW_MS);
      json(res, 401, { error: { code: "INVALID_2FA", message: "código inválido o vencido" } });
      return true;
    }
    clearLimit("2fa-token", pending);
    clearLimit("2fa-ip", ip);
    consumePending2fa(pending);
    const token = createSession(user.id, sessionMeta(req));
    run("UPDATE users SET last_login_at = ? WHERE id = ?", nowIso(), user.id);
    audit("auth.login", { email: user.email }, user.business_id, user.email);
    json(res, 200, { token, user: userPublic(userById(user.id) ?? user) });
    return true;
  }

  if (req.method === "POST" && path === "/api/v1/auth/password/forgot") {
    const body = await readJson(req);
    const email = str(body.email, "email", 200).toLowerCase();
    const ip = clientIp(req);
    const emailGate = checkLimit("forgot-email", email, 3, RESET_WINDOW_MS);
    const ipGate = checkLimit("forgot-ip", ip, 15, 60 * 60_000);
    if (emailGate.blocked || ipGate.blocked) {
      tooManyAttempts(res, Math.max(emailGate.retryAfterSec, ipGate.retryAfterSec));
      return true;
    }
    recordFailure("forgot-email", email, RESET_WINDOW_MS);
    recordFailure("forgot-ip", ip, 60 * 60_000);
    const user = userByEmail(email);
    if (user && user.active !== 0) {
      const last = lastEmailCodeAt(user.id);
      const cooldown = config.emailCodeCooldownSec * 1000;
      const elapsed = last ? Date.now() - Date.parse(last) : Number.POSITIVE_INFINITY;
      if (!Number.isFinite(elapsed) || elapsed >= cooldown) {
        const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
        issueEmailCode(user.id, code, config.emailCodeTtlMin);
        deliverEmailCode(email, code, "Recuperar contraseña — GOAT7");
        audit("auth.password_reset.request", {}, user.business_id, email);
      }
    }
    json(res, 200, { success: true, message: "si el email existe, mandamos un código" });
    return true;
  }

  if (req.method === "POST" && path === "/api/v1/auth/password/reset") {
    const body = await readJson(req);
    const email = str(body.email, "email", 200).toLowerCase();
    const code = str(body.code, "code", 20);
    const password = str(body.password, "password", 300);
    const ip = clientIp(req);
    const emailGate = checkLimit("reset-email", email, 8, RESET_WINDOW_MS);
    const ipGate = checkLimit("reset-ip", ip, 30, RESET_WINDOW_MS);
    if (emailGate.blocked || ipGate.blocked) {
      tooManyAttempts(res, Math.max(emailGate.retryAfterSec, ipGate.retryAfterSec));
      return true;
    }
    if (password.length < 8) {
      json(res, 400, { error: { code: "VALIDATION", message: "la contraseña necesita 8 caracteres" } });
      return true;
    }
    const user = userByEmail(email);
    if (!user || user.active === 0) {
      recordFailure("reset-email", email, RESET_WINDOW_MS);
      recordFailure("reset-ip", ip, RESET_WINDOW_MS);
      json(res, 401, { error: { code: "INVALID_CODE", message: "código inválido o vencido" } });
      return true;
    }
    if (verifyPassword(password, user.password_hash)) {
      json(res, 400, {
        error: { code: "VALIDATION", message: "la contraseña nueva debe ser distinta de la actual" },
      });
      return true;
    }
    const dev = process.env.DEV_EMAIL_CODE ?? process.env.DEV_2FA_CODE ?? "";
    const outcome: EmailCodeCheck =
      dev && code === dev ? "ok" : verifyEmailCode(user.id, code);
    if (outcome === "locked") {
      recordFailure("reset-email", email, RESET_WINDOW_MS);
      recordFailure("reset-ip", ip, RESET_WINDOW_MS);
      json(res, 429, {
        error: { code: "RATE_LIMIT", message: "demasiados intentos, pedí otro código" },
        retryAfterSec: 0,
      });
      return true;
    }
    if (outcome !== "ok") {
      recordFailure("reset-email", email, RESET_WINDOW_MS);
      recordFailure("reset-ip", ip, RESET_WINDOW_MS);
      json(res, 401, { error: { code: "INVALID_CODE", message: "código inválido o vencido" } });
      return true;
    }
    run("UPDATE users SET password_hash = ? WHERE id = ?", hashPassword(password), user.id);
    const revoked = revokeAllSessions(user.id);
    audit("auth.password.reset", { sessionsRevoked: revoked }, user.business_id, email);
    notifyUser(
      user.id,
      "security",
      "Contraseña restablecida",
      "Se restableció la contraseña y se cerraron todas las sesiones.",
      { sessionsRevoked: revoked },
    );
    clearLimit("reset-email", email);
    clearLimit("reset-ip", ip);
    clearLimit("login-email", email);
    clearLimit("login-ip", ip);
    json(res, 200, { success: true, sessionsRevoked: revoked });
    return true;
  }

  if (req.method === "POST" && path === "/api/v1/users/me/agent-tokens") {
    const session = verifySession(bearer(req));
    if (!session) {
      json(res, 401, { error: { code: "UNAUTHORIZED", message: "sesión inválida" } });
      return true;
    }
    const body = await readJson(req);
    const user = userById(session.userId);
    if (!user) {
      json(res, 401, { error: { code: "UNAUTHORIZED", message: "usuario inexistente" } });
      return true;
    }
    if (user.active === 0) {
      json(res, 403, { error: { code: "USER_DISABLED", message: "la cuenta está desactivada" } });
      return true;
    }
    if (!checkTotp(user, body.code ?? body.totpCode)) {
      json(res, 401, { error: { code: "INVALID_2FA", message: "código inválido o vencido" } });
      return true;
    }
    const tokens = issueDeviceTokens(user.id, optStr(body.label, 120));
    audit("agent.tokens.issue", { label: body.label ?? null }, user.business_id, user.email);
    json(res, 200, tokensJson(tokens));
    return true;
  }

  if (req.method === "POST" && path === "/api/v1/auth/desktop/token") {
    const body = await readJson(req);
    const code = str(body.code, "code", 300);
    const verifier = str(body.verifier, "verifier", 300);
    const redirect = optStr(body.redirectUri, 500);
    const outcome = exchangeDesktopCode(code, verifier, redirect);
    if (!outcome.ok) {
      json(res, 401, { error: { code: "INVALID_GRANT", message: outcome.error } });
      return true;
    }
    const user = userById(outcome.userId);
    if (user) audit("auth.desktop.token", {}, user.business_id, user.email);
    json(res, 200, tokensJson(outcome.tokens));
    return true;
  }

  if (req.method === "POST" && path === "/device-agent/token/refresh") {
    const body = await readJson(req);
    const refresh = optStr(body.refreshToken ?? body.token, 400);
    if (!refresh) {
      json(res, 401, { error: { code: "INVALID_REFRESH", message: "falta refreshToken" } });
      return true;
    }
    const outcome = refreshTokens(refresh);
    if (!outcome.ok) {
      json(res, 401, { error: { code: "INVALID_REFRESH", message: outcome.error } });
      return true;
    }
    json(res, 200, tokensJson(outcome.tokens));
    return true;
  }

  if (req.method === "POST" && path === "/device-agent/token/logout") {
    const body = await readJson(req);
    const refresh = optStr(body.refreshToken ?? body.token, 400);
    if (refresh) revokeRefresh(refresh);
    json(res, 200, { ok: true });
    return true;
  }

  if (req.method === "GET" && path === "/api/v1/users/me") {
    const session = verifySession(bearer(req));
    if (!session) {
      json(res, 401, { error: { code: "UNAUTHORIZED", message: "sesión inválida" } });
      return true;
    }
    const user = userById(session.userId);
    const business = user
      ? one<BusinessRow>("SELECT * FROM businesses WHERE id = ?", user.business_id)
      : undefined;
    json(res, 200, {
      user: user ? userPublic(user) : null,
      business: business
        ? {
            id: business.id,
            name: business.name,
            plan: { name: business.plan_name, status: business.plan_status, endDate: business.plan_end },
            subscription: subscriptionSummary(business.id),
            credits: creditsView(business.id, "VES"),
            paymentTwoFactor: {
              manualPaymentsEnabled: business.payments_enabled === 1,
              thresholds: JSON.parse(business.thresholds) as Record<string, number>,
              method: business.twofa_method,
            },
          }
        : null,
    });
    return true;
  }

  if (req.method === "GET" && path === "/oauth/authorize") {
    const params = new URL(req.url ?? "/", "http://localhost").searchParams;
    const redirect = params.get("redirect_uri") ?? "";
    if (!isLoopbackRedirect(redirect)) {
      html(res, 400, "<p>redirect_uri inválido: solo loopback http://127.0.0.1/callback</p>");
      return true;
    }
    if (!params.get("code_challenge")) {
      html(res, 400, "<p>falta code_challenge (PKCE S256)</p>");
      return true;
    }
    html(res, 200, authorizePage(params));
    return true;
  }

  if (req.method === "POST" && path === "/oauth/authorize") {
    const form = new URLSearchParams(await readBody(req));
    const redirect = form.get("redirect_uri") ?? "";
    if (!isLoopbackRedirect(redirect)) {
      html(res, 400, "<p>redirect_uri inválido</p>");
      return true;
    }
    const challenge = form.get("code_challenge") ?? "";
    if (!challenge) {
      html(res, 400, "<p>falta code_challenge</p>");
      return true;
    }
    const email = (form.get("email") ?? "").trim().toLowerCase();
    const password = form.get("password") ?? "";
    const user = userByEmail(email);
    if (!user || !verifyPassword(password, user.password_hash)) {
      html(res, 401, authorizePage(form, "email o contraseña incorrectos"));
      return true;
    }
    if (user.totp_secret && !checkTotp(user, form.get("totp") ?? "")) {
      html(res, 401, authorizePage(form, "código de verificación inválido"));
      return true;
    }
    const state = form.get("state");
    const code = createDesktopCode(user.id, challenge, redirect, state);
    const target = new URL(redirect);
    target.searchParams.set("code", code);
    if (state) target.searchParams.set("state", state);
    audit("auth.desktop.authorize", { email }, user.business_id, email);
    res.writeHead(302, { location: target.toString(), "cache-control": "no-store" });
    res.end();
    return true;
  }

  if (req.method === "GET" && path === "/autorizar-app") {
    const params = new URL(req.url ?? "/", "http://localhost").searchParams;
    const challenge = params.get("challenge") ?? "";
    const state = params.get("state") ?? "";
    const port = Number(params.get("puerto") ?? "");
    if (
      !/^[A-Za-z0-9_-]{20,128}$/.test(challenge) ||
      !state ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535
    ) {
      html(
        res,
        400,
        pageShell(
          "GOAT7",
          "<h1>Link inválido</h1><p>Volvé a la app de escritorio e intentá de nuevo.</p>",
          "",
        ),
      );
      return true;
    }
    html(res, 200, desktopAuthPage());
    return true;
  }

  if (req.method === "GET" && path === "/register") {
    html(res, 200, registerPage());
    return true;
  }

  if (req.method === "GET" && path === "/api/auth/registration-state") {
    json(res, 200, { state: "open" });
    return true;
  }

  if (req.method === "POST" && path === "/api/auth/register") {
    const ip = clientIp(req);
    const ipGate = checkLimit("register-ip", ip, 10, 60 * 60_000);
    if (ipGate.blocked) {
      tooManyAttempts(res, ipGate.retryAfterSec);
      return true;
    }
    recordFailure("register-ip", ip, 60 * 60_000);
    const body = await readJson(req);
    const email = str(body.email, "email", 200).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      json(res, 400, { error: { code: "VALIDATION", message: "email inválido" } });
      return true;
    }
    const password = str(body.password, "password", 300);
    if (password.length < 8) {
      json(res, 400, { error: { code: "VALIDATION", message: "la contraseña necesita 8 caracteres" } });
      return true;
    }
    if (userByEmail(email)) {
      json(res, 409, { error: { code: "EMAIL_TAKEN", message: "email ya registrado" } });
      return true;
    }
    const first = optStr(body.firstName, 80) ?? "";
    const last = optStr(body.lastName, 80) ?? "";
    const name = `${first} ${last}`.trim() || email;
    const businessId = newId("biz");
    const userId = newId("usr");
    tx(() => {
      run(
        `INSERT INTO businesses
          (id, name, plan_name, plan_status, plan_end, credit_balance, credit_low, fee_minor, payments_enabled, twofa_method, thresholds, created_at)
         VALUES (?, ?, 'web', 'trial', NULL, 0, 0, ?, 1, NULL, '{}', ?)`,
        businessId,
        name,
        config.defaultFeeMinor,
        nowIso(),
      );
      run(
        `INSERT INTO users
           (id, business_id, email, password_hash, role, totp_secret, created_at,
            first_name, last_name, phone, country, last_login_at)
         VALUES (?, ?, ?, ?, 'owner', NULL, ?, ?, ?, ?, ?, ?)`,
        userId,
        businessId,
        email,
        hashPassword(password),
        nowIso(),
        first || null,
        last || null,
        optStr(body.phone, 40),
        (optStr(body.country, 2) ?? "").toUpperCase() || null,
        nowIso(),
      );
    });
    ensureSubscription(businessId);
    const token = createSession(userId, sessionMeta(req));
    audit(
      "auth.register",
      { email, country: optStr(body.country, 2), phone: optStr(body.phone, 40) },
      businessId,
      email,
    );
    json(res, 201, {
      token,
      user: (() => {
        const created = userById(userId);
        return created ? userPublic(created) : { id: userId, email, role: "owner", businessId };
      })(),
    });
    return true;
  }

  if (req.method === "POST" && path === "/api/v1/users/me/2fa/send-email-code") {
    const session = verifySession(bearer(req));
    if (!session) {
      json(res, 401, { success: false, error: { code: "UNAUTHORIZED", message: "sesión inválida" } });
      return true;
    }
    await readBody(req);
    const ip = clientIp(req);
    const ipGate = checkLimit("email-code-ip", ip, 20, 60 * 60_000);
    if (ipGate.blocked) {
      tooManyAttempts(res, ipGate.retryAfterSec);
      return true;
    }
    const last = lastEmailCodeAt(session.userId);
    const cooldown = config.emailCodeCooldownSec * 1000;
    if (last) {
      const elapsed = Date.now() - Date.parse(last);
      if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < cooldown) {
        const remainingSeconds = Math.max(1, Math.ceil((cooldown - elapsed) / 1000));
        json(res, 429, {
          success: false,
          error: { code: "RATE_LIMIT", message: "esperá para pedir otro código" },
          remainingSeconds,
        });
        return true;
      }
    }
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    issueEmailCode(session.userId, code, config.emailCodeTtlMin);
    deliverEmailCode(session.email, code, "Código de verificación — GOAT7");
    recordFailure("email-code-ip", ip, 60 * 60_000);
    audit("auth.email_code.send", {}, session.businessId, session.email);
    json(res, 200, { success: true });
    return true;
  }

  if (req.method === "POST" && path === "/api/v1/auth/desktop/authorize") {
    const session = verifySession(bearer(req));
    if (!session) {
      json(res, 401, { error: { code: "UNAUTHORIZED", message: "sesión inválida" } });
      return true;
    }
    const body = await readJson(req);
    const challenge = optStr(body.challenge, 200) ?? "";
    if (!/^[A-Za-z0-9_-]{20,128}$/.test(challenge)) {
      json(res, 400, { error: { code: "INVALID_CHALLENGE", message: "challenge inválido" } });
      return true;
    }
    const code = optStr(body.twoFactorCode, 20) ?? "";
    const dev = process.env.DEV_EMAIL_CODE ?? process.env.DEV_2FA_CODE ?? "";
    const outcome: EmailCodeCheck = dev && code === dev ? "ok" : verifyEmailCode(session.userId, code);
    if (outcome === "locked") {
      json(res, 429, {
        error: { code: "RATE_LIMIT", message: "demasiados intentos, pedí otro código" },
        remainingSeconds: 0,
      });
      return true;
    }
    if (outcome !== "ok") {
      json(res, 401, {
        error: {
          code: "INVALID_2FA",
          message: outcome === "missing" ? "pedí un código primero" : "código inválido o vencido",
        },
      });
      return true;
    }
    const desktopCode = createDesktopCode(session.userId, challenge, "", null);
    audit("auth.desktop.authorize", { challenge: challenge.slice(0, 8) }, session.businessId, session.email);
    json(res, 200, { code: desktopCode });
    return true;
  }

  if (req.method === "DELETE" && path === "/api/desktop-app/authorize-request") {
    const session = verifySession(bearer(req));
    if (!session) {
      json(res, 401, { error: { code: "UNAUTHORIZED", message: "sesión inválida" } });
      return true;
    }
    audit("auth.desktop.cancel", {}, session.businessId, session.email);
    res.writeHead(204, { "cache-control": "no-store" });
    res.end();
    return true;
  }

  return false;
}

async function handleAdmin(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  orchestrator?: Orchestrator,
): Promise<boolean> {
  if (!path.startsWith("/admin")) return false;
  if (req.method === "OPTIONS") {
    json(res, 204, {});
    return true;
  }
  if (!adminAuthorized(req.headers.authorization)) {
    json(res, 401, { error: { code: "UNAUTHORIZED", message: "admin token inválido" } });
    return true;
  }

  if (req.method === "GET" && path === "/admin/overview") {
    const businesses = all<BusinessRow>("SELECT * FROM businesses ORDER BY created_at ASC");
    const devices = all<Record<string, unknown>>(
      "SELECT fingerprint, business_id, label, alias, online, packages, device_type, last_seen FROM devices",
    );
    const orders = all<Record<string, unknown>>(
      "SELECT external_id, business_id, account_ref, amount, currency, execution_rail, status, failure_code, created_at FROM orders ORDER BY created_at DESC LIMIT 50",
    );
    json(res, 200, {
      businesses: businesses.map((b) => ({
        id: b.id,
        name: b.name,
        plan: { name: b.plan_name, status: b.plan_status, endDate: b.plan_end },
        credits: creditsView(b.id, "VES"),
        feeMinor: b.fee_minor,
        paymentsEnabled: b.payments_enabled === 1,
        twofaMethod: b.twofa_method,
        ledgerOk: verifyLedger(b.id).ok,
      })),
      devices,
      orders,
    });
    return true;
  }

  if (req.method === "POST" && path === "/admin/businesses") {
    const body = await readJson(req);
    const id = newId("biz");
    const name = str(body.name, "name", 160);
    const planName = optStr(body.planName, 80) ?? "manual";
    const planStatus = optStr(body.planStatus, 20) ?? "active";
    const planEnd = optStr(body.planEnd, 40);
    const creditMinor = body.creditMinor === undefined ? 0 : int(body.creditMinor, "creditMinor");
    const feeMinor = body.feeMinor === undefined ? config.defaultFeeMinor : int(body.feeMinor, "feeMinor");
    const paymentsEnabled = body.paymentsEnabled === false ? 0 : 1;
    const twofaMethod = optStr(body.twofaMethod, 10);
    run(
      `INSERT INTO businesses
        (id, name, plan_name, plan_status, plan_end, credit_balance, credit_low, fee_minor, payments_enabled, twofa_method, thresholds, created_at)
       VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, ?, '{}', ?)`,
      id,
      name,
      planName,
      planStatus,
      planEnd,
      feeMinor,
      paymentsEnabled,
      twofaMethod,
      nowIso(),
    );
    if (creditMinor > 0) {
      topUp(id, creditMinor, "alta inicial", "admin");
    }
    ensureSubscription(id);
    audit("admin.business.create", { id, name }, id, "admin");
    json(res, 201, { id, name, credits: creditsView(id, "VES") });
    return true;
  }

  if (req.method === "POST" && path === "/admin/users") {
    const body = await readJson(req);
    const businessId = str(body.businessId, "businessId", 80);
    const business = one<BusinessRow>("SELECT * FROM businesses WHERE id = ?", businessId);
    if (!business) {
      json(res, 404, { error: { code: "NOT_FOUND", message: "business inexistente" } });
      return true;
    }
    const email = str(body.email, "email", 200).toLowerCase();
    if (userByEmail(email)) {
      json(res, 409, { error: { code: "EMAIL_TAKEN", message: "email ya registrado" } });
      return true;
    }
    const id = newId("usr");
    const password = str(body.password, "password", 300);
    const role = optStr(body.role, 20) ?? "owner";
    const totpSecret = optStr(body.totpSecret, 64);
    run(
      "INSERT INTO users (id, business_id, email, password_hash, role, totp_secret, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      id,
      businessId,
      email,
      hashPassword(password),
      role,
      totpSecret,
      nowIso(),
    );
    audit("admin.user.create", { id, email, role }, businessId, "admin");
    json(res, 201, { id, email, role, businessId });
    return true;
  }

  if (req.method === "POST" && path === "/admin/totp") {
    const body = await readJson(req);
    const userId = str(body.userId, "userId", 80);
    const user = userById(userId);
    if (!user) {
      json(res, 404, { error: { code: "NOT_FOUND", message: "usuario inexistente" } });
      return true;
    }
    const secret = generateTotpSecret();
    run("UPDATE users SET totp_secret = ? WHERE id = ?", secret, userId);
    const otpauth = `otpauth://totp/GOAT7:${encodeURIComponent(user.email)}?secret=${secret}&issuer=GOAT7&digits=6&period=30`;
    audit("admin.user.totp", { userId }, user.business_id, "admin");
    json(res, 200, { secret, otpauth });
    return true;
  }

  if (req.method === "POST" && path === "/admin/credits") {
    const body = await readJson(req);
    const businessId = str(body.businessId, "businessId", 80);
    const delta = int(body.deltaMinor, "deltaMinor");
    const reason = optStr(body.reason, 200) ?? "ajuste manual";
    const outcome = topUp(businessId, delta, reason, "admin");
    if (!outcome.ok) {
      json(res, 400, { error: { code: "CREDIT_ERROR", message: outcome.error } });
      return true;
    }
    json(res, 200, { balance: outcome.balance, credits: creditsView(businessId, "VES") });
    return true;
  }

  if (req.method === "GET" && path === "/admin/ledger") {
    const url = new URL(req.url ?? "/", "http://localhost");
    const businessId = url.searchParams.get("businessId") ?? "";
    if (!businessId) {
      json(res, 400, { error: { code: "VALIDATION", message: "falta businessId" } });
      return true;
    }
    json(res, 200, { businessId, entries: ledger(businessId, 200), check: verifyLedger(businessId) });
    return true;
  }

  if (req.method === "POST" && path === "/admin/accounts") {
    const body = await readJson(req);
    const businessId = str(body.businessId, "businessId", 80);
    const providerCode = str(body.providerCode, "providerCode", 60).toUpperCase();
    const bank = bankByProvider(providerCode);
    if (!bank) {
      json(res, 400, { error: { code: "BANK_NOT_ALLOWED", message: "banco desconocido" } });
      return true;
    }
    const channel = (optStr(body.channel, 20) ?? "ANDROID").toUpperCase();
    const deviceFingerprint = optStr(body.deviceFingerprint, 120);
    if (channel === "ANDROID") {
      if (!deviceFingerprint) {
        json(res, 400, { error: { code: "VALIDATION", message: "canal ANDROID pide deviceFingerprint" } });
        return true;
      }
      const device = one<{ fingerprint: string }>(
        "SELECT fingerprint FROM devices WHERE fingerprint = ? AND business_id = ?",
        deviceFingerprint,
        businessId,
      );
      if (!device) {
        json(res, 400, { error: { code: "DEVICE_NOT_ANNOUNCED", message: "teléfono no anunciado" } });
        return true;
      }
    }
    const rails = railsForProvider(providerCode)
      .map((code) => railDef(code))
      .filter((rail): rail is RailDef => Boolean(rail));
    if (rails.length === 0) {
      json(res, 400, { error: { code: "NO_RAILS", message: "banco sin rieles configurados" } });
      return true;
    }
    const accountRef = newId("acc");
    run(
      `INSERT INTO accounts (account_ref, business_id, provider_code, bank_label, channel, rails, device_fingerprint, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      accountRef,
      businessId,
      providerCode,
      optStr(body.label, 80) ?? bank.name,
      channel,
      JSON.stringify(rails),
      deviceFingerprint,
      nowIso(),
    );
    audit("admin.account.create", { accountRef, providerCode, channel }, businessId, "admin");
    if (orchestrator) {
      orchestrator.pushAccounts(businessId);
      orchestrator.sendCredentialsNeeded(businessId);
    }
    json(res, 201, { accountRef, providerCode, bankLabel: bank.name, channel });
    return true;
  }

  if (req.method === "POST" && path === "/admin/thresholds") {
    const body = await readJson(req);
    const businessId = str(body.businessId, "businessId", 80);
    const business = one<BusinessRow>("SELECT * FROM businesses WHERE id = ?", businessId);
    if (!business) {
      json(res, 404, { error: { code: "NOT_FOUND", message: "business inexistente" } });
      return true;
    }
    const raw = body.thresholds;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      json(res, 400, { error: { code: "VALIDATION", message: "thresholds debe ser objeto" } });
      return true;
    }
    const next: Record<string, number> = {};
    for (const [currency, value] of Object.entries(raw)) {
      if (!/^[A-Z]{3}$/.test(currency)) {
        json(res, 400, { error: { code: "VALIDATION", message: `moneda invalida: ${currency}` } });
        return true;
      }
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        json(res, 400, { error: { code: "VALIDATION", message: `umbral invalido: ${currency}` } });
        return true;
      }
      next[currency] = value;
    }
    const method = optStr(body.twofaMethod, 10);
    run(
      "UPDATE businesses SET thresholds = ?, twofa_method = COALESCE(?, twofa_method) WHERE id = ?",
      JSON.stringify(next),
      method,
      businessId,
    );
    audit("admin.thresholds", next, businessId, "admin");
    json(res, 200, { businessId, thresholds: next, twofaMethod: method ?? business.twofa_method });
    return true;
  }

  if (req.method === "GET" && path === "/admin/support") {
    const reports = all<Record<string, unknown>>(
      `SELECT id, business_id, order_external_id, device_fingerprint, agent_version, source,
              contact_email, message, status, created_at
         FROM support_reports ORDER BY created_at DESC LIMIT 200`,
    );
    json(res, 200, { reports });
    return true;
  }

  if (req.method === "POST" && path === "/admin/support") {
    const body = await readJson(req);
    const id = str(body.id, "id", 80);
    const status = str(body.status, "status", 20);
    if (status !== "open" && status !== "closed") {
      json(res, 400, { error: { code: "VALIDATION", message: "status debe ser open o closed" } });
      return true;
    }
    const existing = one<{ id: string; business_id: string | null }>(
      "SELECT id, business_id FROM support_reports WHERE id = ?",
      id,
    );
    if (!existing) {
      json(res, 404, { error: { code: "NOT_FOUND", message: "reporte inexistente" } });
      return true;
    }
    run("UPDATE support_reports SET status = ? WHERE id = ?", status, id);
    audit("admin.support.status", { id, status }, existing.business_id, "admin");
    json(res, 200, { id, status });
    return true;
  }

  if (req.method === "GET" && path === "/admin/banks") {
    json(res, 200, {
      banks: BANK_CATALOG.map((bank) => ({
        providerCode: bank.providerCode,
        name: bank.name,
        appPackage: bank.appPackage,
        rails: bank.rails,
      })),
    });
    return true;
  }

  if (req.method === "GET" && path === "/admin/updates") {
    let manifest: unknown = null;
    let error: string | null = null;
    try {
      manifest = readManifest();
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    }
    json(res, 200, {
      manifest,
      error,
      signingKeyConfigured: signingKeyConfigured(),
      publicKeyConfigured: publicKeyConfigured(),
    });
    return true;
  }

  if (req.method === "POST" && path === "/admin/updates/sign") {
    const body = await readJson(req);
    try {
      const signed = publishManifest({
        version: str(body.version, "version", 64),
        builtAt: str(body.builtAt, "builtAt", 40),
        releasedAt: str(body.releasedAt, "releasedAt", 40),
        minBuiltAt: optStr(body.minBuiltAt, 40) ?? undefined,
        artifact: str(body.artifact, "artifact", 200),
        notes: optStr(body.notes, 2000) ?? undefined,
        force: body.force === true,
      });
      audit("admin.update.sign", { version: signed.manifest.version, artifact: signed.manifest.artifact }, "system", "admin");
      json(res, 201, { manifest: signed.manifest, signature: signed.signature });
    } catch (cause) {
      json(res, 400, {
        error: { code: "UPDATE_SIGN", message: cause instanceof Error ? cause.message : String(cause) },
      });
    }
    return true;
  }

  json(res, 404, { error: { code: "NOT_FOUND", message: "ruta admin inexistente" } });
  return true;
}

export async function handleHttp(
  req: IncomingMessage,
  res: ServerResponse,
  orchestrator?: Orchestrator,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname;

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "authorization, content-type",
      "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
    });
    res.end();
    return;
  }

  if (req.method === "GET" && path === "/favicon.ico") {
    res.writeHead(204, { "cache-control": "public, max-age=86400" });
    res.end();
    return;
  }

  if (req.method === "GET" && path === "/demo/bank") {
    html(res, 200, DEMO_BANK_HTML);
    return;
  }

  if (req.method === "GET" && (path === "/app" || path === "/app/" || path === "/panel")) {
    html(res, 200, panelHtml());
    return;
  }

  if (req.method === "GET" && path === "/") {
    res.writeHead(302, { location: "/app", "cache-control": "no-store" });
    res.end();
    return;
  }

  if (req.method === "GET" && path.startsWith("/updates/")) {
    const target = resolveUpdateRequest(path);
    if (!target || !existsSync(target)) {
      json(res, 404, { error: { code: "NOT_FOUND", message: "update inexistente" } });
      return;
    }
    const type = path.endsWith(".json")
      ? "application/json; charset=utf-8"
      : path.endsWith(".sig")
        ? "text/plain; charset=utf-8"
        : "application/octet-stream";
    file(res, target, type);
    return;
  }

  if (req.method === "GET" && path === "/health") {
    let dbOk = false;
    let migration = 0;
    try {
      dbOk = one<{ ok: number }>("SELECT 1 AS ok")?.ok === 1;
      migration =
        one<{ version: number }>("SELECT MAX(version) AS version FROM schema_migrations")?.version ?? 0;
    } catch {
      dbOk = false;
    }
    json(res, dbOk ? 200 : 503, {
      ok: dbOk,
      version: process.env.npm_package_version ?? "0.1.0",
      time: new Date().toISOString(),
      uptimeSec: Math.round(process.uptime()),
      migration,
      db: dbOk ? "ok" : "error",
      devicesOnline: one<{ n: number }>("SELECT COUNT(*) AS n FROM devices WHERE online = 1")?.n ?? 0,
    });
    return;
  }

  try {
    if (await handleSupport(req, res, path)) return;
    if (await handleAuth(req, res, path)) return;
    if (await handleChat(req, res, path)) return;
    if (await handleAds(req, res, path)) return;
    if (await handleBinance(req, res, path)) return;
    if (await handleRecon(req, res, path)) return;
    if (await handleP2p(req, res, path, orchestrator)) return;
    if (await handleTeam(req, res, path)) return;
    if (await handleBilling(req, res, path)) return;
    if (await handleAccount(req, res, path, url)) return;
    if (await handleAdmin(req, res, path, orchestrator)) return;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    json(res, 400, { error: { code: "BAD_REQUEST", message } });
    return;
  }

  json(res, 404, { error: { code: "NOT_FOUND", message: "ruta inexistente" } });
}

export function newRequestId(): string {
  return randomUUID();
}
