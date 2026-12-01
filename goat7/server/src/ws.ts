import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { IncomingMessage, Server } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { verifyAccess, type AccessIdentity } from "./auth.ts";
import { config } from "./config.ts";
import { audit, json, one } from "./db.ts";
import { Orchestrator, type Identity, type Transport } from "./orchestrator.ts";
import {
  Envelope,
  EVENTS,
  INBOUND,
  isInboundEvent,
  type DevicesAnnounceData,
  type PaymentInitiateData,
  type QueueConfirmData,
  type ReconCaptureData,
  type ReconScreenshotData,
  type StepResult,
  type ThresholdsSetData,
} from "./protocol.ts";

const RECON_DIR = resolve(process.env.RECON_DIR ?? "./data/recon");
const HEARTBEAT_MS = 30_000;
const MAX_FRAME = 16 * 1024 * 1024;

interface Conn {
  ws: WebSocket;
  identity: Identity;
  installId: string;
  agentVersion: string | null;
  alive: boolean;
}

function versionParts(value: string | null): number[] {
  if (!value) return [];
  return value
    .trim()
    .replace(/^v/i, "")
    .split(/[^0-9]+/)
    .filter((part) => part !== "")
    .map((part) => Number(part));
}

function versionAtLeast(actual: string | null, minimum: string): boolean {
  const have = versionParts(actual);
  const need = versionParts(minimum);
  if (need.length === 0) return true;
  if (have.length === 0) return false;
  const length = Math.max(have.length, need.length);
  for (let index = 0; index < length; index += 1) {
    const left = have[index] ?? 0;
    const right = need[index] ?? 0;
    if (left > right) return true;
    if (left < right) return false;
  }
  return true;
}

function header(req: IncomingMessage, name: string): string | null {
  const raw = req.headers[name];
  if (Array.isArray(raw)) return raw[0] ?? null;
  return raw ?? null;
}

function toIdentity(access: AccessIdentity): Identity {
  return {
    userId: access.userId,
    businessId: access.businessId,
    email: access.email,
    role: access.role,
  };
}

function send(ws: WebSocket, event: string, data: unknown): boolean {
  if (ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify({ event, data }));
  return true;
}

function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
}

export class ConnectionHub implements Transport {
  private readonly byBusiness = new Map<string, Set<Conn>>();
  private readonly byFingerprint = new Map<string, Conn>();
  private readonly byAccount = new Map<string, Conn>();

  add(conn: Conn): void {
    let set = this.byBusiness.get(conn.identity.businessId);
    if (!set) {
      set = new Set();
      this.byBusiness.set(conn.identity.businessId, set);
    }
    set.add(conn);
  }

  all(): Conn[] {
    const seen = new Set<Conn>();
    for (const set of this.byBusiness.values()) {
      for (const conn of set) seen.add(conn);
    }
    return [...seen];
  }

  remove(conn: Conn): void {
    this.byBusiness.get(conn.identity.businessId)?.delete(conn);
    for (const [fingerprint, current] of this.byFingerprint) {
      if (current === conn) this.byFingerprint.delete(fingerprint);
    }
    for (const [accountRef, current] of this.byAccount) {
      if (current === conn) this.byAccount.delete(accountRef);
    }
  }

  businessOnline(businessId: string): boolean {
    const set = this.byBusiness.get(businessId);
    return !!set && set.size > 0;
  }

  bindFingerprints(conn: Conn, fingerprints: string[]): void {
    for (const [fingerprint, current] of this.byFingerprint) {
      if (current === conn) this.byFingerprint.delete(fingerprint);
    }
    for (const fingerprint of fingerprints) {
      this.byFingerprint.set(fingerprint, conn);
    }
  }

  bindAccounts(conn: Conn, accountRefs: string[]): void {
    for (const [accountRef, current] of this.byAccount) {
      if (current === conn) this.byAccount.delete(accountRef);
    }
    for (const accountRef of accountRefs) {
      this.byAccount.set(accountRef, conn);
    }
  }

  sendToAccount(accountRef: string, event: string, data: unknown): boolean {
    const conn = this.byAccount.get(accountRef);
    if (!conn || conn.ws.readyState !== WebSocket.OPEN) return false;
    return send(conn.ws, event, data);
  }

  sendToDevice(fingerprint: string, event: string, data: unknown): boolean {
    const conn = this.byFingerprint.get(fingerprint);
    if (!conn) return false;
    return send(conn.ws, event, data);
  }

  sendToBusiness(businessId: string, event: string, data: unknown): void {
    for (const conn of this.byBusiness.get(businessId) ?? []) {
      send(conn.ws, event, data);
    }
  }

