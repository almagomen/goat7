# GOAT7 · micro (clon)

Servidor de pagos reconstruido: dueño de órdenes, cola, rieles, steps, 2FA, créditos, dispositivos y
recon. Node 24 + TypeScript ejecutado con `--experimental-strip-types`, SQLite de `node:sqlite`,
`ws` y `zod`. Sin dependencias nativas.

`SPEC.md` (raíz del workspace) es el contrato recuperado del `.exe` original. Este micro lo implementa;
el binario original no se toca.

---

## Arranque

La forma rápida en Windows: doble clic en **`..\ABRIR-PANEL.cmd`**. Arranca el demo en
`http://127.0.0.1:8787/panel` con datos persistentes en `..\data\demo` y configuración editable en
`..\data\demo\panel.env`. Manual de operación: `..\docs\MANUAL.md`.

Arranque manual:

```powershell
cd goat7\server
npm install
$env:SEED_DEMO="1"
npm start
```

Demo: `demo@goat7.local` / `demo1234`. Health: `GET http://127.0.0.1:8787/health`.
El agente usa `ws://127.0.0.1:8787/device-agent` por defecto.

Producción (servicio, TLS, backups, upgrade y restore): ver `..\docs\DEPLOY.md`.
Backup local: `npm run backup`; restore: `npm run restore -- D:\backups\goat7-... --force`.

---

## Variables de entorno

| Variable | Default | Para qué |
|---|---|---|
| `PORT` | `8787` | Puerto HTTP + WS |
| `DB_PATH` | `./data/goat7.db` | SQLite; se crea con migraciones |
| `RECON_DIR` | `./data/recon` | Capturas de recon por negocio/sesión |
| `ADMIN_TOKEN` | `dev-admin-token` | `Authorization: Bearer` para `/admin/*` |
| `ACCESS_TTL_MIN` | `60` | Vida del access token de agente |
| `REFRESH_TTL_DAYS` | `30` | Vida del refresh token |
| `STEP_TIMEOUT_MS` | `120000` | Timeout declarado al agente en `step.execute` |
| `OFFLINE_THRESHOLD_MS` | `30000` | Caída mínima para pedir confirmación de cola |
| `QUEUE_HOLD_TTL_MS` | `900000` | Vida de un pago retenido sin confirmar |
| `QUEUE_SWEEP_MS` | `30000` | Barrido de retenidos vencidos |
| `BUSY_RETRY_MS` | `5000` | Espera antes de reintentar un `DeviceBusy` |
| `BUSY_RETRY_MAX` | `60` | Reintentos de `DeviceBusy` antes de fallar |
| `MIN_AGENT_VERSION` | vacío | Versión mínima del agente; debajo rechaza pagos con `UPDATE_REQUIRED` |
| `DEFAULT_FEE_MINOR` | `0` | Fee inicial de negocios nuevos |
| `PAYMENTS_ENABLED` | `1` | Interruptor global de pagos |
| `LOG_LEVEL` | `info` | Nivel de log |
| `SEED_DEMO` | vacío | `1` siembra negocio/usuario demo |
| `SEED_EMAIL` / `SEED_PASSWORD` | demo | Credenciales sembradas |
| `DEV_2FA_CODE` | vacío | Código fijo para probar 2FA local |
| `EMAIL_CODE_FILE` | `./data/email-codes.log` | Códigos de email 2FA (login y pagos; texto plano, sólo dev) |
| `EMAIL_CODE_COOLDOWN_SEC` | `30` | Espera mínima entre códigos de email |
| `EMAIL_CODE_TTL_MIN` | `10` | Vida del código de email |
| `KYC_DIR` | `./data/kyc` | Adjuntos KYC (`<businessId>/doc_*.ext`); fuera de la DB |
| `KYC_MAX_BYTES` | `3000000` | Tope del adjunto KYC (JPG/PNG/WEBP/PDF) |
| `DEV_EMAIL_CODE` | vacío | Código fijo para `desktop/authorize` (cae a `DEV_2FA_CODE`) |
| `PANEL_URL` | `http://127.0.0.1:<PORT>` | URL pública del panel, usada en los links de update |
| `UPDATE_DIR` | `./data/updates` | `latest.json`, `.sig` y artefactos publicados |
| `UPDATE_SIGNING_KEY` | vacío | PEM EC P-256 (o base64 de PEM) para firmar updates |
| `UPDATE_PUBLIC_KEY` | vacío | PEM/base64 de la clave pública, sólo para diagnóstico admin |
| `ORDER_SIGNING_KEY` | vacío | PEM EC P-256 (o base64) para firmar órdenes en `step.execute` |
| `BINANCE_BASE_URL` | `https://api.binance.com` | Base de la API de Binance; las pruebas apuntan a un mock |
| `BINANCE_MASTER_KEY` | vacío | AES-256-GCM en base64 (32 bytes); si falta se genera `binance-master.key` junto a la DB |
| `BINANCE_POLL_MS` | `30000` | Intervalo del poller de órdenes P2P por cuenta |
| `BINANCE_RECV_WINDOW` | `5000` | `recvWindow` de las firmas HMAC |
| `BINANCE_AGENT_SAPI` | `0` | `1` usa Agent SAPI para listar/publicar/editar anuncios sin puente |
| `P2P_AUTOMATION_MS` | `15000` | Cada cuánto el motor revisa integraciones con auto pago |
| `SYSTEM_PAYMENT_LIMIT` | vacío | Tope global por orden para pagos automáticos |
| `P2P_DEBUG` | vacío | `1` loguea el ciclo del motor de pagos |
| `EGRESS_IP` | vacío | IP fija que se muestra para restringir la API key; si falta se autodetecta |
| `CHAT_TRANSPORT` | `local` si no hay puente | `local`, `http` o `agent`; `agent` deja la cola para que la recoja el agente |
| `CHAT_BRIDGE_URL` | vacío | Base del puente que habla el contrato de chat/órdenes del vendor |
| `CHAT_BRIDGE_TOKEN` | vacío | `Authorization: Bearer` hacia el puente y `x-bridge-token` para el inbound |
| `CHAT_OUTBOX_MS` | `3000` | Cada cuánto se procesa la cola de mensajes |
| `CHAT_MAX_ATTEMPTS` | `6` | Reintentos antes de marcar un mensaje como `failed` |
| `AUTO_RECEIPT` | `1` | Manda el comprobante al chat cuando una ejecución termina `paid` |
| `AUTO_MARK_PAID` | `0` | Marca la orden como pagada en Binance después del comprobante |
| `AUTO_MESSAGES` | `1` | Dispara las plantillas de mensajes en eventos de orden |
| `ADS_AUTOMATION_MS` | `60000` | Cada cuánto se procesan acciones de anuncios y reprecios |
| `ADS_PRICE_COOLDOWN_MS` | `900000` | Espera mínima entre reprecios del mismo anuncio |
| `AD_ACTION_MAX_ATTEMPTS` | `6` | Reintentos antes de marcar una acción de anuncio como `failed` |
| `TRIAL_DAYS` | `7` | Duración de la prueba al registrar un negocio |
| `TRIAL_PLAN_CODE` | `basico` | Plan que se asigna a la prueba |
| `TRIAL_CREDITS_MINOR` | `500000` | Créditos de bienvenida de la prueba (`5000.00`) |
| `BILLING_AUTO_APPROVE` | `0` | `1` confirma solo las facturas manuales (sólo demo/pruebas) |
| `BILLING_SWEEP_MS` | `60000` | Cada cuánto se vencen suscripciones |
| `STRIPE_SECRET_KEY` | vacío | Habilita checkout de Stripe (`sk_live_...`/`sk_test_...`) |
| `STRIPE_WEBHOOK_SECRET` | vacío | Secreto `whsec_...` para validar `stripe-signature` |
| `BINANCE_PAY_API_KEY` | vacío | `Certificate-SN` de Binance Pay |
| `BINANCE_PAY_API_SECRET` | vacío | Secreto HMAC-SHA512 de Binance Pay |
| `NOTIFY_DELIVERY_MS` | `5000` | Cada cuánto se procesa la cola de avisos |
| `NOTIFY_RETRY_MS` | `30000` | Base del backoff de un envío fallido |
| `NOTIFY_MAX_ATTEMPTS` | `5` | Intentos antes de marcar un envío como `failed` |
| `EMAIL_PROVIDER` | vacío | `resend` (API de Resend) o `webhook` (POST genérico) |
| `EMAIL_API_URL` | `https://api.resend.com/emails` | Endpoint de envío |
| `EMAIL_API_KEY` | vacío | Clave de Resend; con `webhook` se usa como Bearer |
| `EMAIL_API_TOKEN` | = `EMAIL_API_KEY` | Token alternativo para el webhook |
| `EMAIL_FROM` | vacío | Remitente (`GOAT7 <avisos@...>`); obligatorio con Resend |
| `WHATSAPP_API_URL` | vacío | Endpoint que recibe `{channel, to, text}`; respaldo si no hay email |

