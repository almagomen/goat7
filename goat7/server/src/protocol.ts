import { z } from "zod";

export const EVENTS = {
  stepExecute: "step.execute",
  stepResult: "step.result",
  queueStatus: "queue.status",
  queueConfirmRequired: "queue.confirm_required",
  queueConfirm: "queue.confirm",
  credentialsNeeded: "credentials.needed",
  credentialsLoaded: "credentials.loaded",
  accountsAvailable: "accounts.available",
  messageRejected: "message.rejected",
  executionFinished: "execution.finished",
  paymentInitiate: "payment.initiate",
  payment2faCode: "payment.2fa.code",
  payment2faRequest: "payment.2fa.request",
  payment2faThresholds: "payment.2fa.thresholds",
  payment2faThresholdsSet: "payment.2fa.thresholds.set",
  profile: "profile",
  profileGet: "profile.get",
  bankAccountBanks: "bank-account.banks",
  bankAccountCreate: "bank-account.create",
  bankAccountCreated: "bank-account.created",
  bankAccountMove: "bank-account.move",
  bankAccountMoved: "bank-account.moved",
  devicesAnnounce: "devices.announce",
  reconCapture: "recon.capture",
  reconScreenshot: "recon.screenshot",
} as const;

export const Envelope = z
  .object({
    event: z.string().min(1),
    data: z.unknown(),
  })
  .strict();

export const StepError = z
  .object({
    type: z.string().min(1),
    message: z.string(),
  })
  .strict();

export const Timing = z
  .object({
    op: z.string(),
    ms: z.number().nonnegative(),
    ok: z.boolean(),
  })
  .strict();

export const StepResultData = z
  .object({
    executionId: z.string().min(1),
    stepId: z.string().min(1),
    ok: z.boolean(),
    reads: z.record(z.unknown()).optional(),
    failedIndex: z.number().int().nonnegative().optional(),
    error: StepError.optional(),
    xml: z.string().optional(),
    captures: z.array(z.record(z.unknown())).max(128).optional(),
    timings: z.array(Timing).max(512).optional(),
    screenshotB64: z.string().max(2_000_000).optional(),
    terminalStatus: z.enum(["completed", "failed"]).optional(),
    failureReason: z.string().optional(),
    providerPaymentId: z.string().optional(),
  })
  .strict();

export const AnnouncedDevice = z
  .object({
    fingerprint: z.string().min(1),
    online: z.boolean(),
    packages: z.array(z.string()).max(512),
    serial: z.string().optional(),
    label: z.string().optional(),
    alias: z.string().optional(),
    deviceType: z.enum(["EMULATOR", "PHYSICAL"]).optional(),
  })
  .strict();

export const DevicesAnnounceData = z
  .object({
    devices: z.array(AnnouncedDevice).max(64),
    capabilities: z.array(z.string()).max(32).optional(),
  })
  .strict();

export const QueueConfirmData = z
  .object({
    execute: z.array(z.string()).max(512),
    discard: z.array(z.string()).max(512),
  })
  .strict();

export const PaymentInitiateData = z
  .object({
    accountRef: z.string().min(1),
    amount: z.string().min(1).max(24),
    executionRail: z.string().min(1),
    dryRun: z.boolean(),
    twoFactorCode: z.string().regex(/^\d{6}$/).optional(),
  })
  .catchall(z.string());

export const ProfileGetData = z.object({}).strict();
export const Payment2faRequestData = z.object({}).strict();
export const BankAccountBanksData = z.object({}).strict();

export const ThresholdsSetData = z
  .object({
    thresholds: z.record(z.number().nonnegative()),
    twoFactorCode: z.string().regex(/^\d{6}$/).optional(),
  })
  .strict();

export const BankAccountMoveData = z
  .object({
    accountRef: z.string().min(1),
    deviceFingerprint: z.string().min(1),
  })
  .strict();

export const BankAccountCreateData = z
  .object({
    providerCode: z.string().min(1),
    deviceFingerprint: z.string().min(1),
    label: z.string().max(120).optional(),
  })
  .strict();

export const CredentialsLoadedData = z
  .object({
    accountRefs: z.array(z.string()).max(512),
  })
  .strict();

export const RECON_RAILS = [
  "PAGO_MOVIL_VE",
  "TRANSFER_INTRABANK_VE",
  "TRANSFER_INTERBANK_VE",
  "TRANSFER_AR",
  "TRANSFER_LEMON_AR",
  "BREB_KEYS_CO",
] as const;

export const ReconCaptureData = z
  .object({
    bankSlug: z.string().min(1),
    sessionId: z.string().min(1),
    paymentIndex: z.number().int().nonnegative(),
    rail: z.enum(RECON_RAILS).optional(),
    appVersion: z.string(),
    channel: z.string().optional(),
    startUrl: z.string().optional(),
    captures: z.array(z.record(z.unknown())).max(2048).optional(),
    done: z.boolean(),
  })
  .strict();