  pickDevice(businessId: string, preferred?: string | null): string | null {
    if (preferred) {
      const conn = this.byFingerprint.get(preferred);
      if (conn?.ws.readyState === WebSocket.OPEN) return preferred;
    }
    const row = one<{ fingerprint: string }>(
      "SELECT fingerprint FROM devices WHERE business_id = ? AND online = 1 ORDER BY last_seen DESC LIMIT 1",
      businessId,
    );
    if (!row) return null;
    const conn = this.byFingerprint.get(row.fingerprint);
    if (!conn || conn.ws.readyState !== WebSocket.OPEN) return null;
    return row.fingerprint;
  }

  deviceOnline(businessId: string, fingerprint: string): boolean {
    const row = one<{ online: number }>(
      "SELECT online FROM devices WHERE business_id = ? AND fingerprint = ?",
      businessId,
      fingerprint,
    );
    return row?.online === 1;
  }
}

export function attachWs(server: Server, orchestrator: Orchestrator, hub: ConnectionHub): void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/device-agent") {
      socket.destroy();
      return;
    }
    const token = header(req, "x-agent-token") ?? "";
    const access = verifyAccess(token);
    if (!access) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      onConnection(ws, req, toIdentity(access));
    });
  });

  function onConnection(ws: WebSocket, req: IncomingMessage, identity: Identity): void {
    const conn: Conn = {
      ws,
      identity,
      installId: header(req, "x-agent-install-id") ?? "",
      agentVersion: header(req, "x-agent-version"),
      alive: true,
    };
    hub.add(conn);
    audit("ws.connect", { installId: conn.installId, version: header(req, "x-agent-version") }, identity.businessId, identity.email);
    orchestrator.onBusinessOnline(identity.businessId);
    orchestrator.pushAccounts(identity.businessId);
    orchestrator.sendCredentialsNeeded(identity.businessId);

    ws.on("pong", () => {
      conn.alive = true;
    });

    ws.on("message", (raw) => {
      void handleMessage(conn, raw.toString());
    });

    ws.on("close", () => {
      hub.remove(conn);
      audit("ws.close", { installId: conn.installId }, identity.businessId, identity.email);
      if (!hub.businessOnline(identity.businessId)) orchestrator.onBusinessOffline(identity.businessId);
    });

    ws.on("error", () => {
      hub.remove(conn);
      if (!hub.businessOnline(identity.businessId)) orchestrator.onBusinessOffline(identity.businessId);
    });
  }

  async function handleMessage(conn: Conn, raw: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      send(conn.ws, EVENTS.messageRejected, {
        event: "",
        errors: "JSON invalido",
        code: "VALIDATION",
      });
      return;
    }

    const envelope = Envelope.safeParse(parsed);
    if (!envelope.success) {
      send(conn.ws, EVENTS.messageRejected, {
        event: "",
        errors: envelope.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "),
        code: "VALIDATION",
      });
      return;
    }

    const { event, data } = envelope.data;
    if (!isInboundEvent(event)) {
      send(conn.ws, EVENTS.messageRejected, {
        event,
        errors: `evento desconocido: ${event}`,
        code: "UNKNOWN_EVENT",
      });
      return;
    }

    const schema = INBOUND[event];
    const result = schema.safeParse(data);
    if (!result.success) {
      send(conn.ws, EVENTS.messageRejected, {
        event,
        errors: result.error.issues
          .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
          .join("; "),
        code: "VALIDATION",
      });
      return;
    }

    try {
      switch (event) {
        case EVENTS.devicesAnnounce: {
          const payload = result.data as DevicesAnnounceData;
          orchestrator.announceDevices(
            conn.identity,
            payload.devices as unknown as Array<Record<string, unknown>>,
            payload.capabilities ?? [],
          );
          hub.bindFingerprints(conn, payload.devices.map((device) => device.fingerprint));
          return;
        }
        case EVENTS.stepResult: {
          orchestrator.onStepResult(conn.identity, result.data as StepResult);
          return;
        }
        case EVENTS.paymentInitiate: {
          const payload = result.data as PaymentInitiateData;
          if (config.minAgentVersion && !versionAtLeast(conn.agentVersion, config.minAgentVersion)) {
            send(conn.ws, EVENTS.messageRejected, {
              event: EVENTS.paymentInitiate,
              errors: "actualizá el agente para seguir pagando",
              code: "UPDATE_REQUIRED",
            });
            return;
          }
          const outcome = orchestrator.initiate(conn.identity, payload);
          if (!outcome.ok) {
            send(conn.ws, EVENTS.messageRejected, {
              event: outcome.event ?? EVENTS.paymentInitiate,
              errors: outcome.errors,
              code: outcome.code,
            });
          }
          return;
        }
        case EVENTS.profileGet: {
          send(conn.ws, EVENTS.profile, orchestrator.profile(conn.identity));
          return;
        }
        case EVENTS.payment2faRequest: {
          send(conn.ws, EVENTS.payment2faCode, orchestrator.requestPaymentCode(conn.identity));
          return;
        }
        case EVENTS.payment2faThresholdsSet: {
          const payload = result.data as ThresholdsSetData;
          const outcome = orchestrator.setThresholds(conn.identity, payload.thresholds, payload.twoFactorCode);
          if (!outcome.ok) {
            send(conn.ws, EVENTS.messageRejected, {
              event: outcome.event ?? EVENTS.payment2faThresholdsSet,
              errors: outcome.errors,
              code: outcome.code,
            });
          }
          return;
        }
        case EVENTS.bankAccountBanks: {
          send(conn.ws, EVENTS.bankAccountBanks, { banks: orchestrator.banks(conn.identity) });
          return;
        }
        case EVENTS.bankAccountCreate: {
          const payload = result.data as { providerCode: string; deviceFingerprint: string; label?: string };
          const outcome = orchestrator.createAccount(
            conn.identity,
            payload.providerCode,
            payload.deviceFingerprint,
            payload.label,
          );
          if (!outcome.ok) {
            send(conn.ws, EVENTS.messageRejected, {
              event: outcome.event ?? EVENTS.bankAccountCreate,
              errors: outcome.errors,
              code: outcome.code,
            });
          }
          return;
        }
        case EVENTS.bankAccountMove: {
          const payload = result.data as { accountRef: string; deviceFingerprint: string };
          const outcome = orchestrator.moveAccount(conn.identity, payload.accountRef, payload.deviceFingerprint);
          if (!outcome.ok) {
            send(conn.ws, EVENTS.messageRejected, {
              event: outcome.event ?? EVENTS.bankAccountMove,
              errors: outcome.errors,
              code: outcome.code,
            });
          }
          return;
        }
        case EVENTS.credentialsLoaded: {
          const payload = result.data as { accountRefs: string[] };
          hub.bindAccounts(conn, payload.accountRefs);
          orchestrator.resume(conn.identity.businessId);
          audit("credentials.loaded", payload, conn.identity.businessId, conn.identity.email);
          return;
        }
        case EVENTS.queueConfirm: {
          const payload = result.data as QueueConfirmData;
          const outcome = orchestrator.confirmQueue(conn.identity, payload.execute, payload.discard);
          if (!outcome.ok) {
            send(conn.ws, EVENTS.messageRejected, {
              event: outcome.event ?? EVENTS.queueConfirm,
              errors: outcome.errors,
              code: outcome.code,
            });
          }
          return;
        }
        case EVENTS.reconCapture: {
          const payload = result.data as ReconCaptureData;
          const dir = resolve(
            RECON_DIR,
            safeName(conn.identity.businessId),
            safeName(payload.sessionId),
          );
          mkdirSync(dir, { recursive: true });
          writeFileSync(
            resolve(dir, `capture-${payload.paymentIndex}.json`),
            JSON.stringify(payload, null, 2),
            "utf8",
          );
          audit("recon.capture", { sessionId: payload.sessionId, paymentIndex: payload.paymentIndex, done: payload.done }, conn.identity.businessId, conn.identity.email);
          return;
        }
        case EVENTS.reconScreenshot: {
          const payload = result.data as ReconScreenshotData;
          if (payload.jpgB64.length > 12_000_000) {
            send(conn.ws, EVENTS.messageRejected, {
              event: EVENTS.reconScreenshot,
              errors: "screenshot demasiado grande",
              code: "VALIDATION",
            });
            return;
          }
          const dir = resolve(
            RECON_DIR,
            safeName(conn.identity.businessId),
            safeName(payload.sessionId),
          );
          mkdirSync(dir, { recursive: true });
          writeFileSync(
            resolve(dir, `shot-${payload.paymentIndex}-${payload.seq}.jpg`),
            Buffer.from(payload.jpgB64, "base64"),
          );
          return;
        }
        default:
          return;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      send(conn.ws, EVENTS.messageRejected, {
        event,
        errors: message,
        code: "INTERNAL",
      });
    }
  }

  const heartbeat = setInterval(() => {
    for (const conn of hub.all()) {
      if (!conn.alive) {
        conn.ws.terminate();
        continue;
      }
      conn.alive = false;
      conn.ws.ping();
    }
  }, HEARTBEAT_MS);

  wss.on("close", () => clearInterval(heartbeat));
}