---

## Mapa de módulos

- `config.ts` — env tipado, defaults, sin secretos en código.
- `db.ts` — apertura de SQLite, migraciones, helpers `one/all/run/tx`, `audit`, ids, ISO.
- `amount.ts` — parseo/normalización de montos por moneda.
- `totp.ts` — TOTP RFC 6238 para 2FA de usuario y umbrales.
- `protocol.ts` — eventos, esquemas zod estrictos, tipos de payload.
- `auth.ts` — usuarios, sesiones, tokens de agente, refresh, OAuth desktop PKCE.
- `mail.ts` — entrega de códigos por email en dev (`EMAIL_CODE_FILE`).
- `rate-limit.ts` — ventanas en memoria por email/IP para login, 2FA, recuperación y códigos.
- `credits.ts` — saldo, cargo, devolución, ledger.
- `rails.ts` — catálogo de bancos, rieles, recetas reales de BDV y `buildSteps` (grafo dinámico).
- `orchestrator.ts` — órdenes, ejecuciones, cola por cuenta, dispatch, steps, finish, retenidos.
- `ws.ts` — handshake de agente, whitelist estricta, hub de conexiones, recon a disco.
- `http.ts` — auth, tokens, OAuth, panel admin, banco demo, soporte, updates y health.
- `updates.ts` — publicación/firma de manifiestos y resolución segura de artefactos.
- `demo-bank.ts` — página del banco web de prueba (`/demo/bank`) para el riel `DEMO_WEBBANK`.
- `binance.ts` — cuentas, cifrado de claves, permisos, poller P2P, órdenes, métricas y setup.
- `binance-http.ts` — endpoints `/api/v1/binance-accounts/*`, `setup-status` y dashboard.
- `p2p-payments.ts` — integraciones método↔cuenta/riel, límites, pausas, pagos manuales y auto pago.
- `p2p-http.ts` — endpoints de integraciones, límites, pausas, retenidos, stats y pago de orden.
- `chat.ts` — hilos, mensajes, outbox con reintentos y transporte `local`/`http`/`agent`.
- `chat-http.ts` — endpoints de chats, acciones de orden y cola del agente.
- `order-actions.ts` — `mark-as-paid`, `release-asset`, `cancel`; verificación local y cola con reintentos.
- `ads.ts` — anuncios, referencias de precio, reprecio automático y cola de acciones.
- `ads-http.ts` — endpoints de anuncios, plantillas, referencias y analítica.
- `auto-messages.ts` — plantillas por evento de orden, render de variables y envío al chat.
- `metrics.ts` — analítica y clientes derivados de las órdenes locales.
- `subscriptions.ts` — planes, prueba, suscripciones, facturas, créditos y entitlements.
- `billing.ts` — checkout de Stripe/Binance Pay y verificación de webhooks.
- `billing-http.ts` — endpoints de planes, suscripción, facturas, webhooks y admin de planes.
- `team.ts` — operadores, cuotas del plan, 2FA, códigos de recuperación y auditoría.
- `team-http.ts` — endpoints de equipo, sesiones, seguridad y auditoría.
- `account.ts` — perfil, preferencias y buzón de avisos, KYC y notificaciones de eventos.
- `account-http.ts` — endpoints de perfil, notificaciones, KYC y revisión admin.
- `delivery.ts` — cola de entrega de avisos por email/WhatsApp, reintentos y backoff.
- `recon-http.ts` — sesiones de recon, XML descomprimido y screenshots con sesión.
- `panel.html` — SPA del panel servida en `/app`, sin build ni dependencias.
- `index.ts` — bootstrap, seed demo, barridos, poller de Binance, cierre ordenado.

---

## HTTP

Público:

```
POST /api/v1/auth/login
POST /api/v1/auth/verify-2fa
POST /api/v1/auth/password/forgot
POST /api/v1/auth/password/reset
POST /api/v1/auth/desktop/token
POST /device-agent/token/refresh
POST /device-agent/token/logout
GET  /oauth/authorize        (página)
POST /oauth/authorize        (formulario)
GET  /autorizar-app          (página del .exe original)
GET  /register               (alta web del .exe original)
POST /api/auth/register
GET  /api/auth/registration-state
GET  /demo/bank              (banco web de prueba)
GET  /app                    (panel de operaciones)
GET  /                       (redirige a /app)
GET  /updates/latest.json    (manifiesto firmado)
GET  /updates/latest.json.sig
GET  /updates/artifacts/<archivo>
GET  /health
```

Con sesión de usuario:

