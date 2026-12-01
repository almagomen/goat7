import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage } from "node:http";
import { validateProductionConfig } from "./config.ts";
import { corsHeaders, resolveCorsOrigin } from "./http-security.ts";
import { AdError, validateSellInventory } from "./ads.ts";
import { openDb, closeDb, newId, nowIso, one, run } from "./db.ts";
import { Orchestrator, type Transport } from "./orchestrator.ts";
import { EVENTS } from "./protocol.ts";
import {
  decodePemOrBase64,
  generateAllSigningKeys,
  signP256,
  verifyP256,
} from "./signing-keys.ts";

test("validateProductionConfig rejects insecure defaults in production", () => {
  const issues = validateProductionConfig({
    NODE_ENV: "production",
    ADMIN_TOKEN: "dev-admin-token",
    DEV_2FA_CODE: "000000",
    DEV_EMAIL_CODE: "000000",
    SEED_DEMO: "1",
    BILLING_AUTO_APPROVE: "1",
  });
  assert.equal(issues.length, 5);
});

test("validateProductionConfig passes with strong production settings", () => {
  const issues = validateProductionConfig({
    NODE_ENV: "production",
    ADMIN_TOKEN: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4",
    DEV_2FA_CODE: "",
    DEV_EMAIL_CODE: "",
    SEED_DEMO: "0",
    BILLING_AUTO_APPROVE: "0",
  });
  assert.deepEqual(issues, []);
});

test("validateProductionConfig allows dev defaults outside production", () => {
  const issues = validateProductionConfig({
    NODE_ENV: "development",
    ADMIN_TOKEN: "dev-admin-token",
    SEED_DEMO: "1",
  });
  assert.deepEqual(issues, []);
});

test("resolveCorsOrigin enforces allowlist and never returns wildcard", () => {
  const allowed = resolveCorsOrigin("https://panel.goat7.io", {
    panelUrl: "https://panel.goat7.io",
    corsOrigins: ["https://ops.goat7.io"],
    isProduction: true,
  });
  assert.equal(allowed, "https://panel.goat7.io");

  const secondary = resolveCorsOrigin("https://ops.goat7.io", {
    panelUrl: "https://panel.goat7.io",
    corsOrigins: ["https://ops.goat7.io"],
    isProduction: true,
  });
  assert.equal(secondary, "https://ops.goat7.io");

  const foreign = resolveCorsOrigin("https://evil.example", {
    panelUrl: "https://panel.goat7.io",
    corsOrigins: [],
    isProduction: true,
  });
  assert.equal(foreign, null);
});

test("corsHeaders supports PUT/PATCH and admin/agent headers for allowlisted origins", () => {
  const fakeReq = {
    headers: {
      origin: "http://127.0.0.1:8787",
      host: "127.0.0.1:8787",
    },
  } as unknown as IncomingMessage;
  const headers = corsHeaders(fakeReq);
  assert.equal(headers["access-control-allow-origin"], "http://127.0.0.1:8787");
  assert.ok(headers["access-control-allow-methods"]?.includes("PUT"));
  assert.ok(headers["access-control-allow-methods"]?.includes("PATCH"));
  assert.ok(headers["access-control-allow-headers"]?.includes("x-admin-token"));
  assert.ok(headers["access-control-allow-headers"]?.includes("x-agent-token"));
  assert.equal(headers["x-content-type-options"], "nosniff");
});

test("validateSellInventory blocks publish when balance is insufficient and allows when sufficient", () => {
  assert.throws(
    () => validateSellInventory("USDT", 10, { spot: 2, funding: 3, total: 5 }),
    (err: unknown) => err instanceof AdError && err.code === "AD_INSUFFICIENT_BALANCE",
  );
  assert.doesNotThrow(() =>
    validateSellInventory("USDT", 10, { spot: 6, funding: 4, total: 10 }),
  );
});

