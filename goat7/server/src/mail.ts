/** Entrega de códigos por email en desarrollo: una línea por código en `EMAIL_CODE_FILE`. */

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { config } from "./config.ts";
import { nowIso } from "./db.ts";

export function logEmailCode(email: string, code: string): void {
  const file = resolve(config.emailCodeFile);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${nowIso()} ${email} ${code}\n`, "utf8");
  console.log(`[2fa] ${email} -> ${code} (${file})`);
}
