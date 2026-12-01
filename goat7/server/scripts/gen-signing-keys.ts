/**
 * Generador CLI de pares de claves ECDSA P-256 para GOAT7:
 *   - ORDER_SIGNING_KEY / SILVER_ORDER_PUBKEY  (firma de órdenes)
 *   - UPDATE_SIGNING_KEY / UPDATE_PUBLIC_KEY / SILVER_UPDATE_PUBKEY (firma de updates)
 *
 * Uso:
 *   node --experimental-strip-types scripts/gen-signing-keys.ts --json
 *   node --experimental-strip-types scripts/gen-signing-keys.ts --env
 *   node --experimental-strip-types scripts/gen-signing-keys.ts --only order --json
 *   node --experimental-strip-types scripts/gen-signing-keys.ts --only update --json
 */

import { generateAllSigningKeys, generateP256KeyPair } from "../src/signing-keys.ts";

const args = process.argv.slice(2);
const asJson = args.includes("--json");
const onlyIdx = args.indexOf("--only");
const only = onlyIdx >= 0 ? args[onlyIdx + 1] : undefined;

if (only === "order" || only === "update") {
  const pair = generateP256KeyPair();
  if (asJson) {
    console.log(JSON.stringify({ privateB64: pair.privateB64, publicB64: pair.publicB64 }));
  } else if (only === "order") {
    console.log(`ORDER_SIGNING_KEY=${pair.privateB64}`);
    console.log(`SILVER_ORDER_PUBKEY=${pair.publicB64}`);
  } else {
    console.log(`UPDATE_SIGNING_KEY=${pair.privateB64}`);
    console.log(`UPDATE_PUBLIC_KEY=${pair.publicB64}`);
    console.log(`SILVER_UPDATE_PUBKEY=${pair.publicB64}`);
  }
  process.exit(0);
}

const keys = generateAllSigningKeys();

if (asJson) {
  console.log(
    JSON.stringify({
      order: { privateB64: keys.order.privateB64, publicB64: keys.order.publicB64 },
      update: { privateB64: keys.update.privateB64, publicB64: keys.update.publicB64 },
    }),
  );
  process.exit(0);
}

console.log("# === SERVIDOR (/etc/goat7/micro.env) — PRIVADAS (NO COMPARTIR) ===");
console.log(`ORDER_SIGNING_KEY=${keys.order.privateB64}`);
console.log(`UPDATE_SIGNING_KEY=${keys.update.privateB64}`);
console.log(`UPDATE_PUBLIC_KEY=${keys.update.publicB64}`);
console.log("");
console.log("# === AGENTE DE ESCRITORIO (Windows) — SOLO CLAVES PÚBLICAS ===");
console.log(`SILVER_ORDER_PUBKEY=${keys.order.publicB64}`);
console.log("SILVER_ORDER_ENFORCE=1");
console.log(`SILVER_UPDATE_PUBKEY=${keys.update.publicB64}`);
