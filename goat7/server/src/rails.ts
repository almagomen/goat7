import type { RailDef, RailField } from "./protocol.ts";
import { config } from "./config.ts";

const VE_BANKS = [
  { code: "0102", name: "Banco de Venezuela" },
  { code: "0105", name: "Mercantil" },
  { code: "0108", name: "BBVA Provincial" },
  { code: "0114", name: "Bancaribe" },
  { code: "0134", name: "Banesco" },
  { code: "0138", name: "Banco Plaza" },
  { code: "0146", name: "Bangente" },
  { code: "0151", name: "BFC Banco Fondo Comun" },
  { code: "0156", name: "100% Banco" },
  { code: "0157", name: "DelSur" },
  { code: "0163", name: "Banco del Tesoro" },
  { code: "0166", name: "Banco Agricola de Venezuela" },
  { code: "0168", name: "Bancrecer" },
  { code: "0169", name: "Mi Banco" },
  { code: "0171", name: "Banco Activo" },
  { code: "0172", name: "Bancamiga" },
  { code: "0174", name: "Banplus" },
  { code: "0175", name: "Banco Bicentenario" },
  { code: "0177", name: "Banfanb" },
  { code: "0191", name: "Banco Nacional de Credito" },
] as const;

const f = (
  key: string,
  label: string,
  required = true,
  pattern?: string,
  maxLength?: number,
  placeholder?: string,
): RailField => ({
  key,
  label,
  type: "text",
  required,
  ...(pattern ? { pattern } : {}),
  ...(maxLength ? { maxLength } : {}),
  ...(placeholder ? { placeholder } : {}),
});

const sel = (key: string, label: string): RailField => ({
  key,
  label,
  type: "select",
  required: true,
  optionsRef: "veBanks",
});

export interface WebSecretSpec {
  ref: string;
  kind: "text" | "password" | "pin" | "totp_seed";
  label: string;
  maxLength?: number;
}

/**
 * Secretos que el micro pide al operador para las cuentas web. El agente no sabe de que banco
 * son: solo ve `ref/kind/label` y el `accountRef` al que pertenecen (igual que en Android).
 * La clave de sesion no vive aca: se pide en el momento y solo existe en memoria.
 */
export const WEB_SECRETS: Record<string, WebSecretSpec[]> = {
  WEBBANK: [
    { ref: "web_user", kind: "text", label: "Usuario web", maxLength: 120 },
    { ref: "web_pass", kind: "password", label: "Clave web", maxLength: 120 },
  ],
};

export function webSecretsForProvider(providerCode: string): WebSecretSpec[] {
  return WEB_SECRETS[providerCode] ?? [];
}

/**
 * Secretos que el micro pide para cuentas Android. Son los del vendor: mismos `ref`, `kind` y
 * `label` que llegaron por `credentials.needed` durante la captura de BDV.
 */
const BDV_SECRETS: WebSecretSpec[] = [
  { ref: "bdv_pass", kind: "text", label: "Contraseña (Banco de Venezuela)" },
  { ref: "bdv_user", kind: "text", label: "Usuario (Banco de Venezuela)" },
];

export const ANDROID_SECRETS: Record<string, WebSecretSpec[]> = {
  BANCO_DE_VENEZUELA_VE: BDV_SECRETS,
  BDV: BDV_SECRETS,
};

export function androidSecretsForProvider(providerCode: string): WebSecretSpec[] {
  return ANDROID_SECRETS[providerCode] ?? [];
}