```
POST /api/v1/users/me/agent-tokens
POST /api/v1/users/me/2fa/send-email-code
POST /api/v1/auth/desktop/authorize
DELETE /api/desktop-app/authorize-request
GET  /api/v1/users/me

GET  /api/v1/binance-accounts/user-accounts
POST /api/v1/binance-accounts/connect
GET  /api/v1/binance-accounts/egress-ip
GET  /api/v1/binance-accounts/:id
DELETE /api/v1/binance-accounts/:id
POST /api/v1/binance-accounts/:id/key-permissions/refresh
POST /api/v1/binance-accounts/:id/poll
GET  /api/v1/binance-accounts/:id/orders
GET  /api/v1/binance-accounts/:id/orders/:orderNumber
GET  /api/v1/binance-accounts/:id/history-summary
GET  /api/v1/setup-status
GET  /api/v1/dashboard/home-summary

GET  /api/v1/bank-accounts
GET  /api/v1/bank-integrations
POST /api/v1/bank-integrations
GET  /api/v1/bank-integrations/:id
PATCH /api/v1/bank-integrations/:id
DELETE /api/v1/bank-integrations/:id
GET  /api/v1/bank-integrations/limits/:id
PUT  /api/v1/bank-integrations/limits/:id
GET  /api/v1/bank-integrations/today-stats
GET  /api/v1/bank-integrations/queue-holds
GET  /api/v1/bank-integrations/pauses
POST /api/v1/bank-integrations/pauses
DELETE /api/v1/bank-integrations/pauses/:id
GET  /api/v1/bank-integrations/system-payment-limit
GET  /api/v1/bank-integrations/ad-automation
GET  /api/v1/bank-integrations/binance-account/:accountId
POST /api/v1/binance-orders/:orderNumber/pay
GET  /api/v1/binance-orders/:orderNumber

GET  /api/v1/recon/sessions
GET  /api/v1/recon/sessions/:sessionId
GET  /api/v1/recon/sessions/:sessionId/shots/:name

GET  /api/v1/chats/threads
GET  /api/v1/chats/threads/:accountId/:orderNumber/messages
POST /api/v1/chats/threads/:accountId/:orderNumber/messages
POST /api/v1/chats/threads/:accountId/:orderNumber/image
POST /api/v1/chats/threads/:accountId/:orderNumber/read
GET  /api/v1/chats/viewers/:accountId
GET  /api/v1/chats/unread
POST /api/v1/chats/inbound
POST /api/v1/chats/flush

POST /api/v1/binance-accounts/:id/orders/:orderNumber/mark-as-paid
GET  /api/v1/binance-accounts/:id/orders/:orderNumber/can-release
GET  /api/v1/binance-accounts/:id/orders/:orderNumber/can-cancel
POST /api/v1/binance-accounts/:id/orders/:orderNumber/release-asset
POST /api/v1/binance-accounts/:id/orders/:orderNumber/cancel
GET  /api/v1/order-actions
POST /api/v1/order-actions/:id/complete
POST /api/v1/order-actions/:id/retry

POST /api/v1/binance-accounts/:id/ads/list
GET  /api/v1/ads
POST /api/v1/ads
GET  /api/v1/ads/:adId
PATCH /api/v1/ads/:adId
DELETE /api/v1/ads/:adId
POST /api/v1/ads/:adId/price
POST /api/v1/ads/:adId/pause
POST /api/v1/ads/:adId/resume
GET  /api/v1/ad-actions
POST /api/v1/ad-actions/:id/complete
POST /api/v1/ad-actions/:id/retry
GET  /api/v1/message-templates/accounts/:id
PUT  /api/v1/message-templates/accounts/:id/events/:event
GET  /api/v1/price-refs
PUT  /api/v1/price-refs/:asset/:fiat
POST /api/v1/price-refs/refresh
GET  /api/v1/dashboard/analytics
GET  /api/v1/clients

GET  /api/v1/plans
GET  /api/v1/subscription
GET  /api/v1/subscription/invoices
POST /api/v1/subscription/checkout
POST /api/v1/subscription/cancel
POST /api/v1/subscription/resume
POST /api/v1/billing/webhook/stripe
POST /api/v1/billing/webhook/binance-pay

GET   /api/v1/team/operators
POST  /api/v1/team/operators
PATCH /api/v1/team/operators/:id
POST  /api/v1/team/operators/:id/reset-password
GET   /api/v1/team/sessions
DELETE /api/v1/team/sessions/:id
POST  /api/v1/team/sessions/revoke-others
GET   /api/v1/team/security
POST  /api/v1/team/security/2fa/setup
POST  /api/v1/team/security/2fa/confirm
POST  /api/v1/team/security/2fa/disable
POST  /api/v1/team/security/recovery-codes
POST  /api/v1/users/me/password
GET   /api/v1/team/audit

GET   /api/v1/profile
PATCH /api/v1/profile
POST  /api/v1/profile/email
GET   /api/v1/notifications
GET   /api/v1/notifications/unread-count
POST  /api/v1/notifications/:id/read
POST  /api/v1/notifications/read-all
GET   /api/v1/notifications/preferences
PUT   /api/v1/notifications/preferences
GET   /api/v1/kyc
POST  /api/v1/kyc/submissions
```

Agente (`Bearer` access token de `/api/v1/users/me/agent-tokens`):

```
GET  /api/v1/agent/chat/pending
POST /api/v1/agent/chat/:outboxId/result
GET  /api/v1/agent/order-actions/pending
POST /api/v1/agent/order-actions/:id/result
GET  /api/v1/agent/ad-actions/pending
POST /api/v1/agent/ad-actions/:id/result
```

Admin (`Bearer ADMIN_TOKEN`):

```
GET  /admin/overview
GET  /admin/banks
GET  /admin/ledger
POST /admin/businesses
POST /admin/users
POST /admin/totp
POST /admin/credits
POST /admin/accounts
POST /admin/thresholds
GET  /admin/updates
POST /admin/updates/sign
GET  /admin/support
POST /admin/support
GET  /admin/plans
POST /admin/plans
GET  /admin/subscriptions
POST /admin/subscriptions
POST /admin/subscriptions/sweep
GET  /admin/invoices
POST /admin/invoices/confirm
GET  /admin/audit
GET  /admin/kyc
POST /admin/kyc/:id/review
GET  /admin/kyc/:id/document
GET  /admin/notifications/outbox
POST /admin/notifications/dispatch
```

---

## Panel

`GET /app` sirve `panel.html`: una SPA sin build, sin dependencias y sin Next.js. La sesión usa
el token de `/api/v1/auth/login` en `Authorization: Bearer` y se guarda en `localStorage`.
El login con TOTP pasa por `/api/v1/auth/verify-2fa`.

Vistas actuales:

- **Inicio** — KPIs de 7 días, onboarding de 4 pasos, plan/créditos y cuentas conectadas.
- **Binance** — IP de egreso, alta de cuenta y estado de permisos.
- **Órdenes** — lista P2P por cuenta, estado de pago y botón para pagar.
- **Chats** — hilos por orden, mensajes, envío y acciones de cierre.
- **Anuncios** — anuncios locales/sincronizados, publicación, precio y acciones.
- **Métricas** — órdenes, volumen, spread y clientes.
- **Pagos** — integraciones método↔cuenta/riel, auto pago, límites, pausas y retenidos.
- **Recon** — sesiones por negocio, capturas XML descomprimidas y galería de screenshots.
- **Suscripción** — plan, prueba, créditos, facturas, activación y cancelación.
- **Equipo** — operadores, cuotas, sesiones, 2FA, códigos de recuperación y auditoría.
- **Mi cuenta** — datos personales, email, buzón de avisos y preferencias.
- **Compliance** — niveles KYC del plan, envíos con adjunto y estado de revisión.
- **Admin** — token admin, KYC pendientes con descarga del documento, cola de avisos y auditoría.
- **Ajustes** — negocio, plan, egress y cierre de sesión.

El login incluye recuperación de contraseña: “¿Olvidaste tu contraseña?” pide un código de 6
dígitos por email y luego la clave nueva; al cambiarla se revocan todas las sesiones.

Los endpoints imitan la forma del panel original (`{message, code, status, data}`) para no
romper el contrato recuperado del HAR.

---

## Binance

Las claves se guardan cifradas con AES-256-GCM. La clave maestra sale de `BINANCE_MASTER_KEY`
(base64, 32 bytes) o de `binance-master.key` junto a la DB, que se genera al primer uso con
modo `0600`. El panel nunca recibe las claves de vuelta.

Alta:

1. `POST /api/v1/binance-accounts/connect` valida las claves contra
   `/sapi/v1/account/apiRestrictions` antes de guardar nada.
2. Persiste `ipRestrict`, `enableSpotAndMarginTrading`, `enableWithdrawals` y el vencimiento
   en `key_permissions`.
3. El panel muestra la IP de egreso (`EGRESS_IP` o autodetección) para restringir la clave.