export const ReconScreenshotData = z
  .object({
    bankSlug: z.string().min(1),
    sessionId: z.string().min(1),
    paymentIndex: z.number().int().nonnegative(),
    seq: z.number().int().nonnegative(),
    jpgB64: z.string().min(1),
  })
  .strict();

export const INBOUND = {
  [EVENTS.stepResult]: StepResultData,
  [EVENTS.devicesAnnounce]: DevicesAnnounceData,
  [EVENTS.queueConfirm]: QueueConfirmData,
  [EVENTS.paymentInitiate]: PaymentInitiateData,
  [EVENTS.profileGet]: ProfileGetData,
  [EVENTS.payment2faRequest]: Payment2faRequestData,
  [EVENTS.payment2faThresholdsSet]: ThresholdsSetData,
  [EVENTS.bankAccountBanks]: BankAccountBanksData,
  [EVENTS.bankAccountMove]: BankAccountMoveData,
  [EVENTS.bankAccountCreate]: BankAccountCreateData,
  [EVENTS.credentialsLoaded]: CredentialsLoadedData,
  [EVENTS.reconCapture]: ReconCaptureData,
  [EVENTS.reconScreenshot]: ReconScreenshotData,
} as const;

export type InboundEvent = keyof typeof INBOUND;

export function isInboundEvent(name: string): name is InboundEvent {
  return Object.hasOwn(INBOUND, name);
}

export const Primitive = z
  .object({
    op: z.string().min(1),
    args: z.record(z.unknown()).optional(),
    readKey: z.string().min(1).optional(),
    optional: z.boolean().optional(),
  })
  .strict();

export const StepExecuteData = z
  .object({
    executionId: z.string().min(1),
    stepId: z.string().min(1),
    special: z.enum(["login", "confirm", "receipt"]).optional(),
    args: z.record(z.unknown()).optional(),
    expected: z.record(z.unknown()).optional(),
    primitives: z.array(Primitive).max(256).optional(),
    notices: z.array(z.record(z.unknown())).max(64).optional(),
    dryRun: z.boolean().optional(),
    deviceFingerprint: z.string().optional(),
    captureXml: z.boolean().optional(),
    collectTimings: z.boolean().optional(),
    timeoutMs: z.number().int().positive().optional(),
  })
  .strict();

export type StepExecute = z.infer<typeof StepExecuteData>;
export type StepResult = z.infer<typeof StepResultData>;
export type DevicesAnnounceData = z.infer<typeof DevicesAnnounceData>;
export type QueueConfirmData = z.infer<typeof QueueConfirmData>;
export type PaymentInitiateData = z.infer<typeof PaymentInitiateData>;
export type ThresholdsSetData = z.infer<typeof ThresholdsSetData>;
export type BankAccountCreateData = z.infer<typeof BankAccountCreateData>;
export type BankAccountMoveData = z.infer<typeof BankAccountMoveData>;
export type ReconCaptureData = z.infer<typeof ReconCaptureData>;
export type ReconScreenshotData = z.infer<typeof ReconScreenshotData>;
export type CredentialsLoadedData = z.infer<typeof CredentialsLoadedData>;

export interface RailField {
  key: string;
  label: string;
  type?: "text" | "select";
  pattern?: string;
  maxLength?: number;
  required?: boolean;
  placeholder?: string;
  optionsRef?: string;
}

export interface RailDef {
  code: string;
  label?: string;
  currency: string;
  fields: RailField[];
}

export interface RailFieldsEntry {
  label?: string;
  currency: string;
  fields: RailField[];
}

export interface AccountView {
  accountRef: string;
  providerCode: string;
  bankLabel: string;
  channel: string;
  rails: string[];
  deviceFingerprint?: string;
}

export interface AccountsAvailable {
  accounts: AccountView[];
  veBanks: Array<{ code: string; name: string }>;
  railFields: Record<string, RailFieldsEntry>;
  railFieldsByProvider: Record<string, Record<string, RailFieldsEntry>>;
  paymentTwoFactor: {
    manualPaymentsEnabled: boolean;
    thresholds: Record<string, number>;
    method: "totp" | "email" | null;
  };
  bankPackages: string[];
}

export interface Profile {
  user: { id: string; email: string; role: string; firstName?: string; lastName?: string };
  plan: { name: string; status: string; endDate: string | null } | null;
  credits: { balance: string; low: boolean } | null;
  paymentTwoFactor: AccountsAvailable["paymentTwoFactor"];
}

export interface ExecutionFinished {
  status: "completed" | "failed" | "dry_run" | "already_sent";
  failureCode?: string;
  reference: string;
  currency: string;
  amount: string;
  deviceFingerprint?: string;
}

export interface QueueStatus {
  pending: number;
  active: number;
  waiting: Array<{
    executionId: string;
    destinationHolder: string;
    destinationAccount: string;
    currency: string;
    amount: string;
    reference: string;
  }>;
}

export interface QueueHeldItem {
  executionId: string;
  destinationHolder: string;
  destinationAccount: string;
  currency: string;
  amount: string;
  reference: string;
  dryRun: boolean;
}

export interface QueueConfirmRequired {
  items: QueueHeldItem[];
  offlineThresholdMs: number;
}
