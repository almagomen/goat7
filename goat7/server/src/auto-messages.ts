import { config } from "./config.ts";
import { all, newId, nowIso, one, run } from "./db.ts";
import { chatService } from "./chat.ts";

export type TemplateEvent =
  | "ORDER_NEW_SELL"
  | "ORDER_NEW_BUY"
  | "ORDER_PAID_SELL"
  | "ORDER_PAID_BUY"
  | "ORDER_COMPLETED"
  | "ORDER_CANCELLED"
  | "KYC_VERIFIED_SELL"
  | "KYC_VERIFIED_BUY";

export interface TemplateDefinition {
  event: TemplateEvent;
  description: string;
  moment: "open" | "paid" | "closed" | "kyc";
  defaultBody: string;
}

export const TEMPLATE_VARIABLES = [
  "orderNumber",
  "counterparty",
  "cryptoAmount",
  "asset",
  "fiatAmount",
  "fiat",
  "price",
] as const;

export const TEMPLATE_EVENTS: TemplateDefinition[] = [
  {
    event: "ORDER_NEW_SELL",
    description: "Orden nueva en la que vendés",
    moment: "open",
    defaultBody:
      "- Realizas la transferencia\n- Marcas que pagaste\n- Aguardamos que ingrese y te libero",
  },
  {
    event: "ORDER_NEW_BUY",
    description: "Orden nueva en la que comprás",
    moment: "open",
    defaultBody:
      "En breve te realizo el pago.\n\n- Aguardas que te ingrese el dinero, y luego me liberas las cripto.",
  },
  {
    event: "ORDER_PAID_SELL",
    description: "La contraparte marcó que te pagó",
    moment: "paid",
    defaultBody:
      "Gracias por realizar el pago. Las transferencias a veces pueden demorar pero nuestro equipo ya está pendiente del ingreso para hacer la liberación. Muchas gracias por estar operando con nosotros.",
  },
  {
    event: "ORDER_PAID_BUY",
    description: "Marcaste que le pagaste a la contraparte",
    moment: "paid",
    defaultBody:
      "Ya realizamos el pago. Quedamos atentos a la liberación de las criptomonedas.",
  },
  {
    event: "ORDER_COMPLETED",
    description: "La orden se completó",
    moment: "closed",
    defaultBody: "La operación se ha completado exitosamente. Gracias por operar con nosotros.",
  },
  {
    event: "ORDER_CANCELLED",
    description: "La orden se canceló",
    moment: "closed",
    defaultBody:
      "La orden ha sido cancelada. Si necesitas asistencia, no dudes en contactarnos.",
  },
  {
    event: "KYC_VERIFIED_SELL",
    description: "La contraparte terminó la verificación de identidad (vendés)",
    moment: "kyc",
    defaultBody:
      "Tu verificación de identidad ha sido completada exitosamente. Ya puedes continuar operando.",
  },
  {
    event: "KYC_VERIFIED_BUY",
    description: "La contraparte terminó la verificación de identidad (comprás)",
    moment: "kyc",
    defaultBody:
      "Tu verificación de identidad ha sido completada exitosamente. Ya puedes continuar operando.",
  },
];

const EVENT_BY_CODE = new Map<string, TemplateDefinition>(
  TEMPLATE_EVENTS.map((item) => [item.event, item]),
);

interface TemplateRow {
  id: string;
  business_id: string;
  account_id: string;
  name: string;
  event: string;
  body: string;
  enabled: number;
  created_at: string;
  updated_at: string;
}

export interface TemplateView {
  event: string;
  description: string;
  variables: string[];
  requiredVariables: string[];
  alwaysOn: boolean;
  bot: boolean;
  moment: string;
  maxLength: number;
  defaultBody: string;
  body: string | null;
  enabled: boolean;
}

export interface OrderTemplateContext {
  orderNumber: string;
  counterpart: string | null;
  amount: string | null;
  asset: string | null;
  totalPrice: string | null;
  fiat: string | null;
  price: string | null;
}

function templateRows(businessId: string, accountId: string): TemplateRow[] {
  return all<TemplateRow>(
    "SELECT * FROM message_templates WHERE business_id = ? AND account_id = ?",
    businessId,
    accountId,
  );
}

