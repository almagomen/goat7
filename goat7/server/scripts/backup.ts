/**
 * Backup y restauración del estado del micro.
 *
 *   node --experimental-strip-types scripts/backup.ts
 *   node --experimental-strip-types scripts/backup.ts --out D:\backups --keep 14
 *   node --experimental-strip-types scripts/backup.ts --restore D:\backups\goat7-2026... --force
 *
 * El respaldo usa `VACUUM INTO`, que copia la DB de forma consistente aunque el
 * micro siga escribiendo. Directorios copiados: KYC_DIR, RECON_DIR y UPDATE_DIR.
 */

import { DatabaseSync } from "node:sqlite";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";

interface Manifest {
  createdAt: string;
  version: number;
  db: { file: string; bytes: number; sha256: string };
  masterKey: string | null;
  directories: Array<{ name: string; source: string; bytes: number; files: number }>;
}

interface Options {
  dbPath: string;
  outDir: string;
  keep: number;
  kycDir: string;
  reconDir: string;
  updateDir: string;
  restore: string | null;
  force: boolean;
}

function parseArgs(argv: string[]): Options {
  const env = process.env;
  const options: Options = {
    dbPath: resolve(env.DB_PATH ?? "./data/goat7.db"),
    outDir: resolve(env.BACKUP_DIR ?? "./backups"),
    keep: Number(env.BACKUP_KEEP ?? 7),
    kycDir: resolve(env.KYC_DIR ?? "./data/kyc"),
    reconDir: resolve(env.RECON_DIR ?? "./data/recon"),
    updateDir: resolve(env.UPDATE_DIR ?? "./data/updates"),
    restore: null,
    force: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    const value = argv[index + 1];
    if (arg === "--db" && value) {
      options.dbPath = resolve(value);
      index += 1;
    } else if (arg === "--out" && value) {
      options.outDir = resolve(value);
      index += 1;
    } else if (arg === "--keep" && value) {
      options.keep = Math.max(1, Number(value));
      index += 1;
    } else if (arg === "--kyc" && value) {
      options.kycDir = resolve(value);
      index += 1;
    } else if (arg === "--recon" && value) {
      options.reconDir = resolve(value);
      index += 1;
    } else if (arg === "--updates" && value) {
      options.updateDir = resolve(value);
      index += 1;
    } else if (arg === "--restore" && value) {
      options.restore = resolve(value);
      index += 1;
    } else if (arg === "--force") {
      options.force = true;
    } else if (arg === "--help" || arg === "-h") {
      usage();
      process.exit(0);
    } else {
      throw new Error(`argumento desconocido: ${arg}`);
    }
  }
  return options;
}

function usage(): void {
  console.log(`uso:
  backup.ts [--db ruta] [--out dir] [--keep N] [--kyc dir] [--recon dir] [--updates dir]
  backup.ts --restore <dir-respaldo> [--force] [--db ruta] [--kyc dir] [--recon dir] [--updates dir]

El respaldo incluye la DB (VACUUM INTO), binance-master.key y los directorios de datos.
El restore exige que el micro esté detenido; --force ignora el aviso de DB en uso.`);
}

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 19);
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function walkSize(dir: string): { bytes: number; files: number } {
  if (!existsSync(dir)) return { bytes: 0, files: 0 };
  let bytes = 0;
  let files = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const inner = walkSize(full);
      bytes += inner.bytes;
      files += inner.files;
    } else if (entry.isFile()) {
      bytes += statSync(full).size;
      files += 1;
    }
  }
  return { bytes, files };
}

function countRows(db: DatabaseSync, table: string): number {
  try {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
    return Number(row.n);
  } catch {
    return 0;
  }
}