Poller: cada `BINANCE_POLL_MS` recorre las cuentas activas, firma con HMAC SHA-256 y pide
compras y ventas a `/sapi/v1/c2c/orderMatch/listUserOrderHistory`. El upsert es idempotente
por `(account_id, order_number)`; cada cambio de estado deja un evento en
`binance_order_events`. Si Binance falla, aplica backoff exponencial hasta 15 minutos y
guarda `last_error`.

`history-summary` y `dashboard/home-summary` se calculan sobre la tabla local: no llaman a
Binance en cada request.

La clave necesita lectura y spot/margen/trading, sin retiros. La verificación es informativa:
el alta no se bloquea si `canTrade` viene en falso, pero el paso de onboarding queda pendiente
hasta que se refresquen los permisos.

---

## Pagos P2P automáticos

Flujo: orden Binance `BUY` en `TRADING` → método de pago → integración método↔cuenta/riel →
destino → `payment.initiate` → ejecución del agente → comprobante → orden pagada.

1. El poller hidrata `pay_info` de las compras abiertas con
   `POST /sapi/v1/c2c/orderMatch/getUserOrderDetail` (best-effort, hasta 10 por ciclo).
2. `POST /api/v1/bank-integrations` vincula un `payMethod` de Binance con una cuenta y un riel.
   La clave de emparejamiento es el nombre normalizado (sin acentos ni mayúsculas).
3. El pago manual (`POST /api/v1/binance-orders/:orderNumber/pay`) acepta overrides de destino;
   si faltan campos obligatorios del riel, responde `422 MISSING_FIELDS`.
4. El auto pago corre cada `P2P_AUTOMATION_MS`, toma integraciones activas con `auto_pay=1` y
   paga hasta 10 órdenes por ciclo. Nunca reintenta una orden que ya tiene `execution_id`.
5. `payment_status`: `paying` al iniciar, `paid` cuando la ejecución termina bien,
   `failed`/`error` con el motivo, `needs_details` si el `pay_info` no alcanza.

Guardas antes de iniciar: moneda igual a la del riel, monto válido, límite global
(`SYSTEM_PAYMENT_LIMIT`), límite por orden, diario y semanal (`bank_limits`), pausas activas
(`bank_pauses`, por integración o globales) y cuenta/riel existentes.

`syncExecutions` cruza cada ejecución con la orden local y copia `provider_payment_id` como
comprobante. `queue-holds` lista ejecuciones retenidas por caída de dispositivo.

---

## Chats y cierre de orden

El contrato sale del panel real del vendor, documentado en `docs/CAPTURA-PANEL-VENDOR.md`.

```
POST /binance/chat/send-text    {order_number, content, account_id, message_type:"TEXT"}
POST /binance/chat/send-image   {order_number, content, account_id, image_data}
GET  /chats/viewers/:accountId
```

En el clon esos endpoints se normalizan a `/api/v1/chats/*`. Cada mensaje entra a
`chat_messages` y, si es propio, a `chat_outbox` con una clave de idempotencia. La cola se
procesa cada `CHAT_OUTBOX_MS`:

- `200` del puente: mensaje `sent` con `external_id`.
- `202`: mensaje `unconfirmed` (el exchange lo aceptó en cola).
- `4xx/5xx`: reintento con backoff exponencial; tras `CHAT_MAX_ATTEMPTS` queda `failed`.
- `CHAT_TRANSPORT=agent`: no se envía nada; el agente lo recoge con
  `GET /api/v1/agent/chat/pending` y reporta con `POST /api/v1/agent/chat/:outboxId/result`.

Mensajes entrantes: `POST /api/v1/chats/inbound` con `x-bridge-token` (o sesión). Son
idempotentes por `external_id` y suman `unread` al hilo.

Cierre de orden: la ejecución termina `completed` (o `paid`) y `syncExecutions` copia
`provider_payment_id` como comprobante; `AUTO_RECEIPT=1` lo encola en el chat y con
`AUTO_MARK_PAID=1` se llama `mark-as-paid`. Las acciones manuales pasan por `order-actions.ts`:

- `mark-as-paid` exige `trade_type=BUY`, estado `TRADING`/`PENDING`, pago no aplicado y
  `canTrade=true` (`KEY_TRADE_PERMISSION_REQUIRED`).
- `release-asset` exige `SELL`, estado abierto y que no se haya liberado antes.
- `cancel` exige estado abierto y orden no liberada; acepta
  `{orderCancelReasonCode, orderCancelAdditionalInfo}`.
- Con puente: `200` aplica, `202` deja la acción en cola. Sin puente: cola para el agente
  (`GET /api/v1/agent/order-actions/pending` → `POST .../:id/result`).

El panel usa polling; el canal realtime del vendor (Socket.IO con JWT) está documentado pero
no se replica porque el clon no depende de su micro.

---

## Anuncios, precios y mensajes automáticos

El contrato de anuncios del vendor es `POST /binance-accounts/:id/ads/list` con `{page, rows}`.
El clon lo expone igual y guarda una copia local en `ads`; el panel sigue funcionando sin puente.
Orden de transporte: puente (`CHAT_BRIDGE_URL`) → Agent SAPI directo (`BINANCE_AGENT_SAPI=1`) →
copia local + agente.

- `POST /api/v1/binance-accounts/:id/ads/list` intenta el puente, luego Agent SAPI y cae a la
  copia local con `source:"local"` y `syncError` cuando ninguno responde.
- Con Agent SAPI, la lista usa `POST /sapi/v1/c2c/agent/ads/listWithPagination`; publicar usa
  `post`, el precio usa `getDetailByNo` + `update` (objeto completo, como exige Binance) y
  pausa/reanudar usan `updateStatus` (`3`/`1`).
- Los métodos de pago se resuelven por nombre: `getPayMethodByUserId` para anuncios SELL
  (`payId`) y `listAllTradeMethods` para BUY (`identifier`). Si un nombre no existe en Binance,
  la acción falla en firme con el detalle de los disponibles.
- `POST /api/v1/ads` crea el anuncio local y encola `publish`; `PATCH /api/v1/ads/:adId` encola
  `update_price` (o `publish` si todavía no tiene `advNo`).
- `pause`/`resume` actualizan el estado local y encolan la acción. Con puente o Agent SAPI, la
  cola se procesa cada `ADS_AUTOMATION_MS`; sin ninguno, el agente la recoge con
  `GET /api/v1/agent/ad-actions/pending` y reporta con `POST .../:id/result`.
- `202` del puente deja la acción en cola; `4xx/5xx` reintenta con backoff hasta
  `AD_ACTION_MAX_ATTEMPTS`. Un rechazo de validación de Agent SAPI (4xx) queda `failed` directo.

Precios: `price_refs` guarda la referencia por `asset/fiat`. `POST /api/v1/price-refs/refresh`
la recalcula con el precio medio ponderado de las órdenes completadas de los últimos días.
Los anuncios con `auto_price=1` se reprecian con `ref * (1 + margin_pct/100)`, respetando
`price_floor`, `price_ceiling` y `ADS_PRICE_COOLDOWN_MS`.

Mensajes: `auto-messages.ts` trae los ocho eventos del vendor (`ORDER_NEW_SELL`, `ORDER_NEW_BUY`,
`ORDER_PAID_SELL`, `ORDER_PAID_BUY`, `ORDER_COMPLETED`, `ORDER_CANCELLED`, `KYC_VERIFIED_SELL`,
`KYC_VERIFIED_BUY`) con su cuerpo por defecto. Cada evento se guarda por cuenta y se renderiza con
`{orderNumber}`, `{counterparty}`, `{cryptoAmount}`, `{asset}`, `{fiatAmount}`, `{fiat}` y `{price}`.
El envío usa la cola de chat con clave de idempotencia, así que no se repite por evento y orden.

