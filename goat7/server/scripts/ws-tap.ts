/**
 * Tap de WebSocket para capturar los frames del micro original.
 *
 * El exe acepta `SILVER_WS_URL=ws://127.0.0.1:8787/device-agent`; este proceso habla WS plano
 * con el exe y WSS real con el vendor. No toca TLS, no necesita CA y no modifica el binario.
 * También proxya las rutas HTTP que el exe deriva del WS (`/device-agent/token/refresh`, logout).
 *
 * Uso (desde goat7\server):
 *   node --experimental-strip-types scripts\ws-tap.ts
 *
 * Variables / flags:
 *   TAP_PORT=8787
 *   TAP_UPSTREAM=wss://browser.silver5ai.com/device-agent
 *   TAP_HTTP_UPSTREAM=https://browser.silver5ai.com
 *   TAP_OUT=.\captures\tap-<timestamp>.jsonl
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, resolve } from "node:path";
import { WebSocket, WebSocketServer } from "ws";

const MAX_PAYLOAD = 32 * 1024 * 1024;
const MAX_HTTP_BODY = 2 * 1024 * 1024;
const HOP_HEADERS = new Set([
  "host",
  "connection",
  "upgrade",
  "proxy-connection",
  "transfer-encoding",
  "content-length",
  "accept-encoding",
]);

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  return value && !value.startsWith("--") ? value : fallback;
}

const PORT = Number(process.env.TAP_PORT ?? arg("port", "8787"));
const UPSTREAM = process.env.TAP_UPSTREAM ?? arg("upstream", "wss://browser.silver5ai.com/device-agent");
const HTTP_UPSTREAM =
  process.env.TAP_HTTP_UPSTREAM ??
  arg("http-upstream", UPSTREAM.replace(/^ws/, "http").replace(/\/device-agent$/, ""));
const OUT = resolve(
  process.env.TAP_OUT ?? arg("out", `./captures/tap-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`),
);

mkdirSync(dirname(OUT), { recursive: true });

function record(entry: Record<string, unknown>): void {
  appendFileSync(OUT, `${JSON.stringify(entry)}\n`, "utf8");
}

function redact(headers: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = { ...headers };
  for (const key of ["x-agent-token", "authorization", "cookie"]) {
    const value = clean[key];
    if (typeof value === "string" && value.length > 12) {
      clean[key] = `${value.slice(0, 8)}…(${value.length})`;
    }
  }
  return clean;
}

function forwardHeaders(headers: IncomingMessage["headers"]): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const name = key.toLowerCase();
    if (HOP_HEADERS.has(name) || name.startsWith("sec-websocket-")) continue;
    clean[name] = Array.isArray(value) ? value.join(", ") : value;
  }
  return clean;
}

function logFrame(direction: "c2s" | "s2c", data: WebSocket.RawData, isBinary: boolean): void {
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
  if (isBinary) {
    record({ ts: new Date().toISOString(), dir: direction, binary: true, bytes: buffer.length });
    return;
  }
  const text = buffer.toString("utf8");
  try {
    const parsed = JSON.parse(text) as { event?: string; data?: unknown };
    record({
      ts: new Date().toISOString(),
      dir: direction,
      event: parsed.event ?? null,
      data: parsed.data ?? null,
    });
    const summary =
      parsed.event === "step.execute"
        ? `step.execute ${(parsed.data as any)?.special ?? "primitives"}`
        : (parsed.event ?? "frame");
    console.log(`[tap] ${direction} ${summary} (${buffer.length}B)`);
  } catch {
    record({
      ts: new Date().toISOString(),
      dir: direction,
      raw: text.slice(0, 20_000),
      bytes: buffer.length,
    });
    console.log(`[tap] ${direction} raw (${buffer.length}B)`);
  }
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_HTTP_BODY) throw new Error("body demasiado grande");
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function proxyHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const path = req.url ?? "/";
  const target = `${HTTP_UPSTREAM.replace(/\/$/, "")}${path}`;
  const body = await readBody(req);
  const headers = forwardHeaders(req.headers);
  record({
    ts: new Date().toISOString(),
    kind: "http",
    method: req.method,
    path,
    headers: redact(headers),
    bytes: body.length,
  });
  const response = await fetch(target, {
    method: req.method,
    headers,
    body: body.length > 0 ? body : undefined,
    redirect: "manual",
  });
  const payload = Buffer.from(await response.arrayBuffer());
  const contentType = response.headers.get("content-type");
  res.writeHead(response.status, {
    ...(contentType ? { "content-type": contentType } : {}),
    "content-length": payload.length,
    "cache-control": "no-store",
  });
  res.end(payload);
  console.log(`[tap] http ${req.method} ${path} -> ${response.status} (${payload.length}B)`);
}

function bridge(client: WebSocket, req: IncomingMessage): void {
  const headers = forwardHeaders(req.headers);
  record({
    ts: new Date().toISOString(),
    kind: "connect",
    path: req.url,
    headers: redact(headers),
  });
  console.log(`[tap] connect ${req.url} -> ${UPSTREAM}`);

  const upstream = new WebSocket(UPSTREAM, {
    headers,
    maxPayload: MAX_PAYLOAD,
    perMessageDeflate: false,
  });
  const pending: Array<{ data: WebSocket.RawData; binary: boolean }> = [];
  let upstreamOpen = false;
  let closing = false;

  const closeBoth = (code: number, reason: string): void => {
    if (closing) return;
    closing = true;
    record({ ts: new Date().toISOString(), kind: "close", code, reason });
    try {
      if (client.readyState === WebSocket.OPEN || client.readyState === WebSocket.CONNECTING) {
        client.close(code, reason.slice(0, 120));
      }
    } catch {
      /* ignore */
    }
    try {
      if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) {
        upstream.close(code, reason.slice(0, 120));
      }
    } catch {
      /* ignore */
    }
  };

  client.on("message", (data, isBinary) => {
    logFrame("c2s", data, isBinary);
    if (!upstreamOpen) {
      pending.push({ data, binary: isBinary });
      return;
    }
    upstream.send(data, { binary: isBinary }, (error) => {
      if (error) closeBoth(1011, "tap: error enviando al vendor");
    });
  });

  upstream.on("open", () => {
    upstreamOpen = true;
    record({ ts: new Date().toISOString(), kind: "upstream_open" });
    for (const item of pending) {
      upstream.send(item.data, { binary: item.binary }, (error) => {
        if (error) closeBoth(1011, "tap: error drenando cola");
      });
    }
    pending.length = 0;
  });

  upstream.on("message", (data, isBinary) => {
    logFrame("s2c", data, isBinary);
    if (client.readyState === WebSocket.OPEN) {
      client.send(data, { binary: isBinary }, (error) => {
        if (error) closeBoth(1011, "tap: error enviando al exe");
      });
    }
  });

  upstream.on("unexpected-response", (_request, response) => {
    let body = "";
    response.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    response.on("end", () => {
      record({
        ts: new Date().toISOString(),
        kind: "upstream_rejected",
        status: response.statusCode,
        body: body.slice(0, 4000),
      });
      console.error(`[tap] vendor rechazó el handshake: ${response.statusCode} ${body.slice(0, 300)}`);
      closeBoth(1011, "vendor rechazó el handshake");
    });
  });

  upstream.on("error", (error) => {
    record({ ts: new Date().toISOString(), kind: "upstream_error", message: error.message });
    console.error(`[tap] error upstream: ${error.message}`);
    closeBoth(1011, "error upstream");
  });

  client.on("error", (error) => {
    record({ ts: new Date().toISOString(), kind: "client_error", message: error.message });
    console.error(`[tap] error exe: ${error.message}`);
    closeBoth(1011, "error del exe");
  });

  client.on("close", (code, reason) => {
    record({
      ts: new Date().toISOString(),
      kind: "client_close",
      code,
      reason: reason.toString("utf8"),
    });
    if (!closing) {
      closing = true;
      try {
        upstream.close(code === 1005 ? 1000 : code, reason.toString("utf8").slice(0, 120));
      } catch {
        /* ignore */
      }
    }
  });

  upstream.on("close", (code, reason) => {
    record({
      ts: new Date().toISOString(),
      kind: "upstream_close",
      code,
      reason: reason.toString("utf8"),
    });
    if (!closing) {
      closing = true;
      try {
        client.close(code === 1005 ? 1000 : code, reason.toString("utf8").slice(0, 120));
      } catch {
        /* ignore */
      }
    }
  });
}

const server = createServer((req, res) => {
  proxyHttp(req, res).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    record({ ts: new Date().toISOString(), kind: "http_error", path: req.url, message });
    console.error(`[tap] http ${req.method} ${req.url}: ${message}`);
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "TAP_UPSTREAM", message } }));
    } else {
      res.end();
    }
  });
});

const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD, perMessageDeflate: false });

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname !== "/device-agent") {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (client) => bridge(client, req));
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[tap] escuchando ws://127.0.0.1:${PORT}/device-agent`);
  console.log(`[tap] upstream ${UPSTREAM}`);
  console.log(`[tap] http upstream ${HTTP_UPSTREAM}`);
  console.log(`[tap] captura ${OUT}`);
});

function shutdown(): void {
  console.log("[tap] cerrando");
  for (const client of wss.clients) {
    try {
      client.close(1001, "tap apagado");
    } catch {
      /* ignore */
    }
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