export const RAILS: Record<string, RailDef> = {
  PAGO_MOVIL_VE: {
    code: "PAGO_MOVIL_VE",
    label: "Pago Móvil",
    currency: "VES",
    fields: [
      f("destinationAccount", "Teléfono destino", true, "0\\d{10}", undefined, "Teléfono destino (ej. 04141234567)"),
      f("destinationDocument", "Cédula destino", true, "[VvEeJjGgPp]-?\\d{5,9}", undefined, "ej. V-19740469"),
      sel("destinationBankCode", "Banco destino"),
    ],
  },
  TRANSFER_INTRABANK_VE: {
    code: "TRANSFER_INTRABANK_VE",
    label: "Transferencia intrabancaria",
    currency: "VES",
    fields: [
      f("destinationAccount", "Número de cuenta destino", true, "\\d{20}", undefined, "Número de cuenta destino"),
      f("destinationDocument", "Cédula destino", true, "[VvEeJjGgPp]-?\\d{5,9}", undefined, "ej. V-19740469"),
    ],
  },
  TRANSFER_INTERBANK_VE: {
    code: "TRANSFER_INTERBANK_VE",
    label: "Transferencia interbancaria",
    currency: "VES",
    fields: [
      f("destinationAccount", "Número de cuenta destino", true, "\\d{20}", undefined, "Número de cuenta destino"),
      f("destinationDocument", "Cédula destino", true, "[VvEeJjGgPp]-?\\d{5,9}", undefined, "ej. V-19740469"),
      sel("destinationBankCode", "Banco destino"),
      f("destinationHolder", "Titular destino", true, undefined, undefined, "Nombre completo del titular"),
    ],
  },
  TRANSFER_AR: {
    code: "TRANSFER_AR",
    currency: "ARS",
    fields: [
      f("destinationAccount", "CBU/CVU o alias", true, undefined, 64),
      f("destinationHolder", "Titular", true, undefined, 80),
      f("destinationDocument", "Documento", false, undefined, 20),
    ],
  },
  TRANSFER_LEMON_AR: {
    code: "TRANSFER_LEMON_AR",
    currency: "ARS",
    fields: [
      f("destinationAccount", "Alias o Lemon Tag", true, undefined, 64),
      f("destinationHolder", "Titular", true, undefined, 80),
    ],
  },
  BREB_KEYS_CO: {
    code: "BREB_KEYS_CO",
    currency: "COP",
    fields: [
      f("destinationAccount", "Llave Bre-B", true, undefined, 64),
      f("destinationHolder", "Titular", true, undefined, 80),
      f("destinationDocument", "Documento", false, undefined, 20),
    ],
  },
  DEMO_FAKEBANK: {
    code: "DEMO_FAKEBANK",
    currency: "VES",
    fields: [
      f("destinationAccount", "Cuenta destino", true, "^\\d{20}$", 20),
      f("destinationHolder", "Titular", true, undefined, 80),
      f("destinationDocument", "Cedula", false, "^[VEJGP]-?\\d{6,9}$", 12),
    ],
  },
  DEMO_WEBBANK: {
    code: "DEMO_WEBBANK",
    currency: "VES",
    fields: [
      f("destinationAccount", "Cuenta destino", true, "^\\d{20}$", 20),
      f("destinationHolder", "Titular", true, undefined, 80),
      f("destinationDocument", "Cedula", false, "^[VEJGP]-?\\d{6,9}$", 12),
    ],
  },
};

/**
 * Campos que un proveedor redefine sobre el riel generico. El exe pinta `railFieldsByProvider`
 * encima de `railFields`; BDV, por ejemplo, solo pide la cuenta para una transferencia intrabancaria.
 */
const BDV_RAIL_FIELDS: Record<string, RailField[]> = {
  TRANSFER_INTRABANK_VE: [
    f(
      "destinationAccount",
      "Número de cuenta destino",
      true,
      "0102\\d{16}",
      undefined,
      "Cuenta BDV de 20 dígitos (empieza con 0102)",
    ),
  ],
};

const PROVIDER_RAIL_FIELDS: Record<string, Record<string, RailField[]>> = {
  BANCO_DE_VENEZUELA_VE: BDV_RAIL_FIELDS,
  BDV: BDV_RAIL_FIELDS,
};

export function railFieldsFor(providerCode: string, railCode: string): RailField[] {
  const override = PROVIDER_RAIL_FIELDS[providerCode]?.[railCode];
  return override ?? RAILS[railCode]?.fields ?? [];
}

