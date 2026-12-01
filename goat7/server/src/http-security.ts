import type { IncomingMessage, ServerResponse } from "node:http";
import { config } from "./config.ts";

const ALLOWED_METHODS = "GET, POST, PUT, PATCH, DELETE, OPTIONS";
const ALLOWED_HEADERS =
  "authorization, content-type, x-admin-token, x-agent-token, x-bridge-token";

function parseOrigin(value: string): string | null {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function isLocalOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    return parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  } catch {
    return false;
  }
}

export function resolveCorsOrigin(
  requestOrigin: string | undefined,
  options: {
    panelUrl?: string;
    corsOrigins?: readonly string[];
    isProduction?: boolean;
    requestHost?: string;
  } = {},
): string | null {
  if (!requestOrigin) return null;
  const normalized = parseOrigin(requestOrigin);
  if (!normalized) return null;

  const allowed = new Set<string>();
  const panelOrigin = parseOrigin(options.panelUrl ?? config.panelUrl);
  if (panelOrigin) allowed.add(panelOrigin);

  for (const item of options.corsOrigins ?? config.corsOrigins) {
    const parsed = parseOrigin(item);
    if (parsed) allowed.add(parsed);
  }

  if (options.requestHost) {
    const hostLower = options.requestHost.toLowerCase();
    try {
      const parsed = new URL(normalized);
      if (parsed.host.toLowerCase() === hostLower) {
        allowed.add(normalized);
      }
    } catch {
      /* ignore */
    }
  }

  if (allowed.has(normalized)) return normalized;
  if (!(options.isProduction ?? config.isProduction) && isLocalOrigin(normalized)) {
    return normalized;
  }
  return null;
}

export function corsHeaders(
  req: IncomingMessage,
  methods = ALLOWED_METHODS,
): Record<string, string> {
  const originHeader = Array.isArray(req.headers.origin)
    ? req.headers.origin[0]
    : req.headers.origin;
  const hostHeader = Array.isArray(req.headers.host)
    ? req.headers.host[0]
    : req.headers.host;
  const allowedOrigin = resolveCorsOrigin(originHeader, { requestHost: hostHeader });

  const headers: Record<string, string> = {
    vary: "Origin",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  };
  if (allowedOrigin) {
    headers["access-control-allow-origin"] = allowedOrigin;
    headers["access-control-allow-headers"] = ALLOWED_HEADERS;
    headers["access-control-allow-methods"] = methods;
  }
  return headers;
}

export function applySecurityHeaders(
  req: IncomingMessage,
  res: ServerResponse,
  methods = ALLOWED_METHODS,
): void {
  const headers = corsHeaders(req, methods);
  for (const [key, value] of Object.entries(headers)) {
    res.setHeader(key, value);
  }
}

export function sendPreflight(req: IncomingMessage, res: ServerResponse): void {
  const headers = corsHeaders(req);
  res.writeHead(204, headers);
  res.end();
}

export function sendJson(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string | number> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    ...corsHeaders(req),
    ...extraHeaders,
  });
  res.end(payload);
}