Métricas: `GET /api/v1/dashboard/analytics` y `GET /api/v1/clients` se calculan con
`binance_orders`; no dependen del panel del vendor. El spread usa las referencias de precio
cuando existen y queda en cero cuando no hay referencia.

---

## WebSocket

Handshake `GET /device-agent` con headers:

```
x-agent-token       access token de agente (obligatorio)
x-agent-id          id del agente
x-agent-install-id  instalación estable
x-agent-version     versión
x-agent-build-sha   build
x-agent-built-at    fecha de build
x-agent-os          sistema
```

Entrante (todo validado con zod `.strict()`; un campo desconocido rechaza el mensaje entero):

```
step.result  queue.confirm  credentials.loaded  devices.announce
payment.initiate  payment.2fa.request  payment.2fa.thresholds.set
profile.get  bank-account.banks  bank-account.create  bank-account.move
recon.capture  recon.screenshot
```

Saliente:

```
step.execute  execution.finished  queue.status  queue.confirm_required
accounts.available  credentials.needed  profile  payment.2fa.code
payment.2fa.thresholds  bank-account.banks  bank-account.created
bank-account.moved  message.rejected
```

`message.rejected` lleva `{event, errors, code}` y no cierra la conexión.

---

## Cuentas web y credenciales

- `POST /admin/accounts` con `channel:"BROWSER"` crea una cuenta sin teléfono (el `.exe` original no
  las crea: las provisiona el panel y el agente sólo carga sus secretos).
- Al conectar un agente, el micro manda `accounts.available` + `credentials.needed` con los slots
  (`ref/kind/label/accountRef`) de cada cuenta web. También lo repite en cada `devices.announce`.
- El agente que carga los secretos avisa `credentials.loaded {accountRefs}`; ese agente queda
  vinculado a la cuenta y recibe sus `step.execute` con `accountRef` + `channel:"BROWSER"`.
- Si el agente dueño está caído, el step se retiene como cualquier otro (cola con confirmación).
- Rieles de prueba: `DEMO_WEBBANK`/`WEBBANK` contra `/demo/bank`, y `DEMO_FAKEBANK`/`FAKEBANK` contra
  el APK.

---

## Updates firmados

1. El artefacto se deja en `UPDATE_DIR/artifacts/`.
2. `POST /admin/updates/sign {version,builtAt,releasedAt,minBuiltAt?,artifact,notes?,force?}`
   calcula SHA-256/tamaño, escribe `latest.json` y firma los bytes exactos en `latest.json.sig`
   (ECDSA P-256/SHA-256, DER base64).
3. `GET /updates/latest.json`, `.sig` y `/updates/artifacts/<archivo>` los sirve el mismo micro.
4. El agente verifica con su clave pública horneada, compara hash/tamaño, aplica anti-downgrade
   (`released_at`, `min_built_at`) y recién entonces descarga e intercambia.

---

## Login web del `.exe` original

El binario abre `{PANEL_URL}/autorizar-app?challenge&state&puerto&equipo` y espera la vuelta en
`http://127.0.0.1:<puerto>/callback?code&state`. El clon sirve esa página y los endpoints que usa:

1. La página pide email/contraseña (y TOTP si la cuenta lo tiene) y guarda la sesión en
   `sessionStorage`.
2. `POST /api/v1/users/me/2fa/send-email-code` genera un código de 6 dígitos. En el clon se escribe
   en `EMAIL_CODE_FILE` y en la consola; no hay proveedor de email.
3. `POST /api/v1/auth/desktop/authorize {challenge,twoFactorCode}` devuelve `{code}` atado al
   `challenge` PKCE. Errores: `INVALID_CHALLENGE`, `INVALID_2FA`, `RATE_LIMIT`.
4. La página navega al callback loopback; el `.exe` canjea el código en
   `POST /api/v1/auth/desktop/token` con su `verifier` y abre la WS.

`GET /register` crea negocio + usuario desde la web y sigue a `/autorizar-app` con los mismos
parámetros. No pide Turnstile. El código de email es de un solo uso, vence y tiene 5 intentos.

### Probar el `.exe` original contra el clon

El binario no se toca. Se le pasan las URLs por entorno y se tapa el updater con un proxy muerto:

```powershell
# micro en 8799 con EMAIL_CODE_COOLDOWN_SEC=1
.\goat7\tools\original-vs-clone.ps1 -Port 8799 `
  -CodeFile .\goat7\server\data\email-codes.log