export const BANK_CATALOG = [
  {
    providerCode: "BANCAMIGA",
    name: "Bancamiga",
    appPackage: "com.bancamiga",
    rails: ["PAGO_MOVIL_VE", "TRANSFER_INTRABANK_VE"],
  },
  {
    providerCode: "LEMON",
    name: "Lemon",
    appPackage: "com.applemoncash",
    rails: ["TRANSFER_LEMON_AR"],
  },
  {
    providerCode: "BANCARIBE",
    name: "Bancaribe",
    appPackage: "bancaribe.miconexion",
    rails: ["PAGO_MOVIL_VE", "TRANSFER_INTERBANK_VE"],
  },
  {
    providerCode: "MERCADOPAGO",
    name: "Mercado Pago",
    appPackage: "com.mercadopago.wallet",
    rails: ["TRANSFER_AR"],
  },
  {
    providerCode: "BANCO_DE_VENEZUELA_VE",
    name: "Banco de Venezuela",
    appPackage: "com.bancodevenezuela.bdvdigital",
    rails: ["PAGO_MOVIL_VE", "TRANSFER_INTRABANK_VE", "TRANSFER_INTERBANK_VE"],
  },
  {
    providerCode: "MERCANTIL",
    name: "Mercantil",
    appPackage: "com.mercantilbanco.mercantilmovil",
    rails: ["PAGO_MOVIL_VE", "TRANSFER_INTERBANK_VE"],
  },
  {
    providerCode: "BANESCO",
    name: "Banesco",
    appPackage: "com.banesco.samfbancamovilunificada",
    rails: ["PAGO_MOVIL_VE", "TRANSFER_INTERBANK_VE"],
  },
  {
    providerCode: "FAKEBANK",
    name: "FakeBank (demo)",
    appPackage: "com.silver5.fakebank",
    rails: ["DEMO_FAKEBANK"],
  },
  {
    providerCode: "WEBBANK",
    name: "WebBank (demo)",
    appPackage: "web.silver5.local",
    rails: ["DEMO_WEBBANK"],
  },
] as const;

export function railDef(code: string): RailDef | undefined {
  return RAILS[code];
}

export function railsForProvider(providerCode: string): string[] {
  return bankByProvider(providerCode)?.rails.slice() ?? [];
}

export function bankByProvider(providerCode: string) {
  const direct = BANK_CATALOG.find((bank) => bank.providerCode === providerCode);
  if (direct) return direct;
  if (providerCode === "BDV") {
    return BANK_CATALOG.find((bank) => bank.providerCode === "BANCO_DE_VENEZUELA_VE");
  }
  return undefined;
}

export function veBanks(): Array<{ code: string; name: string }> {
  return VE_BANKS.map((bank) => ({ code: bank.code, name: bank.name }));
}

export const BANK_PACKAGES = BANK_CATALOG.map((bank) => bank.appPackage);

export interface BuildContext {
  providerCode: string;
  accountRef: string;
  amount: string;
  currency: string;
  dryRun: boolean;
  orderRef: string;
  destination: Record<string, string>;
}

export interface StepWhen {
  readKey: string;
  truthy?: boolean;
}

export interface StepSpec {
  kind: "login" | "confirm" | "receipt" | "session_code";
  special?: "login" | "confirm" | "receipt" | "session_code";
  args?: Record<string, unknown>;
  expected?: Record<string, unknown>;
  primitives?: Array<{ op: string; args?: Record<string, unknown>; readKey?: string; optional?: boolean }>;
  when?: StepWhen;
  retryOnFailure?: number;
}

const GENERIC_SUCCESS = [
  "Comprobante",
  "Operacion exitosa",
  "Operación exitosa",
  "Pago exitoso",
  "Transferencia exitosa",
  "Listo",
];

const GENERIC_SEND = ["Enviar", "Confirmar", "Transferir", "Pagar", "Continuar"];

/**
 * Riel de prueba contra `goat7/tools/fakebank` (emulador). Ejercita el camino real:
 * login tipado con secretos del llavero, navegacion por primitivas y confirm con TOTP.
 */