function backup(options: Options): void {
  if (!existsSync(options.dbPath)) throw new Error(`no existe la DB: ${options.dbPath}`);
  mkdirSync(options.outDir, { recursive: true });
  const target = join(options.outDir, `goat7-${stamp()}`);
  mkdirSync(target, { recursive: true });
  const dbFile = join(target, "goat7.db");

  const source = new DatabaseSync(options.dbPath);
  try {
    source.exec("PRAGMA busy_timeout = 10000");
    source.exec(`VACUUM INTO '${dbFile.replace(/'/g, "''")}'`);
  } finally {
    source.close();
  }

  const copied = new DatabaseSync(dbFile);
  let check = "unknown";
  let businesses = 0;
  let users = 0;
  let orders = 0;
  try {
    const row = copied.prepare("PRAGMA integrity_check").get() as { integrity_check?: string };
    check = String(row.integrity_check ?? "");
    businesses = countRows(copied, "businesses");
    users = countRows(copied, "users");
    orders = countRows(copied, "orders");
  } finally {
    copied.close();
  }
  if (check !== "ok") throw new Error(`integrity_check falló: ${check}`);

  let masterKey: string | null = null;
  const keySource = join(dirname(options.dbPath), "binance-master.key");
  if (existsSync(keySource)) {
    const keyTarget = join(target, "binance-master.key");
    cpSync(keySource, keyTarget);
    masterKey = basename(keyTarget);
  }

  const directories: Manifest["directories"] = [];
  const plans: Array<[string, string]> = [
    ["kyc", options.kycDir],
    ["recon", options.reconDir],
    ["updates", options.updateDir],
  ];
  for (const [name, sourceDir] of plans) {
    if (!existsSync(sourceDir)) continue;
    const destination = join(target, name);
    cpSync(sourceDir, destination, { recursive: true });
    const size = walkSize(destination);
    directories.push({ name, source: sourceDir, bytes: size.bytes, files: size.files });
  }

  const manifest: Manifest = {
    createdAt: new Date().toISOString(),
    version: 1,
    db: { file: basename(dbFile), bytes: statSync(dbFile).size, sha256: sha256File(dbFile) },
    masterKey,
    directories,
  };
  writeFileSync(join(target, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");

  prune(options.outDir, options.keep);

  console.log(`backup: ${target}`);
  console.log(`db: ${(manifest.db.bytes / 1024).toFixed(1)} KiB sha256=${manifest.db.sha256.slice(0, 12)}…`);
  console.log(`filas: businesses=${businesses} users=${users} orders=${orders}`);
  for (const dir of directories) {
    console.log(`dir ${dir.name}: ${dir.files} archivos, ${(dir.bytes / 1024).toFixed(1)} KiB`);
  }
  console.log(`master key: ${masterKey ?? "no presente"}`);
}

function prune(outDir: string, keep: number): void {
  const entries = readdirSync(outDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("goat7-"))
    .map((entry) => entry.name)
    .sort()
    .reverse();
  for (const name of entries.slice(keep)) {
    rmSync(join(outDir, name), { recursive: true, force: true });
    console.log(`prune: ${name}`);
  }
}

function readManifest(dir: string): Manifest {
  const path = join(dir, "manifest.json");
  if (!existsSync(path)) throw new Error(`falta manifest.json en ${dir}`);
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Manifest;
  if (parsed.version !== 1) throw new Error(`versión de respaldo no soportada: ${parsed.version}`);
  return parsed;
}

function dbInUse(path: string): boolean {
  if (!existsSync(path)) return false;
  try {
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA busy_timeout = 1500");
      db.exec("BEGIN IMMEDIATE");
      db.exec("ROLLBACK");
    } finally {
      db.close();
    }
    return false;
  } catch {
    return true;
  }
}

function restore(options: Options): void {
  const sourceDir = options.restore!;
  const manifest = readManifest(sourceDir);
  const backupDb = join(sourceDir, manifest.db.file);
  if (!existsSync(backupDb)) throw new Error(`falta la DB del respaldo: ${backupDb}`);
  if (sha256File(backupDb) !== manifest.db.sha256) {
    throw new Error("el sha256 del respaldo no coincide; respaldo corrupto");
  }

  const check = new DatabaseSync(backupDb);
  try {
    const row = check.prepare("PRAGMA integrity_check").get() as { integrity_check?: string };
    if (String(row.integrity_check ?? "") !== "ok") {
      throw new Error(`el respaldo no pasa integrity_check: ${row.integrity_check}`);
    }
  } finally {
    check.close();
  }

  if (dbInUse(options.dbPath)) {
    if (!options.force) {
      throw new Error("la DB está en uso; detené el micro o pasá --force");
    }
    console.log("aviso: DB en uso, sigo por --force");
  }

  mkdirSync(dirname(options.dbPath), { recursive: true });
  const previous = `${options.dbPath}.pre-restore-${stamp()}`;
  const hadPrevious = existsSync(options.dbPath);
  if (hadPrevious) renameSync(options.dbPath, previous);
  for (const suffix of ["-wal", "-shm"]) {
    rmSync(`${options.dbPath}${suffix}`, { force: true });
  }
  cpSync(backupDb, options.dbPath);
  console.log(
    hadPrevious
      ? `db restaurada: ${options.dbPath} (anterior en ${basename(previous)})`
      : `db restaurada: ${options.dbPath}`,
  );

  const keySource = join(sourceDir, "binance-master.key");
  if (existsSync(keySource)) {
    const keyTarget = join(dirname(options.dbPath), "binance-master.key");
    cpSync(keySource, keyTarget);
    console.log(`master key restaurada: ${keyTarget}`);
  }

  const directives: Array<[string, string]> = [
    ["kyc", options.kycDir],
    ["recon", options.reconDir],
    ["updates", options.updateDir],
  ];
  for (const [name, targetDir] of directives) {
    const source = join(sourceDir, name);
    if (!existsSync(source)) continue;
    mkdirSync(targetDir, { recursive: true });
    cpSync(source, targetDir, { recursive: true });
    console.log(`dir restaurado ${name}: ${targetDir}`);
  }

  console.log("restore completo; arrancá el micro y verificá /health");
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  if (options.restore) {
    restore(options);
    return;
  }
  backup(options);
}

try {
  main();
} catch (error) {
  console.error(`backup: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
