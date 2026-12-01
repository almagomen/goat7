/**
 * Actualizador del clon: manifiesto firmado, artefacto con hash y anti-downgrade.
 *
 * El micro solo publica y firma. El agente verifica con la clave publica horneada en el build y
 * jamas acepta un manifiesto sin firma valida o un artefacto cuyo SHA-256 no coincida.
 *
 * Formato de `latest.json` (mismo contrato que el updater original):
 * {
 *   "version": "v0.2.0-clone",
 *   "built_at": "2026-11-28T12:00:00Z",
 *   "released_at": "2026-11-28T12:00:00Z",
 *   "min_built_at": "2026-11-01T00:00:00Z",
 *   "artifact": { "url": "http://host/updates/artifacts/x.exe", "sha256": "<hex>", "size": 1234 },
 *   "notes": "..."
 * }
 *
 * La firma es ECDSA P-256 / SHA-256 (DER, base64) sobre los bytes exactos del manifiesto, en
 * `latest.json.sig`.
 */

import { createHash, createPrivateKey, sign } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { config } from "./config.ts";

export interface UpdateArtifact {
  url: string;
  sha256: string;
  size: number;
}

export interface UpdateManifest {
  version: string;
  built_at: string;
  released_at: string;
  min_built_at?: string;
  artifact: UpdateArtifact;
  notes?: string;
}

export interface SignInput {
  version: string;
  builtAt: string;
  releasedAt: string;
  minBuiltAt?: string;
  artifact: string;
  notes?: string;
  force?: boolean;
}

export interface SignedManifest {
  manifest: UpdateManifest;
  body: string;
  signature: string;
}

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const VERSION_MAX = 64;
const NOTES_MAX = 2000;
const MAX_ARTIFACT_BYTES = 512 * 1024 * 1024;

export function updatesRoot(): string {
  return resolve(config.updateDir);
}

export function artifactsDir(): string {
  return join(updatesRoot(), "artifacts");
}

export function ensureUpdatesDirs(): void {
  mkdirSync(artifactsDir(), { recursive: true });
}

function iso(value: unknown, field: string): string {
  if (typeof value !== "string" || !ISO_UTC.test(value)) {
    throw new Error(`campo ${field} debe ser ISO-8601 UTC (YYYY-MM-DDTHH:MM:SSZ)`);
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error(`campo ${field} no es una fecha valida`);
  return value;
}

function keyPem(raw: string): string {
  const value = raw.trim();
  if (!value) throw new Error("clave de firma de updates vacia");
  if (value.startsWith("-----BEGIN")) return value;
  return Buffer.from(value, "base64").toString("utf8");
}

function sha256File(path: string): { sha256: string; size: number } {
  const data = readFileSync(path);
  if (data.byteLength > MAX_ARTIFACT_BYTES) {
    throw new Error(`artefacto demasiado grande: ${data.byteLength} bytes`);
  }
  return { sha256: createHash("sha256").update(data).digest("hex"), size: data.byteLength };
}

function safeArtifactName(value: string): string {
  const name = basename(value.trim());
  if (!name || name === "." || name === ".." || name.includes("\0")) {
    throw new Error("nombre de artefacto invalido");
  }
  if (!/^[A-Za-z0-9._-]{1,160}$/.test(name)) {
    throw new Error("el artefacto solo admite letras, numeros, punto, guion y guion bajo");
  }
  return name;
}

function artifactPath(name: string): string {
  const root = artifactsDir();
  const full = resolve(root, name);
  if (full !== join(root, name) || !full.startsWith(root + sep)) {
    throw new Error("artefacto fuera del directorio de updates");
  }
  return full;
}

export function manifestPath(): string {
  return join(updatesRoot(), "latest.json");
}

export function signaturePath(): string {
  return join(updatesRoot(), "latest.json.sig");
}

export function readManifest(): UpdateManifest | null {
  const path = manifestPath();
  if (!existsSync(path)) return null;
  const raw = readFileSync(path, "utf8");
  const parsed = JSON.parse(raw) as UpdateManifest;
  if (!parsed || typeof parsed !== "object" || !parsed.artifact) {
    throw new Error("latest.json invalido");
  }
  return parsed;
}

export function publishManifest(input: SignInput): SignedManifest {
  const keyRaw = config.updateSigningKey;
  if (!keyRaw) {
    throw new Error("falta UPDATE_SIGNING_KEY: el micro no puede firmar updates");
  }

  const version = String(input.version ?? "").trim();
  if (!version || version.length > VERSION_MAX || !/^[A-Za-z0-9._+-]+$/.test(version)) {
    throw new Error("version invalida");
  }
  const builtAt = iso(input.builtAt, "builtAt");
  const releasedAt = iso(input.releasedAt, "releasedAt");
  const minBuiltAt = input.minBuiltAt ? iso(input.minBuiltAt, "minBuiltAt") : undefined;
  const notes = input.notes ? String(input.notes).slice(0, NOTES_MAX) : undefined;

  const name = safeArtifactName(String(input.artifact ?? ""));
  const path = artifactPath(name);
  if (!existsSync(path)) throw new Error(`artefacto inexistente: ${name}`);
  const stat = statSync(path);
  if (!stat.isFile()) throw new Error(`artefacto no es un archivo: ${name}`);
  const { sha256, size } = sha256File(path);

  const previous = readManifest();
  if (previous && !input.force && Date.parse(releasedAt) <= Date.parse(previous.released_at)) {
    throw new Error(
      `releasedAt ${releasedAt} no es mas nuevo que el publicado ${previous.released_at}; usa force`,
    );
  }

  const base = config.panelUrl.replace(/\/+$/, "");
  const manifest: UpdateManifest = {
    version,
    built_at: builtAt,
    released_at: releasedAt,
    ...(minBuiltAt ? { min_built_at: minBuiltAt } : {}),
    artifact: {
      url: `${base}/updates/artifacts/${encodeURIComponent(name)}`,
      sha256,
      size,
    },
    ...(notes ? { notes } : {}),
  };

  const body = `${JSON.stringify(manifest, null, 2)}\n`;
  const key = createPrivateKey(keyPem(keyRaw));
  if (key.asymmetricKeyType !== "ec") {
    throw new Error("UPDATE_SIGNING_KEY debe ser una clave EC P-256");
  }
  const signature = sign("sha256", Buffer.from(body, "utf8"), key).toString("base64");

  ensureUpdatesDirs();
  const tmpManifest = `${manifestPath()}.tmp`;
  const tmpSignature = `${signaturePath()}.tmp`;
  writeFileSync(tmpManifest, body, { encoding: "utf8" });
  writeFileSync(tmpSignature, `${signature}\n`, { encoding: "utf8" });
  renameSync(tmpManifest, manifestPath());
  renameSync(tmpSignature, signaturePath());

  return { manifest, body, signature };
}

/** Solo `latest.json`, `latest.json.sig` y artefactos con nombre seguro. */
export function resolveUpdateRequest(pathname: string): string | null {
  const prefix = "/updates/";
  if (!pathname.startsWith(prefix)) return null;
  const rest = pathname.slice(prefix.length);
  if (rest === "latest.json") return manifestPath();
  if (rest === "latest.json.sig") return signaturePath();
  if (rest.startsWith("artifacts/")) {
    const name = safeArtifactName(rest.slice("artifacts/".length));
    return artifactPath(name);
  }
  return null;
}

export function publicKeyConfigured(): boolean {
  return Boolean(config.updatePublicKey.trim());
}

export function signingKeyConfigured(): boolean {
  return Boolean(config.updateSigningKey.trim());
}