```

El script:

- respalda y borra el refresh token de Windows Credential Manager, y lo restaura al final;
- arranca el `.exe` con `SILVER_WS_URL`, `SILVER_API_URL`, `SILVER_PANEL_URL` en loopback;
- pone `HTTPS_PROXY`/`HTTP_PROXY` en un puerto cerrado para que el updater no llegue a
  `descargas.silver5ai.com`;
- pulsa «entrar con el navegador», lee el link del `QLineEdit` y completa el flujo con Playwright
  (`goat7\tools\original-login.py`);
- verifica que la app quede «conectado» y cierra.

Requiere Chrome, Playwright y `keyring` en el Python del PATH. El servidor debe correr con
`EMAIL_CODE_COOLDOWN_SEC=1` para que la prueba no espere 30 s.

---

## Pagos, créditos y 2FA

- `payment.initiate` valida negocio, plan, saldo, riel, destino y 2FA por umbral.
- El fee se cobra al iniciar, sólo si `!dryRun`. Se devuelve sólo si la ejecución termina `failed`.
- `dryRun` corta el confirm antes de tocar el teléfono y cierra como `dry_run`.
- Sin umbral para la moneda ⇒ se exige código (fail closed).
- Método `totp`: el código se valida contra la semilla del usuario.
- Método `email`: `payment.2fa.request` emite un código de 6 dígitos, un solo uso, 10 minutos y 5
  intentos; se escribe en `EMAIL_CODE_FILE`. `payment.initiate` lo consume al aceptar el pago.
- Sin método configurado ⇒ `TWO_FACTOR_UNAVAILABLE`.
- Con `MIN_AGENT_VERSION`, un `payment.initiate` de un agente más viejo se rechaza con
  `UPDATE_REQUIRED` antes de tocar la cola.
- Con `ORDER_SIGNING_KEY`, cada `step.execute` de confirm lleva `orderSignature`
  (`canonical/signature/signedAt`); el agente lo verifica antes del gate.
- Un `confirm` con `terminalStatus:"failed"` cierra la orden; `already_sent` no se reintenta ni se
  devuelve.

## Suscripción, planes y créditos

- Al registrar un negocio se crea la suscripción con `TRIAL_DAYS` (7) sobre `TRIAL_PLAN_CODE`
  (`basico`) y se acredita `TRIAL_CREDITS_MINOR` una sola vez (`trial.bonus`, idempotente).
- `plans` guarda precio, créditos iniciales/mensuales, costo por orden y límites. Los planes
  default son `basico` (USD 99, 1 cuenta, 3 anuncios, 1 operador, 1 KYC, 25000 créditos) y
  `pro` (USD 249, 3 cuentas, 10 anuncios, 5 operadores, 3 KYC, 100000 + 25000 mensuales).
- `subscriptions` es la fuente de verdad; `businesses.plan_name/plan_status/plan_end` es espejo
  para el panel y los checks viejos. `startSubscriptions()` barre vencimientos cada
  `BILLING_SWEEP_MS` y marca `expired`.
- Checkout: `POST /api/v1/subscription/checkout` crea una factura `pending` en `plan_payments` y
  arranca el proveedor. `manual` queda pendiente hasta que admin confirma (o
  `BILLING_AUTO_APPROVE=1` en demo); `stripe` devuelve URL de Checkout; `binance` devuelve el
  prepay de Binance Pay. Sin credenciales responde `PROVIDER_NOT_CONFIGURED` (503).
- Webhooks `stripe` y `binance-pay` verifican firma, son idempotentes por factura pagada y
  activan el plan. `confirmInvoice` acredita los créditos iniciales/mensuales del plan.
- Créditos en unidades menores (2 decimales). Cada orden pagada cobra
  `credits_per_order_minor` una sola vez vía `chargeOnce`, con la orden como referencia del
  libro. `credit_ledger` debe cuadrar con `credit_balance` (`/admin/ledger`).
- Entitlements por plan: `binanceAccounts` se valida al conectar cuenta y `positioningBots` al
  crear anuncio. Plan inactivo ⇒ `PLAN_INACTIVE`; límite alcanzado ⇒ `PLAN_LIMIT_REACHED`.
- Cancelar programa el fin de periodo (`cancelAtPeriodEnd`); `resume` lo revierte; cancelar
  inmediato deja `cancelled` y no se reanuda.
- El panel tiene la vista **Suscripción**: plan actual, uso vs límites, planes, facturas,
  movimientos de créditos, checkout, cancelación y reanudación.

## Equipo, sesiones y 2FA

- Roles: `owner` (dueño), `admin` (administrador) y `operator`. Sólo dueño y admin gestionan
  operadores; sólo el dueño crea o modifica administradores y restablece sus claves.
- La cuota `operators` del plan cuenta usuarios activos con rol distinto de `owner`. Se valida al
  crear y al reactivar; desactivar un operador cierra todas sus sesiones (`active=0`,
  `disabled_at`).
- El alta de operador exige email único y contraseña de 8 caracteres, y marca
  `must_change_password=1`. La clave temporal de `POST .../reset-password` se muestra una sola vez
  y también obliga cambio.
- `POST /api/v1/users/me/password` valida la clave actual, actualiza el hash, limpia
  `must_change_password` y cierra las demás sesiones.
- `sessions` guarda hash del token, IP, user-agent, etiqueta, creación, último uso y vencimiento.
  `GET /api/v1/team/sessions` marca la actual; no se puede cerrar la sesión actual desde el
  endpoint (usar logout). `revoke-others` cierra el resto.
- 2FA por TOTP: `setup` genera un secreto pendiente de 10 minutos y el `otpauth`; `confirm` valida
  el código, guarda `totp_secret` y entrega 10 códigos de recuperación (se muestran una sola vez y
  se guardan hasheados). `disable` exige contraseña y código TOTP o de recuperación.
- El login con 2FA activo devuelve `pending2FAToken`; `POST /api/v1/auth/verify-2fa` acepta TOTP o
  un código de recuperación (un solo uso). `DEV_2FA_CODE` sigue sirviendo de bypass en desarrollo.
- `users.active=0` bloquea login, refresh, sesiones y tokens de agente (`USER_DISABLED`).
- Auditoría: `GET /api/v1/team/audit` (dueño/admin, filtros `limit`, `action`, `actor`) y
  `GET /admin/audit` con token admin y `businessId` opcional. Registra altas, cambios de rol,
  desactivaciones, resets, 2FA, sesiones y logins.
- El panel tiene la vista **Equipo**: operadores, sesiones, 2FA, códigos de recuperación, cambio de
  contraseña y auditoría.

## Perfil, avisos y KYC

- `GET/PATCH /api/v1/profile` expone y edita nombre, apellido, teléfono, país, zona horaria y
  `businessName` (sólo dueño). El país usa ISO de 2 letras y la zona horaria se valida como
  identificador IANA. `POST /api/v1/profile/email` exige la contraseña actual y rechaza emails
  tomados; el login pasa a usar el email nuevo de inmediato.
- `notifications` guarda avisos por usuario (`orders`, `security`, `billing`, `kyc`, `system`) con
  `read_at`. `GET /api/v1/notifications` pagina (`page`, `limit`, `unread=1`) y devuelve
  `{items, total, unreadCount, page, limit}`. `read-all` y `.../:id/read` marcan leídos.
- `notification_preferences` guarda canales `inapp`/`email` por tipo. Los eventos de orden pagada,
  pago de plan, alta/cambio de operador, 2FA, contraseña y KYC generan avisos respetando `inapp`;
  el canal `email` queda como preferencia lista para el proveedor de correo.
- KYC: los niveles se limitan con `max_kyc_levels` del plan (básico 1, pro 3). Un envío requiere
  nombre legal, documento, país y, según el nivel, dirección (2) u origen de fondos (3). Sólo
  dueño/admin envían; no se puede duplicar un nivel pendiente o aprobado; un nivel rechazado se
  puede reenviar. `GET /api/v1/kyc` devuelve niveles, estado y últimos envíos con documento
  enmascarado.
- Adjuntos: `documentFile {name, type, dataBase64}` acepta JPG, PNG, WEBP o PDF hasta
  `KYC_MAX_BYTES`. El archivo se escribe en `KYC_DIR/<businessId>/doc_*.ext` (modo `0600`), se
  guarda nombre, MIME, tamaño y SHA-256; la DB nunca guarda el binario. El negocio ve sólo
  metadatos; la ruta no se expone.
- Revisión: `GET /admin/kyc?status=&businessId=&limit=` y
  `POST /admin/kyc/:id/review {status: approved|rejected, notes}` (token admin). La revisión es
  idempotente por estado: un envío ya revisado responde `KYC_ALREADY_REVIEWED`.
  `GET /admin/kyc/:id/document` descarga el adjunto con `content-disposition` y `no-store`.
- Entrega fuera del panel: `delivery.ts` encola un `notification_outbox` por aviso cuando el canal
  está configurado y la preferencia `email` del tipo sigue activa. `EMAIL_PROVIDER=resend` usa la
  API de Resend; `webhook` hace POST genérico `{channel, from, to, subject, text}` con Bearer
  opcional. Si no hay email configurado y el perfil tiene teléfono, `WHATSAPP_API_URL` recibe
  `{channel, to, text}` como respaldo. Fallos 4xx (salvo 408/429) son permanentes; el resto
  reintenta con backoff hasta `NOTIFY_MAX_ATTEMPTS`. `GET /admin/notifications/outbox` lista y
  resume la cola; `POST /admin/notifications/dispatch` la fuerza.
- El panel tiene **Mi cuenta** (perfil, email, avisos y preferencias) y **Compliance** (niveles,
  envío con adjunto e historial), más el botón **Avisos** con contador de no leídos en la barra
  superior.

## Seguridad de cuenta

- `POST /api/v1/auth/password/forgot {email}` responde siempre `200` para no revelar si el email
  existe. Si existe, emite un código de 6 dígitos (TTL `EMAIL_CODE_TTL_MIN`) respetando el
  cooldown y lo entrega por el proveedor de email si está configurado; `EMAIL_CODE_FILE` queda
  como respaldo de desarrollo.
- `POST /api/v1/auth/password/reset {email, code, password}` exige clave nueva de 8+ caracteres
  distinta de la actual, verifica el código con intentos limitados y, al pasar, cambia el hash,
  revoca todas las sesiones del usuario (`revokeAllSessions`) y genera aviso `security`.
- Los códigos de 2FA/verificación salen por `sendEmailNow` cuando hay proveedor; sin proveedor se
  escribe en `EMAIL_CODE_FILE`. `DEV_EMAIL_CODE`/`DEV_2FA_CODE` siguen sirviendo en local.
- Rate limiting en memoria por email e IP (`rate-limit.ts`): login 8/15 min por email y 40/15 min
  por IP, verify-2fa 8/10 min por token y 40/10 min por IP, forgot 3/15 min por email y 15/h por
  IP, reset 8/15 min por email y 30/15 min por IP, alta 10/h por IP, códigos 20/h por IP. Al
  bloquear responde `429 {error:{code:"RATE_LIMIT"}}` con `Retry-After`.
- Las ventanas se reinician con un login correcto; un bloqueo no se salta con la clave buena
  hasta que vence. El estado es por proceso: con varias instancias hace falta un backend
  compartido.

## Cola retenida tras una caída

1. Cuando se cae la última conexión del negocio, las ejecuciones `queued` (y las `running` cuyo step
   actual no salió) pasan a `held` con `held_until`.
2. Al reconectar, si la caída superó `OFFLINE_THRESHOLD_MS`, el micro manda
   `queue.confirm_required {items, offlineThresholdMs}` con la lista completa.
3. El operador responde `queue.confirm {execute, discard}`: lo que no va en `execute` se descarta
   (`failed` / `operator_discarded`).
4. Sin respuesta, el barrido las cierra como `queue_expired`. Nunca se ejecutan solas.
5. Caídas cortas liberan la cola y siguen sin preguntar.
6. Las retenidas por falta de ruta (`no_route`: ningún teléfono o cuenta web sin agente dueño) no
   entran en la confirmación de caída: se liberan solas cuando la ruta aparece.

## Teléfono ocupado

- `step.result {ok:false, error:{type:"DeviceBusy"}}` no quema el pago: el step vuelve a `pending`
  y la ejecución queda `queued` con `retry_at`.
- El barrido de reintentos la despacha cuando vence `BUSY_RETRY_MS`; pasado `BUSY_RETRY_MAX` se
  cierra como `failed` / `DeviceBusy`.
- Un `step.result` con `ok:true` resetea el contador.

---

## Recon

`recon.capture` escribe `RECON_DIR/<businessId>/<sessionId>/capture-<n>.json`.
`recon.screenshot` escribe `shot-<paymentIndex>-<seq>.jpg`. Los nombres se sanitizan; el negocio y la
sesión salen del token, no del payload.

---

## Soporte

El exe abre el navegador en `/silver/soporte/nuevo?source=exe&version=…&device=…&order=…` cuando
falla un pago. La página del clon es autocontenida: precarga orden/equipo/versión y manda el reporte a
`POST /api/v1/support/reports` (público, sin sesión, con límite de 20 por IP cada 10 minutos).

- Si la orden existe (por `external_id` o `reference`), el ticket queda ligado a su negocio.
- El mensaje es obligatorio (10–4000 caracteres); el email de contacto es opcional.
- `GET /admin/support` lista los últimos 200; `POST /admin/support {id, status}` los cierra o reabre.

---

## Tap del micro original (captura de steps)

El exe acepta `SILVER_WS_URL=ws://…` en dev. `scripts/ws-tap.ts` habla WS plano con el exe y WSS
real con el vendor, sin CA ni MITM, y escribe cada frame a JSONL:

