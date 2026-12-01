import type { IncomingMessage, ServerResponse } from "node:http";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, resolve, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import { verifySession } from "./auth.ts";

const RECON_DIR = resolve(process.env.RECON_DIR ?? "./data/recon");
const MAX_XML = 400_000;

interface RawCapture {
  bankSlug?: unknown;
  sessionId?: unknown;
  paymentIndex?: unknown;
  rail?: unknown;
  appVersion?: unknown;
  channel?: unknown;
  startUrl?: unknown;
  done?: unknown;
  captures?: unknown;
}

interface RawStep {
  seq?: unknown;
  xmlGz?: unknown;
  [key: string]: unknown;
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

function bearer(req: IncomingMessage): string {
  const raw = req.headers.authorization;
  if (!raw) return "";
  return raw.startsWith("Bearer ") ? raw.slice(7) : raw;
}

function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
}

function businessDir(businessId: string): string {
  return resolve(RECON_DIR, safeName(businessId));
}

function inside(base: string, target: string): boolean {
  return target === base || target.startsWith(`${base}${sep}`);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readCapture(path: string): RawCapture | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return null;
    return parsed as RawCapture;
  } catch {
    return null;
  }
}

function decompress(xmlGz: unknown): string | null {
  if (typeof xmlGz !== "string" || xmlGz === "") return null;
  try {
    const raw = gunzipSync(Buffer.from(xmlGz, "base64")).toString("utf8");
    return raw.length > MAX_XML ? `${raw.slice(0, MAX_XML)}\n<!-- truncado -->` : raw;
  } catch {
    return null;
  }
}

function sessionIds(businessId: string): string[] {
  const base = businessDir(businessId);
  if (!existsSync(base)) return [];
  return readdirSync(base, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .slice(0, 200);
}

function captureFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => /^capture-\d+\.json$/.test(name))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

function shotFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => /^shot-\d+-\d+\.jpg$/.test(name))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

function sessionSummary(businessId: string, sessionId: string): Record<string, unknown> | null {
  const base = businessDir(businessId);
  const dir = resolve(base, safeName(sessionId));
  if (!inside(base, dir) || !existsSync(dir)) return null;
  let captures: string[] = [];
  let shots: string[] = [];
  try {
    captures = captureFiles(dir);
    shots = shotFiles(dir);
  } catch {
    return null;
  }
  let bankSlug: string | null = null;
  let rail: string | null = null;
  let appVersion: string | null = null;
  let channel: string | null = null;
  let startUrl: string | null = null;
  let done = false;
  let updated = 0;
  for (const name of captures) {
    const path = resolve(dir, name);
    const parsed = readCapture(path);
    if (!parsed) continue;
    bankSlug = text(parsed.bankSlug) ?? bankSlug;
    rail = text(parsed.rail) ?? rail;
    appVersion = text(parsed.appVersion) ?? appVersion;
    channel = text(parsed.channel) ?? channel;
    startUrl = text(parsed.startUrl) ?? startUrl;
    done = done || parsed.done === true;
    try {
      updated = Math.max(updated, statSync(path).mtimeMs);
    } catch {
      /* archivo borrado entre listar y leer */
    }
  }
  if (shots.length > 0) {
    for (const name of shots) {
      try {
        updated = Math.max(updated, statSync(resolve(dir, name)).mtimeMs);
      } catch {
        /* archivo borrado entre listar y leer */
      }
    }
  }
  return {
    sessionId: basename(dir),
    bankSlug,
    rail,
    appVersion,
    channel,
    startUrl,
    done,
    payments: captures.length,
    shots: shots.length,
    updatedAt: updated ? new Date(updated).toISOString() : null,
  };
}

function sessionDetail(businessId: string, sessionId: string): Record<string, unknown> | null {
  const base = businessDir(businessId);
  const dir = resolve(base, safeName(sessionId));
  if (!inside(base, dir) || !existsSync(dir)) return null;
  let captures: string[] = [];
  let shots: string[] = [];
  try {
    captures = captureFiles(dir);
    shots = shotFiles(dir);
  } catch {
    return null;
  }

  const summary = sessionSummary(businessId, sessionId) ?? {};
  const payments = captures.map((name) => {
    const parsed = readCapture(resolve(dir, name)) ?? {};
    const steps = Array.isArray(parsed.captures) ? (parsed.captures as RawStep[]) : [];
    return {
      paymentIndex: numberOrNull(parsed.paymentIndex) ?? 0,
      file: name,
      done: parsed.done === true,
      steps: steps.map((step) => ({
        seq: numberOrNull(step.seq) ?? 0,
        xml: decompress(step.xmlGz),
        keys: Object.keys(step).filter((key) => key !== "xmlGz"),
      })),
    };
  });

  return {
    ...summary,
    paymentsDetail: payments,
    shotsDetail: shots.map((name) => {
      const match = /^shot-(\d+)-(\d+)\.jpg$/.exec(name);
      let size = 0;
      try {
        size = statSync(resolve(dir, name)).size;
      } catch {
        size = 0;
      }
      return {
        name,
        paymentIndex: match ? Number(match[1]) : 0,
        seq: match ? Number(match[2]) : 0,
        size,
      };
    }),
  };
}

export async function handleRecon(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): Promise<boolean> {
  if (!path.startsWith("/api/v1/recon/")) return false;
  const session = verifySession(bearer(req));
  if (!session) {
    json(res, 401, { error: { code: "UNAUTHORIZED", message: "sesión inválida" } });
    return true;
  }
  if (req.method !== "GET") {
    json(res, 405, { error: { code: "METHOD_NOT_ALLOWED", message: "solo GET" } });
    return true;
  }

  const businessId = session.businessId;

  if (path === "/api/v1/recon/sessions") {
    const rows = sessionIds(businessId)
      .map((id) => sessionSummary(businessId, id))
      .filter((row): row is Record<string, unknown> => row !== null)
      .sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")));
    json(res, 200, { message: "Sesiones de recon", code: "success", status: 200, data: rows });
    return true;
  }

  const match = /^\/api\/v1\/recon\/sessions\/([^/]+)(?:\/(.+))?$/.exec(path);
  if (!match) {
    json(res, 404, { error: { code: "NOT_FOUND", message: "ruta inexistente" } });
    return true;
  }
  const sessionId = decodeURIComponent(match[1] ?? "");
  const rest = match[2] ?? "";

  if (rest === "") {
    const detail = sessionDetail(businessId, sessionId);
    if (!detail) {
      json(res, 404, { error: { code: "SESSION_NOT_FOUND", message: "sesión inexistente" } });
      return true;
    }
    json(res, 200, { message: "Sesión de recon", code: "success", status: 200, data: detail });
    return true;
  }

  const shot = /^shots\/(shot-\d+-\d+\.jpg)$/.exec(rest);
  if (shot) {
    const base = businessDir(businessId);
    const dir = resolve(base, safeName(sessionId));
    const target = resolve(dir, shot[1] ?? "");
    if (!inside(base, target) || !existsSync(target)) {
      json(res, 404, { error: { code: "SHOT_NOT_FOUND", message: "captura inexistente" } });
      return true;
    }
    const data = readFileSync(target);
    res.writeHead(200, {
      "content-type": "image/jpeg",
      "content-length": data.byteLength,
      "cache-control": "private, max-age=60",
    });
    res.end(data);
    return true;
  }

  json(res, 404, { error: { code: "NOT_FOUND", message: "ruta inexistente" } });
  return true;
}
