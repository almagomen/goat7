import { readFileSync } from "node:fs";
import { buildSteps, railDef, railFieldsFor, type BuildContext, type StepSpec } from "../src/rails.ts";

/**
 * Compara las recetas BDV generadas por el clon contra la captura real del micro vendor
 * (`ws-tap` sobre `com.bancodevenezuela.bdvdigital`). Si un texto, indice o selector cambia,
 * este script lo grita.
 */

const CAPTURE =
  process.env.BDV_CAPTURE ?? "C:\\capturas\\pago-movil-bancamiga.jsonl";

interface Frame {
  event: string;
  data: Record<string, any>;
}

const frames: Frame[] = readFileSync(CAPTURE, "utf8")
  .split(/\r?\n/)
  .filter(Boolean)
  .map((line) => JSON.parse(line) as Frame);

function stepsOf(executionId: string): Array<Record<string, any>> {
  return frames
    .filter((f) => f.event === "step.execute" && f.data.executionId === executionId)
    .map((f) => f.data);
}

function readsOf(executionId: string): Record<string, unknown> {
  const reads: Record<string, unknown> = {};
  for (const f of frames) {
    if (f.event !== "step.result" || f.data.executionId !== executionId) continue;
    Object.assign(reads, f.data.reads ?? {});
  }
  return reads;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

let failures = 0;

function check(label: string, actual: unknown, expected: unknown): void {
  if (canonical(actual) === canonical(expected)) return;
  failures += 1;
  console.error(`FALLA ${label}`);
  console.error(`  clon:     ${canonical(actual)}`);
  console.error(`  captura:  ${canonical(expected)}`);
}

function gateOk(step: StepSpec, reads: Record<string, unknown>): boolean {
  if (!step.when) return true;
  const value = reads[step.when.readKey];
  return step.when.truthy === false ? !value : Boolean(value);
}

function compareRail(name: string, executionId: string, ctx: BuildContext, skipUntil?: string): void {
  const rail = railDef(name);
  if (!rail) throw new Error(`riel desconocido: ${name}`);
  const reads = readsOf(executionId);
  const generated = buildSteps(rail, ctx).filter((step) => gateOk(step, reads));
  const captured = stepsOf(executionId);

  let cursor = 0;
  if (skipUntil) {
    const index = captured.findIndex((step) => step.stepId === skipUntil);
    if (index < 0) throw new Error(`${executionId}: no existe el paso ${skipUntil}`);
    cursor = index;
  }

  for (const step of generated) {
    const reference = captured[cursor];
    if (!reference) {
      failures += 1;
      console.error(`FALLA ${name}: sobran pasos en el clon (${step.kind})`);
      continue;
    }
    const label = `${name}/${reference.stepId}`;
    if (step.special) {
      check(`${label}/args`, step.args ?? {}, reference.args ?? {});
      check(`${label}/expected`, step.expected ?? {}, reference.expected ?? {});
      if ((step.primitives ?? []).length > 0) {
        check(`${label}/primitives`, step.primitives, reference.primitives ?? []);
      }
    } else {
      check(`${label}/primitives`, step.primitives ?? [], reference.primitives ?? []);
    }
    cursor += 1;
  }

  if (cursor < captured.length) {
    failures += 1;
    console.error(
      `FALLA ${name}: faltan pasos en el clon: ${captured.slice(cursor).map((s) => s.stepId).join(", ")}`,
    );
  }
  console.log(`${name}: ${generated.length} pasos comparados contra exec ${executionId}`);
}

const provider = "BANCO_DE_VENEZUELA_VE";
const base = { providerCode: provider, accountRef: "467", currency: "VES", dryRun: false, orderRef: "test" };

// Login: la captura muestra el primer intento fallido y el reintento con los mismos args.
const loginGenerated = buildSteps(railDef("TRANSFER_INTRABANK_VE")!, {
  ...base,
  amount: "10.00",
  destination: { destinationAccount: "01020427510000147743" },
}).find((step) => step.special === "login");
const loginCaptured = stepsOf("742527").filter((step) => step.special === "login");
check("login/retryOnFailure", loginGenerated?.retryOnFailure ?? 0, 1);
check("login/args", loginGenerated?.args ?? {}, loginCaptured[0]?.args ?? {});
check("login/repeticion", loginCaptured.length, 2);

compareRail(
  "TRANSFER_INTRABANK_VE",
  "742529",
  { ...base, amount: "10.00", destination: { destinationAccount: "01020427510000147743" } },
);

compareRail(
  "PAGO_MOVIL_VE",
  "742535",
  {
    ...base,
    amount: "25.00",
    destination: {
      destinationAccount: "04249173642",
      destinationDocument: "V-22820791",
      destinationBankCode: "0102",
    },
  },
);

compareRail(
  "TRANSFER_INTERBANK_VE",
  "742543",
  {
    ...base,
    amount: "20.00",
    destination: {
      destinationAccount: "01340869688691032135",
      destinationDocument: "V-15932737",
      destinationBankCode: "0134",
      destinationHolder: "JENSI JOSE GARRIDO GIL",
    },
  },
);

// El override de campos del proveedor tiene que ser identico al que manda el vendor.
const available = frames.find((f) => f.event === "accounts.available");
const capturedFields =
  available?.data.railFieldsByProvider?.[provider]?.TRANSFER_INTRABANK_VE?.fields ?? [];
check(
  "railFieldsByProvider/BANCO_DE_VENEZUELA_VE/TRANSFER_INTRABANK_VE",
  railFieldsFor(provider, "TRANSFER_INTRABANK_VE"),
  capturedFields,
);
check("rails/cuenta", available?.data.accounts?.[0]?.rails ?? [], [
  "PAGO_MOVIL_VE",
  "TRANSFER_INTRABANK_VE",
  "TRANSFER_INTERBANK_VE",
]);

if (failures > 0) {
  console.error(`\n${failures} diferencias contra la captura`);
  process.exit(1);
}
console.log("\nrecetas BDV identicas a la captura");