function fakeBankSteps(ctx: BuildContext): StepSpec[] {
  const id = (name: string) => `com.silver5.fakebank:id/${name}`;
  return [
    {
      kind: "login",
      special: "login",
      args: {
        method: {
          kind: "typed_fields",
          open: { package: "com.silver5.fakebank", timeout: 25 },
          formMarker: { by: "id", value: id("user") },
          fields: [
            { target: id("user"), secret: "stub_user" },
            { target: id("pass"), secret: "stub_pass" },
          ],
          submit: id("loginBtn"),
          homeMarker: { by: "id", value: id("homeTitle") },
        },
      },
    },
    {
      kind: "login",
      primitives: [
        { op: "tap", args: { resource_id: id("payBtn") } },
        { op: "type_edittext_hint", args: { hint: "Monto", text: ctx.amount, focus: true } },
        {
          op: "type_edittext_hint",
          args: {
            hint: "Cuenta destino",
            text: ctx.destination.destinationAccount ?? "",
            focus: true,
          },
        },
      ],
    },
    {
      kind: "confirm",
      special: "confirm",
      args: {
        sendGesture: "tap",
        sendButton: id("sendBtn"),
        sendTimeout: 12,
        sendSettle: 0.3,
        at2fa: id("otp"),
        twoFa: "totp_field",
        twoFaField: id("otp"),
        twoFaSecret: "lemon_totp",
        confirm2fa: id("otpBtn"),
        successText: ["Operación exitosa"],
        successTimeout: 20,
        receiptIdLabel: "Nro de operación",
        requireReceiptId: true,
        dryRun: ctx.dryRun,
      },
    },
  ];
}

/**
 * Riel de prueba contra `/demo/bank` (pagina servida por el micro). Ejercita el camino web real:
 * Playwright sobre Chrome, login tipado con secretos de la cuenta, primitivas, clave de sesion
 * pedida al operador y confirm con comprobante.
 */
function fakeWebBankSteps(ctx: BuildContext): StepSpec[] {
  return [
    {
      kind: "login",
      special: "login",
      args: {
        method: {
          kind: "typed_fields",
          open: { url: `${config.panelUrl}/demo/bank`, timeout: 30 },
          formMarker: "#user",
          fields: [
            { target: "#user", secret: "web_user" },
            { target: "#pass", secret: "web_pass" },
          ],
          submit: "#loginBtn",
          homeMarker: "#homeTitle",
        },
      },
    },
    {
      kind: "login",
      primitives: [
        { op: "click", args: { selector: "#payBtn" } },
        { op: "fill", args: { selector: "#amount", text: ctx.amount } },
        {
          op: "fill",
          args: {
            selector: "#dest",
            text: ctx.destination.destinationAccount ?? "",
          },
        },
      ],
    },
    ...(ctx.dryRun
      ? []
      : [
          {
            kind: "session_code" as const,
            special: "session_code" as const,
            args: {
              key: "bank_session",
              prompt: {
                title: "Clave de operaciones",
                label: "Clave de operaciones especiales",
                timeoutS: 120,
              },
            },
          },
        ]),
    {
      kind: "confirm",
      special: "confirm",
      args: {
        sendButton: "#sendBtn",
        sendTimeout: 12,
        sendSettle: 0.3,
        twoFa: "session_code",
        twoFaField: "#sessionCode",
        twoFaSecret: "bank_session",
        successText: ["Operación exitosa"],
        successTimeout: 20,
        receiptIdLabel: "Nro de operación",
        requireReceiptId: true,
        dryRun: ctx.dryRun,
      },
    },
  ];
}

// -- BDV ------------------------------------------------------------------
// Recetas capturadas del micro original con `ws-tap` sobre
// `com.bancodevenezuela.bdvdigital`. Los textos, indices y selectores son los que manda el
// vendor; no se invento ninguno. El monto viaja en centimos ("10.00" -> "1000").

const BDV_PACKAGE = "com.bancodevenezuela.bdvdigital";
const BDV_HOME = "Inicio\nTab 1 of 6";

function isBdv(providerCode: string): boolean {
  return providerCode === "BANCO_DE_VENEZUELA_VE" || providerCode === "BDV";
}

function bdvDocument(raw: string | undefined): { kind: string; digits: string } {
  const value = String(raw ?? "").trim();
  const digits = value.replace(/\D/g, "");
  const letter = value.replace(/[^A-Za-z]/g, "").charAt(0).toUpperCase();
  return { kind: ["V", "E", "J", "G", "P"].includes(letter) ? letter : "V", digits };
}

function bdvMinor(amount: string): string {
  const value = Number(amount);
  if (!Number.isFinite(value) || value < 0) return "0";
  return String(Math.round(value * 100));
}

