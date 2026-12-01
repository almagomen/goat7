/**
 * Reporte de soporte: la página que abre el link del banner, alta de ticket,
 * vínculo con la orden y cierre desde el panel admin.
 *
 * Corre contra un micro con SEED_DEMO=1 en 8799.
 *
 * Uso:
 *   node --experimental-strip-types scripts/support.ts
 */

const BASE = process.env.SUPPORT_BASE ?? "http://127.0.0.1:8799";
const ADMIN = process.env.SUPPORT_ADMIN ?? "dev-admin-token";

const log = (...parts: unknown[]) => console.log("[support]", ...parts);

async function request(
  path: string,
  init: RequestInit = {},
  token?: string,
): Promise<{ status: number; json: any; text: string }> {
  const res = await fetch(BASE + path, {
    ...init,
    headers: {
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

async function main(): Promise<void> {
  const page = await request("/silver/soporte/nuevo?source=exe&version=v9.9.9&device=Pixel&order=OP-123");
  if (page.status !== 200) throw new Error(`página ${page.status}`);
  for (const marker of ["Reportar un pago", "sMessage", "sOrder", "/api/v1/support/reports"]) {
    if (!page.text.includes(marker)) throw new Error(`página sin ${marker}`);
  }
  log("página ok");

  const short = await request("/api/v1/support/reports", {
    method: "POST",
    body: JSON.stringify({ message: "corto" }),
  });
  if (short.status !== 400) throw new Error(`mensaje corto aceptado: ${short.status}`);
  log("mensaje corto rechazado");

  const badEmail = await request("/api/v1/support/reports", {
    method: "POST",
    body: JSON.stringify({ message: "fallo el pago en el banco", email: "no-es-email" }),
  });
  if (badEmail.status !== 400) throw new Error(`email inválido aceptado: ${badEmail.status}`);
  log("email inválido rechazado");

  const overview = await request("/admin/overview", {}, ADMIN);
  if (overview.status !== 200) throw new Error(`overview ${overview.status}`);
  const orders = (overview.json.orders ?? []) as Array<{ external_id: string; business_id: string }>;
  const order = orders[0];

  const created = await request("/api/v1/support/reports", {
    method: "POST",
    body: JSON.stringify({
      source: "exe",
      version: "v9.9.9",
      device: "Pixel",
      order: order ? order.external_id : "OP-INEXISTENTE",
      email: "ops@test.local",
      message: "el pago quedó trabado en la pantalla de confirmación",
    }),
  });
  if (created.status !== 201 || !created.json?.ticketId) {
    throw new Error(`alta ${created.status}: ${created.text}`);
  }
  const ticketId = created.json.ticketId as string;
  log(`ticket ${ticketId}`);

  const listed = await request("/admin/support", {}, ADMIN);
  if (listed.status !== 200) throw new Error(`lista ${listed.status}`);
  const report = (listed.json.reports as Array<Record<string, any>>).find((r) => r.id === ticketId);
  if (!report) throw new Error("ticket ausente en la lista");
  if (report.status !== "open") throw new Error(`estado ${report.status}`);
  if (!report.message.includes("trabado")) throw new Error("mensaje no guardado");
  if (order && report.business_id !== order.business_id) {
    throw new Error(`negocio ${report.business_id} != ${order.business_id}`);
  }
  log(order ? "ticket ligado a la orden" : "ticket sin orden existente");

  const closed = await request(
    "/admin/support",
    { method: "POST", body: JSON.stringify({ id: ticketId, status: "closed" }) },
    ADMIN,
  );
  if (closed.status !== 200) throw new Error(`cierre ${closed.status}`);

  const relisted = await request("/admin/support", {}, ADMIN);
  const after = (relisted.json.reports as Array<Record<string, any>>).find((r) => r.id === ticketId);
  if (after?.status !== "closed") throw new Error(`estado final ${after?.status}`);
  log("ticket cerrado");

  const unknown = await request(
    "/admin/support",
    { method: "POST", body: JSON.stringify({ id: "sup_noexiste", status: "closed" }) },
    ADMIN,
  );
  if (unknown.status !== 404) throw new Error(`ticket inexistente: ${unknown.status}`);
  log("ticket inexistente 404");

  log("OK");
}

main().catch((error) => {
  console.error("[support] FAIL", error);
  process.exit(1);
});