test("Orchestrator persists offline_since in SQLite across restart and requires queue confirmation", () => {
  const dir = mkdtempSync(join(tmpdir(), "goat7-test-"));
  const dbFile = join(dir, "test.db");
  try {
    openDb(dbFile);
    const businessId = newId("biz");
    const accountRef = newId("acc");
    const orderId = newId("ord");
    const execId = newId("exe");
    const now = nowIso();

    run(
      `INSERT INTO businesses (id, name, plan_status, created_at) VALUES (?, 'TestBiz', 'active', ?)`,
      businessId,
      now,
    );
    run(
      `INSERT INTO accounts (account_ref, business_id, provider_code, bank_label, channel, rails, created_at)
       VALUES (?, ?, 'BANCO_DE_VENEZUELA_VE', 'BDV', 'ANDROID', '[]', ?)`,
      accountRef,
      businessId,
      now,
    );
    run(
      `INSERT INTO orders (external_id, business_id, account_ref, amount, currency, destination_account, execution_rail, status, created_at, updated_at)
       VALUES (?, ?, ?, '100.00', 'VES', '04141234567', 'PAGO_MOVIL_VE', 'queued', ?, ?)`,
      orderId,
      businessId,
      accountRef,
      now,
      now,
    );
    run(
      `INSERT INTO executions (id, order_id, account_ref, channel, status, dry_run, current_seq, created_at)
       VALUES (?, ?, ?, 'ANDROID', 'queued', 0, 0, ?)`,
      execId,
      orderId,
      accountRef,
      now,
    );

    const sentEvents: Array<{ event: string; data: unknown }> = [];
    const transport: Transport = {
      sendToDevice: () => true,
      sendToAccount: () => true,
      sendToBusiness: (_biz, event, data) => {
        sentEvents.push({ event, data });
      },
      pickDevice: () => null,
      deviceOnline: () => false,
    };

    const orch1 = new Orchestrator(transport);
    orch1.onBusinessOffline(businessId);

    // Backdate persisted offline_since past offlineThresholdMs and simulate fresh Orchestrator after restart
    run(
      "UPDATE business_offline_state SET offline_since = ? WHERE business_id = ?",
      Date.now() - 120_000,
      businessId,
    );

    const orch2 = new Orchestrator(transport);
    orch2.onBusinessOnline(businessId);

    assert.ok(
      sentEvents.some((e) => e.event === EVENTS.queueConfirmRequired),
      "expected queue.confirm_required after persisted outage",
    );
    const stateAfter = one<{ offline_since: number }>(
      "SELECT offline_since FROM business_offline_state WHERE business_id = ?",
      businessId,
    );
    assert.equal(stateAfter, undefined);
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("generateAllSigningKeys produces two distinct ECDSA P-256 pairs for orders and updates", () => {
  const keys = generateAllSigningKeys();
  assert.notEqual(keys.order.privateB64, keys.update.privateB64);
  assert.notEqual(keys.order.publicB64, keys.update.publicB64);
  assert.ok(decodePemOrBase64(keys.order.privateB64).includes("BEGIN PRIVATE KEY"));
  assert.ok(decodePemOrBase64(keys.order.publicB64).includes("BEGIN PUBLIC KEY"));
  assert.ok(decodePemOrBase64(keys.update.privateB64).includes("BEGIN PRIVATE KEY"));
  assert.ok(decodePemOrBase64(keys.update.publicB64).includes("BEGIN PUBLIC KEY"));

  // Order canonical signing & tamper detection
  const canonical = "v1|ord_1|500.00|VES|04141234567|0102|PAGO_MOVIL_VE|2026-12-01T12:00:00Z";
  const orderSig = signP256(canonical, keys.order.privateB64);
  assert.equal(verifyP256(canonical, orderSig, keys.order.publicB64), true);
  assert.equal(verifyP256(canonical, orderSig, keys.order.publicPem), true);
  assert.equal(verifyP256(canonical.replace("500.00", "999.00"), orderSig, keys.order.publicB64), false);
  // Cross-key isolation: update key must NOT verify order signature
  assert.equal(verifyP256(canonical, orderSig, keys.update.publicB64), false);

  // Update manifest signing & tamper detection
  const manifestBody = JSON.stringify({
    version: "v0.2.0",
    built_at: "2026-12-01T12:00:00Z",
    released_at: "2026-12-01T12:05:00Z",
    artifact: { url: "https://panel.example/updates/artifacts/goat7.exe", sha256: "abc", size: 100 },
  });
  const updateSig = signP256(manifestBody, keys.update.privateB64);
  assert.equal(verifyP256(manifestBody, updateSig, keys.update.publicB64), true);
  assert.equal(verifyP256(manifestBody.replace("v0.2.0", "v0.2.1"), updateSig, keys.update.publicB64), false);
  assert.equal(verifyP256(manifestBody, updateSig, keys.order.publicB64), false);
});
