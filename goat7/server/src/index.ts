import { createServer } from "node:http";
import { assertProductionConfig, config } from "./config.ts";
import { openDb, one, run, newId, nowIso, audit } from "./db.ts";
import { hashPassword, purgeExpired } from "./auth.ts";
import { topUp } from "./credits.ts";
import { ConnectionHub, attachWs } from "./ws.ts";
import { Orchestrator } from "./orchestrator.ts";
import { handleHttp } from "./http.ts";
import { binanceService } from "./binance.ts";
import { p2pPayments } from "./p2p-payments.ts";
import { chatService } from "./chat.ts";
import { adsService } from "./ads.ts";
import { startSubscriptions } from "./subscriptions.ts";
import { startNotificationDelivery } from "./delivery.ts";

function seedDemo(): void {
  if (process.env.SEED_DEMO !== "1") return;
  const existing = one<{ id: string }>("SELECT id FROM businesses LIMIT 1");
  if (existing) return;

  const businessId = newId("biz");
  const email = (process.env.SEED_EMAIL ?? "demo@goat7.local").toLowerCase();
  const password = process.env.SEED_PASSWORD ?? "demo1234";
  run(
    `INSERT INTO businesses
      (id, name, plan_name, plan_status, plan_end, credit_balance, credit_low, fee_minor, payments_enabled, twofa_method, thresholds, created_at)
     VALUES (?, ?, 'demo', 'active', NULL, 0, 0, 0, 1, 'totp', '{"VES":1000000,"ARS":1000000,"COP":1000000}', ?)`,
    businessId,
    "Demo",
    nowIso(),
  );
  topUp(businessId, 10_000_00, "alta demo", "seed");
  run(
    "INSERT INTO users (id, business_id, email, password_hash, role, totp_secret, created_at) VALUES (?, ?, ?, ?, 'owner', NULL, ?)",
    newId("usr"),
    businessId,
    email,
    hashPassword(password),
    nowIso(),
  );
  audit("seed.demo", { email }, businessId, "seed");
  console.log(`[seed] business=${businessId} user=${email} password=${password}`);
}

assertProductionConfig();
openDb();
seedDemo();
startSubscriptions();

const hub = new ConnectionHub();
const orchestrator = new Orchestrator(hub);

const server = createServer((req, res) => {
  void handleHttp(req, res, orchestrator);
});
attachWs(server, orchestrator, hub);

const purge = setInterval(purgeExpired, 5 * 60_000);
purge.unref();

const heldSweep = setInterval(() => orchestrator.sweepHeld(), config.queueSweepMs);
heldSweep.unref();

const retrySweep = setInterval(
  () => orchestrator.sweepRetries(),
  Math.min(config.queueSweepMs, 1_000),
);
retrySweep.unref();

binanceService.start();
adsService.start();
const deliveryLoop = startNotificationDelivery();

let automationBusy = false;
const automation = setInterval(() => {
  if (automationBusy) return;
  automationBusy = true;
  void p2pPayments
    .tick(orchestrator)
    .catch((error) => {
      if (process.env.P2P_DEBUG === "1") console.error("[p2p] tick error", error);
    })
    .finally(() => {
      automationBusy = false;
    });
}, Math.max(1_000, config.p2pAutomationMs));
automation.unref();

let chatBusy = false;
const chatOutbox = setInterval(() => {
  if (chatBusy) return;
  chatBusy = true;
  void chatService
    .flush()
    .catch((error) => {
      if (process.env.CHAT_DEBUG === "1") console.error("[chat] flush error", error);
    })
    .finally(() => {
      chatBusy = false;
    });
}, Math.max(500, config.chatOutboxMs));
chatOutbox.unref();

server.listen(config.port, config.host, () => {
  console.log(`[goat7] listening on http://${config.host}:${config.port} (env=${config.nodeEnv})`);
  console.log(`[goat7] ws endpoint ws://${config.host}:${config.port}/device-agent`);
  console.log(`[goat7] db=${config.dbPath} payments=${config.paymentsEnabled}`);
});

function shutdown(signal: string): void {
  console.log(`[goat7] ${signal}: cerrando`);
  binanceService.stop();
  adsService.stop();
  clearInterval(deliveryLoop);
  clearInterval(automation);
  clearInterval(chatOutbox);
  clearInterval(purge);
  clearInterval(heldSweep);
  clearInterval(retrySweep);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