function bdvPrelude(): StepSpec[] {
  return [
    {
      kind: "login",
      primitives: [
        { op: "start_app", args: { package: BDV_PACKAGE } },
        { op: "tap_desc", args: { content_desc: BDV_HOME, timeout: 3 }, optional: true },
      ],
    },
    {
      kind: "login",
      primitives: [
        { op: "exists_desc", args: { content_desc: "Ver/Esconder Saldo", timeout: 12 }, readKey: "sessionLive" },
      ],
    },
  ];
}

function bdvLogin(): StepSpec {
  return {
    kind: "login",
    special: "login",
    when: { readKey: "sessionLive", truthy: false },
    retryOnFailure: 1,
    args: {
      method: {
        kind: "typed_fields",
        open: { package: BDV_PACKAGE },
        pre: [
          {
            at: { by: "desc", value: "Iniciar sesión" },
            tap: { by: "desc", value: "Iniciar sesión" },
            timeout: 10,
          },
          {
            at: { by: "desc", value: "Ingresa con tu contraseña" },
            tap: { by: "desc", value: "Ingresa con tu contraseña" },
            timeout: 10,
          },
        ],
        formMarker: { by: "desc", value: "Aceptar" },
        fields: [{ target: { index: 0, focus: true }, secret: "bdv_pass" }],
        submit: { by: "desc", value: "Aceptar" },
        homeMarker: { by: "desc", value: BDV_HOME },
      },
    },
  };
}

function bdvConfirm(ctx: BuildContext, expected: Record<string, unknown>): StepSpec {
  return {
    kind: "confirm",
    special: "confirm",
    args: {
      sendGesture: "tap",
      sendButton: { by: "desc", value: "Confirmar" },
      twoFa: "static_credential",
      at2fa: { by: "desc", value: "Aceptar" },
      twoFaField: { index: 0, focus: true },
      twoFaSecret: "bdv_pass",
      confirm2fa: { by: "desc", value: "Aceptar" },
      successText: { by: "desc", value: "Comprobante de operación" },
      receiptIdDescPrefix: "Operación:",
      requireReceiptId: false,
    },
    expected: { amount: ctx.amount, ...expected },
  };
}

function bdvReceipt(): StepSpec {
  return {
    kind: "receipt",
    primitives: [
      { op: "screenshot_b64", readKey: "receiptPng" },
      { op: "tap_desc", args: { content_desc: "Back", timeout: 2.5 }, optional: true },
      { op: "tap_desc", args: { content_desc: BDV_HOME, timeout: 2.5 }, optional: true },
    ],
  };
}

function bdvDebitProbe(): StepSpec {
  return {
    kind: "login",
    primitives: [
      { op: "exists_desc", args: { content_desc: "Buscar beneficiarios", timeout: 10 }, readKey: "formBody" },
      { op: "exists_desc", args: { content_desc: "Cuenta a debitar:", timeout: 3 }, readKey: "debitEmpty" },
    ],
  };
}

function bdvPickDebit(): StepSpec {
  return {
    kind: "login",
    when: { readKey: "debitEmpty", truthy: true },
    primitives: [
      { op: "tap_desc", args: { content_desc: "Cuenta a debitar:" } },
      { op: "tap_xpath", args: { xpath: '//*[starts-with(@content-desc,"0102****")]', timeout: 8 } },
    ],
  };
}

function bdvPagoMovil(ctx: BuildContext): StepSpec[] {
  const doc = bdvDocument(ctx.destination.destinationDocument);
  return [
    ...bdvPrelude(),
    bdvLogin(),
    {
      kind: "login",
      primitives: [
        { op: "tap_desc", args: { content_desc: "Pagos\nTab 3 of 6" } },
        { op: "exists_desc", args: { content_desc: "Pagos compartidos", timeout: 6 }, readKey: "menuSettled" },
        { op: "tap_desc", args: { content_desc: "PagomóvilBDV" } },
      ],
    },
    {
      kind: "login",
      primitives: [
        { op: "type_edittext", args: { index: 0, text: doc.digits, focus: true } },
        {
          op: "type_edittext",
          args: { index: 1, text: ctx.destination.destinationAccount ?? "", focus: true },
        },
      ],
    },
    {
      kind: "login",
      primitives: [
        { op: "type_edittext", args: { index: 2, text: bdvMinor(ctx.amount), focus: true } },
        { op: "type_edittext", args: { index: 3, text: "pago", focus: true } },
        { op: "tap_desc", args: { content_desc: "Pagar" } },
      ],
    },
    {
      kind: "login",
      primitives: [
        {
          op: "value_after",
          args: { label: "PagomóvilBDV Personas", prefix: true, desc: true, timeout: 15 },
          readKey: "amountShown",
        },
        {
          op: "value_after",
          args: { label: "Identificación:", prefix: true, desc: true, timeout: 4 },
          readKey: "cedulaShown",
        },
        {
          op: "value_after",
          args: { label: "Banco:", prefix: true, desc: true, timeout: 4 },
          readKey: "bancoShown",
        },
      ],
    },
    bdvConfirm(ctx, {}),
    bdvReceipt(),
  ];
}