function render(body: string, context: OrderTemplateContext): string {
  const values: Record<string, string> = {
    orderNumber: context.orderNumber,
    counterparty: context.counterpart ?? "",
    cryptoAmount: context.amount ?? "",
    asset: context.asset ?? "",
    fiatAmount: context.totalPrice ?? "",
    fiat: context.fiat ?? "",
    price: context.price ?? "",
  };
  return body
    .replace(/\{\{\s*([a-zA-Z]+)\s*\}\}/g, (match, key: string) => values[key] ?? match)
    .replace(/\{([a-zA-Z]+)\}/g, (match, key: string) => values[key] ?? match);
}

export class AutoMessageService {
  templates(businessId: string, accountId: string): Record<string, unknown> {
    const rows = new Map(templateRows(businessId, accountId).map((row) => [row.event, row]));
    return {
      channel: "BINANCE",
      automaticMessagesOn: config.autoMessages,
      quickReplyVariables: [...TEMPLATE_VARIABLES],
      events: TEMPLATE_EVENTS.map((definition): TemplateView => {
        const row = rows.get(definition.event);
        return {
          event: definition.event,
          description: definition.description,
          variables: [...TEMPLATE_VARIABLES],
          requiredVariables: [],
          alwaysOn: false,
          bot: false,
          moment: definition.moment,
          maxLength: 2000,
          defaultBody: definition.defaultBody,
          body: row ? row.body : null,
          enabled: row ? Boolean(row.enabled) : true,
        };
      }),
      quickReplies: [],
    };
  }

  upsert(
    businessId: string,
    accountId: string,
    event: string,
    body: string | null,
    enabled: boolean,
  ): TemplateView {
    const definition = EVENT_BY_CODE.get(event);
    if (!definition) throw new Error(`evento desconocido: ${event}`);
    const trimmed = (body ?? "").trim().slice(0, 2000);
    const now = nowIso();
    const existing = one<TemplateRow>(
      "SELECT * FROM message_templates WHERE business_id = ? AND account_id = ? AND event = ?",
      businessId,
      accountId,
      event,
    );
    if (existing) {
      run(
        `UPDATE message_templates
            SET body = ?, enabled = ?, updated_at = ?
          WHERE id = ?`,
        trimmed || definition.defaultBody,
        enabled ? 1 : 0,
        now,
        existing.id,
      );
    } else {
      run(
        `INSERT INTO message_templates
          (id, business_id, account_id, name, event, body, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        newId("mtp"),
        businessId,
        accountId,
        definition.description,
        event,
        trimmed || definition.defaultBody,
        enabled ? 1 : 0,
        now,
        now,
      );
    }
    const saved = one<TemplateRow>(
      "SELECT * FROM message_templates WHERE business_id = ? AND account_id = ? AND event = ?",
      businessId,
      accountId,
      event,
    );
    return {
      event,
      description: definition.description,
      variables: [...TEMPLATE_VARIABLES],
      requiredVariables: [],
      alwaysOn: false,
      bot: false,
      moment: definition.moment,
      maxLength: 2000,
      defaultBody: definition.defaultBody,
      body: saved ? saved.body : null,
      enabled: saved ? Boolean(saved.enabled) : enabled,
    };
  }

  dispatchSoon(
    businessId: string,
    accountId: string,
    orderNumber: string,
    event: TemplateEvent,
    context: OrderTemplateContext,
  ): void {
    setImmediate(() => {
      this.dispatch(businessId, accountId, orderNumber, event, context);
    });
  }

  dispatch(
    businessId: string,
    accountId: string,
    orderNumber: string,
    event: TemplateEvent,
    context: OrderTemplateContext,
  ): boolean {
    if (!config.autoMessages) return false;
    const definition = EVENT_BY_CODE.get(event);
    if (!definition) return false;
    const row = one<TemplateRow>(
      "SELECT * FROM message_templates WHERE business_id = ? AND account_id = ? AND event = ?",
      businessId,
      accountId,
      event,
    );
    if (row && !row.enabled) return false;
    const body = render(row && row.body ? row.body : definition.defaultBody, context).trim();
    if (!body) return false;
    try {
      chatService.enqueue({
        businessId,
        accountId,
        orderNumber,
        content: body,
        idempotencyKey: `auto:${event}:${accountId}:${orderNumber}`,
      });
      return true;
    } catch (error) {
      if (process.env.AUTO_DEBUG === "1") console.error("[auto] enqueue error", error);
      return false;
    }
  }
}

export const autoMessages = new AutoMessageService();
