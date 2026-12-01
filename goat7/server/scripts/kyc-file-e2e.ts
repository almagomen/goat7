import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = Number(process.env.KYC_E2E_PORT ?? 18910);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = "kyc-admin-token";
const EMAIL = "kyc-file@goat7.local";
const PASSWORD = "owner1234";
const MAX_BYTES = 2_048;

let failures = 0;
let childLog = "";

const PNG_BYTES = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c636000000002000155b4a6b30000000049454e44ae426082",
  "hex",
);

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
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.admin) headers.authorization = `Bearer ${ADMIN}`;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return fetch(`${BASE}${path}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}

async function jsonOf(response: Response): Promise<any> {
  const text = await response.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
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

function bootMicro(dbPath: string, kycDir: string): ChildProcess {
  const child = spawn(process.execPath, ["--experimental-strip-types", "src/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      SEED_DEMO: "0",
      PORT: String(PORT),
      DB_PATH: dbPath,
      KYC_DIR: kycDir,
      KYC_MAX_BYTES: String(MAX_BYTES),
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

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "s5-kyc-"));
  const dbPath = join(dir, "kyc.db");
  const kycDir = join(dir, "kyc-files");
  const child = bootMicro(dbPath, kycDir);

  try {
    ok("micro arriba", await waitForHealth());

    const register = await request("/api/auth/register", {
      method: "POST",
      body: { email: EMAIL, password: PASSWORD, firstName: "Kyc" },
    });
    const registerJson = await jsonOf(register);
    const token = registerJson?.token as string | undefined;
    const businessId = registerJson?.user?.businessId as string | undefined;
    ok("dueño registrado", register.status === 201 && Boolean(token) && Boolean(businessId));
    if (!token || !businessId) return;

    const base = {
      level: 1,
      legalName: "Kyc File",
      documentType: "cedula",
      documentNumber: "V-87654321",
      country: "VE",
    };

    const invalidMime = await request("/api/v1/kyc/submissions", {
      method: "POST",
      token,
      body: {
        ...base,
        documentFile: { name: "doc.exe", type: "application/x-msdownload", dataBase64: PNG_BYTES.toString("base64") },
      },
    });
    const invalidMimeJson = await jsonOf(invalidMime);
    ok(
      "mime inválido rechazado",
      invalidMime.status === 422 && invalidMimeJson?.error?.code === "VALIDATION",
      `status=${invalidMime.status}`,
    );

    const tooLarge = await request("/api/v1/kyc/submissions", {
      method: "POST",
      token,
      body: {
        ...base,
        documentFile: {
          name: "grande.png",
          type: "image/png",
          dataBase64: Buffer.alloc(MAX_BYTES + 1, 1).toString("base64"),
        },
      },
    });
    const tooLargeJson = await jsonOf(tooLarge);
    ok(
      "archivo demasiado grande rechazado",
      tooLarge.status === 422 && String(tooLargeJson?.error?.message ?? "").includes("grande"),
      `status=${tooLarge.status}`,
    );

    const submitted = await request("/api/v1/kyc/submissions", {
      method: "POST",
      token,
      body: {
        ...base,
        documentFile: {
          name: "cedula.png",
          type: "image/png",
          dataBase64: PNG_BYTES.toString("base64"),
        },
      },
    });
    const submittedJson = await jsonOf(submitted);
    const submissionId = submittedJson?.data?.id as string | undefined;
    ok(
      "KYC con adjunto aceptado",
      submitted.status === 201 &&
        submittedJson?.data?.hasDocument === true &&
        submittedJson?.data?.documentName === "cedula.png" &&
        submittedJson?.data?.documentMime === "image/png" &&
        submittedJson?.data?.documentSize === PNG_BYTES.length &&
        Boolean(submissionId),
      `id=${submissionId ? "ok" : "—"} size=${submittedJson?.data?.documentSize}`,
    );
    if (!submissionId) return;

    const businessKyc = await jsonOf(await request("/api/v1/kyc", { token }));
    const levelOne = (businessKyc?.data?.levels ?? []).find((level: any) => level.level === 1);
    ok(
      "el negocio ve metadatos sin ruta",
      levelOne?.submission?.hasDocument === true &&
        levelOne?.submission?.documentName === "cedula.png" &&
        levelOne?.submission?.documentNumber.includes("4321") &&
        levelOne?.submission?.documentFile === undefined,
      `doc=${levelOne?.submission?.documentName}`,
    );

    const stored = readdirSync(join(kycDir, businessId));
    const storedName = stored.find((name) => name.endsWith(".png"));
    const storedBytes = storedName ? readFileSync(join(kycDir, businessId, storedName)) : null;
    ok(
      "archivo escrito en KYC_DIR",
      Boolean(storedName) && storedBytes?.equals(PNG_BYTES) === true,
      storedName ?? "sin archivo",
    );

    const list = await jsonOf(await request(`/admin/kyc?businessId=${encodeURIComponent(businessId)}`, { admin: true }));
    const adminRow = (list?.kyc ?? [])[0];
    ok(
      "admin ve el documento",
      adminRow?.hasDocument === true &&
        adminRow?.documentNumberFull === "V-87654321" &&
        adminRow?.documentName === "cedula.png",
      `doc=${adminRow?.documentName}`,
    );

    const denied = await request(`/admin/kyc/${encodeURIComponent(submissionId)}/document`);
    ok("descarga sin token", denied.status === 401);
    const deniedBusiness = await request(`/admin/kyc/${encodeURIComponent(submissionId)}/document`, { token });
    ok("negocio no descarga por ruta admin", deniedBusiness.status === 401);

    const download = await request(`/admin/kyc/${encodeURIComponent(submissionId)}/document`, { admin: true });
    const downloaded = Buffer.from(await download.arrayBuffer());
    ok(
      "admin descarga el archivo",
      download.status === 200 &&
        download.headers.get("content-type") === "image/png" &&
        String(download.headers.get("content-disposition") ?? "").includes("cedula.png") &&
        downloaded.equals(PNG_BYTES) &&
        createHash("sha256").update(downloaded).digest("hex").length === 64,
      `bytes=${downloaded.length}`,
    );

    const missing = await request(`/admin/kyc/${encodeURIComponent(submissionId)}/document?`, { admin: true });
    ok("descarga existente no falla", missing.status === 200);

    const badId = await request("/admin/kyc/kyc_inexistente/document", { admin: true });
    ok("documento inexistente", badId.status === 404);

    const approved = await request(`/admin/kyc/${encodeURIComponent(submissionId)}/review`, {
      method: "POST",
      admin: true,
      body: { status: "approved", notes: "Documento visible" },
    });
    const approvedJson = await jsonOf(approved);
    ok(
      "revisión conserva el adjunto",
      approved.status === 200 && approvedJson?.kyc?.hasDocument === true,
    );
  } finally {
    await stop(child);
    rmSync(dir, { recursive: true, force: true });
  }

  if (failures) {
    console.log(`\nFAIL kyc-file-e2e (${failures})`);
    if (childLog) console.log(childLog.slice(-4_000));
    process.exit(1);
  }
  console.log("\nPASS kyc-file-e2e");
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