function bdvIntrabank(ctx: BuildContext): StepSpec[] {
  return [
    ...bdvPrelude(),
    bdvLogin(),
    {
      kind: "login",
      primitives: [
        { op: "tap_desc", args: { content_desc: "Transferencias\nTab 2 of 6" } },
        { op: "exists_desc", args: { content_desc: "Tarjeta de crédito", timeout: 6 } },
        { op: "tap_desc", args: { content_desc: "Cuentas de terceros" } },
        {
          op: "exists_desc",
          args: { content_desc: "Transferencias a terceros", timeout: 10 },
          readKey: "formScreen",
        },
      ],
    },
    bdvDebitProbe(),
    bdvPickDebit(),
    {
      kind: "login",
      primitives: [
        {
          op: "type_edittext",
          args: { index: 0, text: ctx.destination.destinationAccount ?? "", focus: true },
        },
      ],
    },
    {
      kind: "login",
      primitives: [
        { op: "type_edittext", args: { index: 1, text: bdvMinor(ctx.amount), focus: true } },
        { op: "type_edittext", args: { index: 2, text: "pago", focus: true } },
        { op: "tap_desc", args: { content_desc: "Transferir" } },
      ],
    },
    {
      kind: "login",
      primitives: [
        { op: "exists_desc", args: { content_desc: "Confirmar Operación", timeout: 20 }, readKey: "confirmScreen" },
        {
          op: "value_after",
          args: { label: "Transferencias a terceros", prefix: true, desc: true, timeout: 15 },
          readKey: "amountShown",
        },
        {
          op: "value_after",
          args: { label: "Nombre:", prefix: true, desc: true, timeout: 4 },
          readKey: "holderShown",
        },
      ],
    },
    bdvConfirm(ctx, {}),
    bdvReceipt(),
  ];
}