```powershell
# desde goat7\server
$env:TAP_PORT="8787"
$env:TAP_UPSTREAM="wss://browser.silver5ai.com/device-agent"
$env:TAP_HTTP_UPSTREAM="https://browser.silver5ai.com"
$env:TAP_OUT="C:\capturas\banco-x.jsonl"
node --experimental-strip-types scripts\ws-tap.ts
```

El exe se lanza aparte con `SILVER_WS_URL=ws://127.0.0.1:8787/device-agent` y
`SILVER_PANEL_URL=https://app.silver5ai.com`. El tap también proxya `/token/refresh` y
`/token/logout`. Los `step.execute` quedan con `special`, `args`, `primitives` y `expected` tal cual;
los tokens del handshake se redactan en el log.

Para que el micro mande steps hace falta una orden en vuelo con cuenta y teléfono vinculados. Con
`dryRun` el grafo llega completo y el confirm del exe corta antes de tocar el banco.

Probado contra el micro clon: `SMOKE_BASE=http://127.0.0.1:8788` y el smoke pasa, con
`step.execute`/`step.result` capturados.

---

## Rieles reales de BDV (recetas capturadas)

La captura del micro vendor (`C:\capturas\pago-movil-bancamiga.jsonl`, 269 frames, 5 pagos)
trajo las recetas completas de `com.bancodevenezuela.bdvdigital`. Están en `rails.ts` tal
cual las mandó el vendor: textos, índices, selectores y `expected`.

- `BANCO_DE_VENEZUELA_VE` (alias `BDV`) declara `PAGO_MOVIL_VE`,
  `TRANSFER_INTRABANK_VE` y `TRANSFER_INTERBANK_VE`.
- `PROVIDER_RAIL_FIELDS` reemplaza los campos del riel para BDV: la intrabancaria sólo pide
  `destinationAccount` con patrón `0102\d{16}`; es el mismo `railFieldsByProvider` del vendor.
- El monto viaja en céntimos (`10.00` → `"1000"`) y la descripción fija es `"pago"`.
- Pago móvil: índice 0 cédula, 1 teléfono, 2 monto, 3 descripción, botón `Pagar`.
- Intrabancaria: índice 0 cuenta, 1 monto, 2 descripción, botón `Transferir`.
- Interbancaria: banco por prefijo `"0134 - "`, tipo de documento `V`, índice 0 cuenta,
  1 titular, 2 cédula, 3 monto, 4 descripción.
- Confirmación: `Confirmar` + `static_credential` (`bdv_pass`) + `Aceptar`; éxito por
  `Comprobante de operación`, id por prefijo `Operación:`.
- Las cuentas Android reciben `credentials.needed` con `bdv_pass` y `bdv_user`, con
  `deviceFingerprint` cuando la cuenta ya tiene teléfono fijo.

El grafo es dinámico: `probe_login` decide si mandar el login (que reintenta una vez si falla),
`debitEmpty` decide si mandar `pick_debit_account`, y el comprobante sólo se manda si el
confirm terminó `completed` y el pago no es dry-run. Si el confirm falla, no hay comprobante.

---

## Pruebas

Micro de prueba en `8799`:

```powershell
$env:SEED_DEMO="1"; $env:PORT="8799"; $env:DB_PATH=".\data\smoke.db"
$env:DEV_2FA_CODE="000000"; $env:LOG_LEVEL="warn"
node --experimental-strip-types src/index.ts
```

Cliente WS de humo (desde `goat7\server`):

```powershell
node --experimental-strip-types scripts\smoke-ws.ts
```

Reintento por teléfono ocupado (`DeviceBusy`), con `BUSY_RETRY_MS=700 QUEUE_SWEEP_MS=200`:

```powershell
$env:BUSY_RETRY_MS="700"
node --experimental-strip-types scripts\busy-retry.ts
```

2FA de pago por email (cambia el negocio a `email`, pide código y prueba el reuso):

