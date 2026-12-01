/**
 * Lee un JSONL del ws-tap y separa las recetas reales del micro por ejecución.
 *
 * Uso:
 *   node --experimental-strip-types scripts/tap-report.ts C:\capturas\pago-movil-bancamiga.jsonl
 *
 * Escribe `exec-<id>.json` junto al JSONL y resume en consola:
 * pagos iniciados, pasos por ejecución, primitivas y args de login/confirm.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

const file = resolve(process.argv[2] ?? "C:/capturas/pago-movil-bancamiga.jsonl");
const outDir = resolve(dirname(file), `${basename(file, ".jsonl")}-steps`);

interface Frame {
  ts: string;
  dir?: "c2s" | "s2c";
  event?: string;
  data?: any;
  kind?: string;
  method?: string;
  path?: string;
}

function readFrames(path: string): Frame[] {
  const frames: Frame[] = [];
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      frames.push(JSON.parse(trimmed) as Frame);
    } catch {
      /* línea rota del tap */
    }
  }
  return frames;
}

function summarizeStep(step: any): Record<string, unknown> {
  return {
    stepId: step.stepId,
    special: step.special ?? null,
    dryRun: step.dryRun ?? null,
    deviceFingerprint: step.deviceFingerprint ?? null,
    timeoutMs: step.timeoutMs ?? null,
    args: step.args ?? null,
    primitives: step.primitives ?? null,
    expected: step.expected ?? null,
  };
}

function main(): void {
  const frames = readFrames(file);
  mkdirSync(outDir, { recursive: true });

  const payments = frames.filter((f) => f.dir === "c2s" && f.event === "payment.initiate");
  const accounts = frames.filter((f) => f.dir === "s2c" && f.event === "accounts.available");
  const steps = frames.filter((f) => f.dir === "s2c" && f.event === "step.execute");
  const finished = frames.filter((f) => f.dir === "s2c" && f.event === "execution.finished");

  const byExecution = new Map<string, any[]>();
  for (const frame of steps) {
    const id = String(frame.data?.executionId ?? "");
    if (!id) continue;
    const list = byExecution.get(id) ?? [];
    list.push(frame.data);
    byExecution.set(id, list);
  }

  console.log(`[report] frames=${frames.length} pagos=${payments.length} ejecuciones=${byExecution.size}`);

  if (accounts.length > 0) {
    const last = accounts[accounts.length - 1]?.data ?? {};
    console.log(
      `[report] cuentas=${(last.accounts ?? []).length} bancos=${
        (last.bankPackages ?? []).length
      }`,
    );
    for (const account of last.accounts ?? []) {
      console.log(
        `  cuenta ${account.accountRef} ${account.bankLabel ?? ""} ${
          account.channel ?? ""
        } rails=${(account.rails ?? []).join(",")}`,
      );
    }
    console.log(`  bankPackages=${(last.bankPackages ?? []).join(",")}`);
  }

  payments.forEach((payment, index) => {
    const data = payment.data ?? {};
    console.log(
      `\n[pago ${index + 1}] rail=${data.executionRail} monto=${data.amount} dryRun=${data.dryRun} ` +
        `cuenta=${data.accountRef} destino=${data.destinationAccount ?? ""}`,
    );
    console.log(`  keys=${Object.keys(data).join(",")}`);
  });

  for (const [executionId, list] of byExecution) {
    console.log(`\n[exec ${executionId}] pasos=${list.length}`);
    const ops = new Set<string>();
    list.forEach((step, index) => {
      const label = step.special ?? "primitivas";
      console.log(`  ${index + 1}. ${label} step=${step.stepId}`);
      if (step.args) {
        console.log(`     args=${JSON.stringify(step.args).slice(0, 300)}`);
      }
      for (const primitive of step.primitives ?? []) {
        ops.add(String(primitive.op));
        console.log(
          `     op=${primitive.op} args=${JSON.stringify(primitive.args ?? {}).slice(0, 220)}` +
            `${primitive.readKey ? ` readKey=${primitive.readKey}` : ""}` +
            `${primitive.optional ? " optional" : ""}`,
        );
      }
    });
    console.log(`  ops=${[...ops].join(",")}`);
    const payload = {
      executionId,
      steps: list.map(summarizeStep),
    };
    const target = resolve(outDir, `exec-${executionId}.json`);
    writeFileSync(target, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    console.log(`  receta=${target}`);
  }

  for (const frame of finished) {
    console.log(
      `[fin] ${frame.data?.status} ref=${frame.data?.reference ?? ""} fallo=${
        frame.data?.failureCode ?? ""
      }`,
    );
  }

  console.log(`\n[report] recetas en ${outDir}`);
}

main();
