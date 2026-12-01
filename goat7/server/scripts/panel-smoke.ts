const BASE = process.env.BASE ?? "http://127.0.0.1:8799";
const EMAIL = process.env.SEED_EMAIL ?? "demo@goat7.local";
const PASSWORD = process.env.SEED_PASSWORD ?? "demo1234";

let failures = 0;

function ok(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    console.log(`PASS ${name}${detail ? ` — ${detail}` : ""}`);
  } else {
    failures += 1;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

async function request(
  path: string,
  options: { method?: string; token?: string; body?: unknown } = {},
): Promise<{ status: number; json: any; text: string }> {
  const headers: Record<string, string> = {};
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${BASE}${path}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json, text };
}

async function main(): Promise<void> {
  const health = await request("/health");
  ok("health", health.status === 200 && health.json?.ok === true);

  const page = await request("/app");
  ok("panel html", page.status === 200 && page.text.includes("GOAT7"), `status=${page.status}`);

  const root = await fetch(`${BASE}/`, { redirect: "manual" });
  ok("root redirect", root.status === 302 && root.headers.get("location") === "/app");

  const unauthorized = await request("/api/v1/binance-accounts/user-accounts");
  ok("auth required", unauthorized.status === 401);

  const login = await request("/api/v1/auth/login", {
    method: "POST",
    body: { email: EMAIL, password: PASSWORD },
  });
  ok("login", login.status === 200 && typeof login.json?.token === "string", `status=${login.status}`);
  const token = login.json?.token;
  if (!token) {
    console.log(`\n${failures} fallas`);
    process.exit(1);
  }

  const me = await request("/api/v1/users/me", { token });
  ok("users/me", me.status === 200 && me.json?.user?.email === EMAIL);

  const accounts = await request("/api/v1/binance-accounts/user-accounts", { token });
  ok(
    "user-accounts",
    accounts.status === 200 && Array.isArray(accounts.json?.data),
    `cuentas=${accounts.json?.data?.length ?? "?"}`,
  );

  const setup = await request("/api/v1/setup-status", { token });
  ok(
    "setup-status",
    setup.status === 200 && Array.isArray(setup.json?.setup?.pasos) && setup.json.setup.pasos.length === 4,
    `pasos=${setup.json?.setup?.pasos?.length ?? "?"}`,
  );

  const dashboard = await request("/api/v1/dashboard/home-summary?tz=America%2FCaracas", { token });
  ok(
    "dashboard",
    dashboard.status === 200 && Array.isArray(dashboard.json?.days) && dashboard.json.days.length === 7,
  );

  const egress = await request("/api/v1/binance-accounts/egress-ip", { token });
  ok("egress-ip", egress.status === 200 && "ip" in (egress.json ?? {}), `ip=${egress.json?.ip ?? "null"}`);

  const shortKey = await request("/api/v1/binance-accounts/connect", {
    method: "POST",
    token,
    body: { name: "prueba", apiKey: "corta", apiSecret: "corta" },
  });
  ok(
    "connect valida claves",
    shortKey.status === 400 && shortKey.json?.error?.code === "VALIDATION",
    `status=${shortKey.status} code=${shortKey.json?.error?.code ?? "?"}`,
  );

  const missing = await request("/api/v1/binance-accounts/bac_inexistente", { token });
  ok("cuenta inexistente", missing.status === 404);

  const noAuthOrders = await request("/api/v1/binance-accounts/bac_x/orders");
  ok("orders requiere auth", noAuthOrders.status === 401);

  const noAuthRecon = await request("/api/v1/recon/sessions");
  ok("recon requiere auth", noAuthRecon.status === 401);

  const recon = await request("/api/v1/recon/sessions", { token });
  ok(
    "recon lista",
    recon.status === 200 && Array.isArray(recon.json?.data),
    `sesiones=${recon.json?.data?.length ?? "?"}`,
  );
  const firstSession = recon.json?.data?.[0];
  if (firstSession) {
    const detail = await request(
      `/api/v1/recon/sessions/${encodeURIComponent(firstSession.sessionId)}`,
      { token },
    );
    ok(
      "recon detalle",
      detail.status === 200 && Array.isArray(detail.json?.data?.paymentsDetail),
      `pagos=${detail.json?.data?.paymentsDetail?.length ?? "?"}`,
    );
    const firstShot = detail.json?.data?.shotsDetail?.[0];
    if (firstShot) {
      const shot = await fetch(
        `${BASE}/api/v1/recon/sessions/${encodeURIComponent(firstSession.sessionId)}/shots/${encodeURIComponent(firstShot.name)}`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      ok("recon screenshot", shot.status === 200 && shot.headers.get("content-type") === "image/jpeg");
    } else {
      ok("recon screenshot", true, "sin screenshots en la sesión");
    }
    const traversal = await request("/api/v1/recon/sessions/..%2F..%2Fetc", { token });
    ok("recon bloquea traversal", traversal.status === 404, `status=${traversal.status}`);
  } else {
    ok("recon detalle", true, "sin sesiones");
  }

  const noAuthP2p = await request("/api/v1/bank-integrations");
  ok("pagos requiere auth", noAuthP2p.status === 401);

  const integrations = await request("/api/v1/bank-integrations", { token });
  ok(
    "pagos lista",
    integrations.status === 200 &&
      Array.isArray(integrations.json?.data) &&
      Array.isArray(integrations.json?.accounts),
    `integraciones=${integrations.json?.data?.length ?? "?"}`,
  );

  const stats = await request("/api/v1/bank-integrations/today-stats", { token });
  ok("pagos stats", stats.status === 200 && typeof stats.json?.data?.paid === "number");

  const pauses = await request("/api/v1/bank-integrations/pauses", { token });
  ok("pagos pausas", pauses.status === 200 && Array.isArray(pauses.json?.data));

  const holds = await request("/api/v1/bank-integrations/queue-holds", { token });
  ok("pagos retenidos", holds.status === 200 && Array.isArray(holds.json?.data));

  const systemLimit = await request("/api/v1/bank-integrations/system-payment-limit", { token });
  ok("pagos limite global", systemLimit.status === 200 && "limit" in (systemLimit.json ?? {}));

  const createInvalid = await request("/api/v1/bank-integrations", {
    token,
    method: "POST",
    body: { binanceAccountId: "bac_x", accountRef: "acc_x", rail: "PAGO_MOVIL_VE", payMethod: "Pago móvil" },
  });
  ok("pagos valida cuenta", createInvalid.status === 404, `status=${createInvalid.status}`);

  const payMissing = await request("/api/v1/binance-orders/ORDEN_INEXISTENTE/pay", {
    token,
    method: "POST",
    body: {},
  });
  ok("pagos orden inexistente", payMissing.status === 404, `status=${payMissing.status}`);

  console.log(failures === 0 ? "\nPASS panel-smoke" : `\n${failures} fallas`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