```powershell
$env:EMAIL_CODE_FILE=".\data\email-codes.log"
node --experimental-strip-types scripts\email-2fa.ts
```

Soporte: página, ticket, vínculo con la orden y cierre desde admin:

```powershell
node --experimental-strip-types scripts\support.ts
```

Panel y API con sesión (login, cuentas, setup, dashboard, recon y pagos):

```powershell
# con el micro de prueba arriba en 8799
node --experimental-strip-types scripts\panel-smoke.ts
```

Binance de punta a punta contra mock firmado (alta, poll, órdenes, integración, pago manual,
auto pago, límites, pausas y desactivación):

```powershell
node --experimental-strip-types scripts\binance-e2e.ts
```

Chats, comprobantes y cierre de orden contra puente y agente simulados (texto, imagen,
inbound idempotente, no leídos, `mark-as-paid`, `release-asset`, `cancel` en cola y modo
`agent`):

```powershell
node --experimental-strip-types scripts\chat-e2e.ts
```

Anuncios, sincronización con puente, Agent SAPI directo (listar, publicar con `payId`, pausar,
reactivar, actualizar precio con objeto completo), precios automáticos, plantillas, analítica y
cola del agente:

```powershell
node --experimental-strip-types scripts\ads-e2e.ts
```

Cierre completo de una orden P2P: pago bancario simulado con agente falso, ejecución `completed`,
`syncExecutions` → `paid`, comprobante y mensaje `ORDER_PAID_BUY` al chat, `mark-as-paid`
automático al puente y orden marcada en Binance:

```powershell
node --experimental-strip-types scripts\close-e2e.ts
```

Suscripción y créditos: prueba de 7 días, catálogo de planes, checkout manual, confirmación
admin, créditos de bienvenida y mensuales, límites de anuncios por plan, cancelación,
reanudación, vencimiento por sweep, webhook sin configurar y libro de créditos cuadrado:

```powershell
node --experimental-strip-types scripts\billing-e2e.ts
```

Equipo y seguridad: alta de operador con cuota del plan, login y cambio obligatorio de clave,
sesiones listadas/revocadas, ascenso a admin, desactivación con corte de acceso, 2FA con TOTP y
códigos de recuperación, auditoría y bloqueo de rutas por rol:

```powershell
node --experimental-strip-types scripts\team-e2e.ts
```

Perfil, avisos y KYC: edición de datos, cambio de email, contador y preferencias de notificaciones,
envío de niveles KYC, límites del plan, revisión admin y auditoría:

```powershell
node --experimental-strip-types scripts\account-e2e.ts
```

Entrega de avisos: servidor de correo simulado, envío por webhook, preferencia desactivada,
rechazo permanente, reintento transitorio y consola admin de la cola:

```powershell
node --experimental-strip-types scripts\notify-e2e.ts
```

Recuperación de contraseña y límites: código por email, forgot sin filtrar emails, reset con
revocación de sesiones, login bloqueado tras 8 fallos, 2FA por proveedor y auditoría:

```powershell
node --experimental-strip-types scripts\auth-e2e.ts
```

Adjuntos KYC: MIME y tamaño rechazados, archivo en `KYC_DIR`, metadatos sin ruta, descarga sólo
admin y revisión que conserva el documento:

```powershell
node --experimental-strip-types scripts\kyc-file-e2e.ts
```

Recetas BDV contra la captura real (no necesita red ni micro):

```powershell
node --experimental-strip-types scripts\bdv-recipe-test.ts
```

Grafo BDV de punta a punta con agente falso (login condicional, reintento, comprobante):

```powershell
node --experimental-strip-types scripts\bdv-e2e.ts
```

Compuerta de versión (micro aparte con `MIN_AGENT_VERSION=v9999.0.0` en `8802`):

```powershell
$env:GATE_BASE="http://127.0.0.1:8802"
node --experimental-strip-types scripts\version-gate.ts
```

Flujo desktop completo, sin `.exe` (login, código de email, authorize, canje, registro):

```powershell
$env:BASE="http://127.0.0.1:8799"
$env:EMAIL_CODE_FILE=".\data\email-codes.log"
node --experimental-strip-types scripts\desktop-flow.ts
```

Agente contra el micro, sin teléfono (driver falso):

```powershell
# raíz del workspace, con el micro arriba y SILVER_* apuntando a 8799
python goat7\agent\scripts\integration_test.py
python goat7\agent\scripts\outage_test.py
python goat7\agent\scripts\expiry_test.py
```

Carril web real (Chrome + Playwright + `/demo/bank`):

```powershell
python goat7\agent\scripts\web_test.py
```

Updater firmado (requiere `UPDATE_SIGNING_KEY`, `UPDATE_DIR` y `SILVER_UPDATE_PUBKEY`):

```powershell
python goat7\agent\scripts\updater_test.py
```

Camino Android real (emulador + APK de prueba + uiautomator2):

```powershell
.\goat7\tools\fakebank\build.ps1 -Install
python goat7\agent\scripts\emulator_test.py
```

El riel `DEMO_FAKEBANK` y el proveedor `FAKEBANK` existen sólo para esta prueba: login tipado,
pago, TOTP y comprobante `OP-12345678`. Ver `goat7/tools/fakebank/README.md`.

`outage_test` pide `OFFLINE_THRESHOLD_MS=500 QUEUE_HOLD_TTL_MS=60000 QUEUE_SWEEP_MS=500`.
`expiry_test` pide `OFFLINE_THRESHOLD_MS=300 QUEUE_HOLD_TTL_MS=1200 QUEUE_SWEEP_MS=200`.

Panel y API con el micro en `8799`:

```powershell
$env:BASE="http://127.0.0.1:8799"
node --experimental-strip-types scripts\panel-smoke.ts
```

Binance de punta a punta contra un mock local (cifrado, permisos, poller, órdenes, métricas,
setup, desactivación):

```powershell
node --experimental-strip-types scripts\binance-e2e.ts
```

El e2e levanta su propio micro en `18813` y el mock en `18811`; no toca la DB de trabajo ni la
red de Binance.

---

## Límites conocidos

- Los flujos reales de cada banco hay que escribirlos como steps del servidor; el clon usa un flujo
  genérico de login + confirm.
- El updater clon tiene sus propias claves; el `.exe` original sigue consultando
  `descargas.silver5ai.com` y hay que taparlo al probarlo (el harness lo hace con un proxy muerto).
- El código de email no se escribe en `EMAIL_CODE_FILE` cuando hay proveedor; el archivo queda
  sólo como respaldo de desarrollo sin proveedor.
- El rate limiting es por proceso: con varias instancias del micro hace falta un backend compartido.
- El micro original del vendedor no está disponible; este clon es la referencia ejecutable.
- Binance no publica API de chat P2P: el envío real lo ejecuta el puente o el agente, no el micro.
- `mark-as-paid`, `release-asset` y `cancel` se hablan con el puente o el agente; Agent SAPI no
  expone esas escrituras. Los anuncios sí se publican y editan directo con `BINANCE_AGENT_SAPI=1`.
- El realtime del vendor (Socket.IO) está documentado pero el panel del clon usa polling.
- Las rutas de puente para crear/editar/pausar anuncios no están capturadas del vendor; son
  candidatas y se validan contra el puente antes de usarse en vivo.
- El reprecio automático usa la referencia local; no consulta el libro P2P de Binance.
- Las plantillas se disparan con los eventos de orden locales, no con el websocket del exchange.