function bdvInterbank(ctx: BuildContext): StepSpec[] {
  const doc = bdvDocument(ctx.destination.destinationDocument);
  const bankPrefix = `${ctx.destination.destinationBankCode ?? ""} - `;
  const holder = ctx.destination.destinationHolder ?? "";
  return [
    ...bdvPrelude(),
    bdvLogin(),
    {
      kind: "login",
      primitives: [
        { op: "tap_desc", args: { content_desc: "Transferencias\nTab 2 of 6" } },
        { op: "exists_desc", args: { content_desc: "Tarjeta de crédito", timeout: 6 } },
        { op: "tap_desc", args: { content_desc: "Cuentas otros bancos" } },
        {
          op: "exists_desc",
          args: { content_desc: "Transferencias a otros bancos", timeout: 10 },
          readKey: "formScreen",
        },
      ],
    },
    bdvDebitProbe(),
    bdvPickDebit(),
    {
      kind: "login",
      primitives: [
        { op: "exists_desc_prefix", args: { content_desc: "Saldo disponible:", timeout: 5 } },
        { op: "exists_desc", args: { content_desc: "Banco:", timeout: 5 } },
        { op: "tap_desc", args: { content_desc: "Tipo de instrumento:" } },
        { op: "tap_desc", args: { content_desc: "Cuenta", timeout: 4 }, optional: true },
        {
          op: "exists_desc_prefix",
          args: { content_desc: "Tipo de instrumento:\nCuenta", timeout: 3 },
          readKey: "instrumentPicked",
        },
      ],
    },
    {
      kind: "login",
      primitives: [
        { op: "tap_desc", args: { content_desc: "Banco:" } },
        { op: "scroll_to_desc", args: { content_desc: bankPrefix } },
        {
          op: "tap_xpath",
          args: { xpath: `//*[starts-with(@content-desc,${JSON.stringify(bankPrefix)})]`, timeout: 8 },
        },
      ],
    },
    {
      kind: "login",
      primitives: [
        {
          op: "exists_desc_prefix",
          args: { content_desc: `Banco:\n${bankPrefix}`, timeout: 5 },
          readKey: "bankPicked",
        },
      ],
    },
    {
      kind: "login",
      primitives: [
        { op: "scroll_to_desc", args: { content_desc: "Tipo:" }, optional: true },
        { op: "tap_desc", args: { content_desc: "Tipo:" } },
        { op: "tap_desc", args: { content_desc: doc.kind } },
        {
          op: "type_edittext",
          args: { index: 0, text: ctx.destination.destinationAccount ?? "", focus: true },
        },
        { op: "type_edittext", args: { index: 1, text: holder, focus: true } },
        { op: "hide_keyboard_if_shown", optional: true },
        { op: "scroll_to_desc", args: { content_desc: "Tipo:" }, optional: true },
        { op: "type_edittext", args: { index: 2, text: doc.digits, focus: true } },
      ],
    },
    {
      kind: "login",
      primitives: [
        { op: "hide_keyboard_if_shown", optional: true },
        { op: "type_edittext", args: { index: 3, text: bdvMinor(ctx.amount), focus: true } },
        { op: "hide_keyboard_if_shown", optional: true },
        { op: "type_edittext", args: { index: 4, text: "pago", focus: true } },
        { op: "hide_keyboard_if_shown", optional: true },
        { op: "scroll_to_desc", args: { content_desc: "Transferir" }, optional: true },
        { op: "tap_desc", args: { content_desc: "Transferir" } },
      ],
    },
    {
      kind: "login",
      primitives: [
        { op: "exists_desc", args: { content_desc: "Confirmar Operación", timeout: 20 }, readKey: "confirmScreen" },
        {
          op: "value_after",
          args: { label: "Transferencias a otros bancos", prefix: true, desc: true, timeout: 15 },
          readKey: "amountShown",
        },
        {
          op: "value_after",
          args: { label: "Nombre:", prefix: true, desc: true, timeout: 4 },
          readKey: "holderShown",
        },
        {
          op: "value_after",
          args: { label: "Identificación:", prefix: true, desc: true, timeout: 4 },
          readKey: "cedulaShown",
        },
        {
          op: "value_after",
          args: { label: "Banco:", prefix: true, desc: true, timeout: 4 },
          readKey: "bancoShown",
        },
      ],
    },
    bdvConfirm(ctx, holder ? { counterparty: holder } : {}),
    bdvReceipt(),
  ];
}

export function buildSteps(rail: RailDef, ctx: BuildContext): StepSpec[] {
  if (rail.code === "DEMO_FAKEBANK") return fakeBankSteps(ctx);
  if (rail.code === "DEMO_WEBBANK") return fakeWebBankSteps(ctx);
  if (isBdv(ctx.providerCode)) {
    if (rail.code === "PAGO_MOVIL_VE") return bdvPagoMovil(ctx);
    if (rail.code === "TRANSFER_INTRABANK_VE") return bdvIntrabank(ctx);
    if (rail.code === "TRANSFER_INTERBANK_VE") return bdvInterbank(ctx);
  }
  return [
    {
      kind: "login",
      special: "login",
      args: { method: { kind: "none" } },
    },
    {
      kind: "confirm",
      special: "confirm",
      args: {
        sendGesture: "tap",
        sendButton: GENERIC_SEND,
        sendTimeout: 12,
        sendSettle: 0.4,
        successText: GENERIC_SUCCESS,
        successTimeout: 30,
        twoFa: "none",
        receiptIdLabel: "COELSA ID",
        requireReceiptId: false,
        dryRun: ctx.dryRun,
        orderRef: ctx.orderRef,
        amount: ctx.amount,
        currency: ctx.currency,
        destination: ctx.destination,
      },
    },
  ];
}
