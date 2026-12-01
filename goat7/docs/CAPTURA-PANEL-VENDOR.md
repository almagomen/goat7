# Captura del panel vendor (app.silver5ai.com)

Extraído de los bundles del dashboard y del tráfico real con sesión iniciada.
Fecha: 2026-11-29. Cuenta: business line de prueba, sin órdenes ni anuncios.

## Arquitectura

| Pieza | Valor |
|---|---|
| Front | Next.js app router en `https://app.silver5ai.com` |
| Panel | `/silver` (start_url del manifest PWA) |
| Auth | next-auth en `/api/auth/*` del front; sesión por cookie |
| API | `https://api.silver5ai.com/api/v1` (`NEXT_PUBLIC_SERVER_DOMAIN`) |
| Realtime | Socket.IO 4 en `wss://api.silver5ai.com/socket.io/` |
| Token socket | JWT propio `{id, iat, exp}` (7 días) enviado en el paquete `40{"token":"..."}` |
| Service worker | passthrough, no cachea nada |

El cliente arma las llamadas con `bunkerFetch({method, endpoint, key, body})`:
base `https://api.silver5ai.com/api/v1` + `endpoint`, `Authorization: Bearer <token>`
cuando hay `key`, y cookies de sesión cuando no.

## Rutas del panel

```
/silver                              Inicio
/silver/orders                       Órdenes
/silver/advertisements               Anuncios
/silver/chat                         Chats (?accountId=)
/silver/payments                     Pagos
/silver/p2p                          Mercado P2P Binance
/silver/clients                      Clientes
/silver/dashboard                    Métricas
/silver/mesa-otc                     WhatsApp OTC
/silver/mesa-otc/anuncios            OTC anuncios
/silver/mesa-otc/numeros             OTC números
/silver/strategies                   Estrategias
/silver/bot                          Bot
/silver/bot/create                   Alta de bot
/silver/bank-accounts                Cuentas bancarias
/silver/bank-integrations            Integraciones de pago
/silver/soporte                      Soporte
/silver/menu                         Más
/silver/settings                     Ajustes
/silver/settings/binance             Binance
/silver/settings/metodos-de-pago     Métodos de pago
/silver/settings/mensajes-automaticos Mensajes automáticos
/silver/settings/operadores          Operadores
/silver/settings/seguridad           Seguridad
/silver/settings/perfil              Perfil
/silver/settings/notificaciones      Notificaciones
/silver/settings/suscripcion         Suscripción
/silver/settings/compliance          Compliance
/silver/settings/app-de-escritorio   App de escritorio
/silver/billing/cancel               Cancelar plan
/silver/billing/success              Plan activado
/silver/operators/<id>               Detalle de operador
```

## Órdenes

```
POST /binance-accounts/:accountId/orders/:orderNumber/mark-as-paid
GET  /binance-accounts/:accountId/orders/:orderNumber/can-cancel
GET  /binance-accounts/:accountId/orders/:orderNumber/can-release
POST /binance-accounts/:accountId/orders/:orderNumber/cancel
POST /binance-accounts/:accountId/orders/:orderNumber/release-asset
POST /binance-accounts/orders/:orderNumber/release-asset
POST /binance-accounts/:accountId/ads/list
GET  /binance-accounts/:accountId/key-permissions/refresh
POST /orders/filter
POST /orders/chat-order-history
GET  /orders/exports
GET  /payments
GET  /payments/exports
```

`mark-as-paid` responde `200` con datos, `202` cuando queda pendiente de
confirmación del exchange. Códigos de error: `ORDER_NOT_PAYABLE`,
`PAYMENT_METHOD_UNAVAILABLE`, `KEY_TRADE_PERMISSION_REQUIRED`.

`cancel` lleva `{orderCancelReasonCode, orderCancelAdditionalInfo?}`.
Motivos: `CHANGE_MIND`, `DONT_MEET_SELLER_REQUIREMENT`, `SELLER_ASKING_EXTRA_FEE`,
`SELLER_PAYMENT_METHOD_ISSUE`, `OTHER`, `SELLER_CANNOT_RELEASE`.

Estados: `1` pendiente de pago, `2` en progreso (esperando liberación), `4` completada,
`5` en apelación, `6` cancelada, `7` cancelada por el sistema.
Modo de pago: `AUTO`, `OPERATOR`, `OUTSIDE`.

## Chat

```
POST /binance/chat/send-text
POST /binance/chat/send-file        (multipart: order_number, account_id, client_ref, file)
POST /binance/chat/send-image       (JSON: order_number, content, account_id, image_data)
GET  /chats/viewers/:accountId
```

`send-text`:

```json
{
  "order_number": "22440000111122223333",
  "content": "texto",
  "account_id": 1275,
  "message_type": "TEXT",
  "agent_uuid": "opcional"
}
```

Respuesta `200` con `{data: {message...}}`, `202` si quedó en cola del exchange.
Los mensajes se normalizan a `{id, order_number, sender, content, timestamp, message_type, status, is_self}`.

Socket equivalente con ack:

```js
socket.emit("send-message", {order_number, content, account_id, message_type: "TEXT"}, (ack) => {
  // ack: {success: boolean, data?: message}
});
```

## Socket.IO

Cliente conecta a `wss://api.silver5ai.com` con `auth: {token}` (JWT propio).
Eventos que escucha el panel:

```
chat-message                  mensaje nuevo de una orden
order-created                 orden nueva
order-status-changed          cambio de estado
order-bank-status-changed     cambio de estado del pago bancario
order-human-status-changed    intervención humana
order-human-status-current    estado humano actual
order-marked-as-human
order-viewers-updated         quién está mirando la orden
notification-created
support-ticket-updated
bank-integration-status-changed
suggestion-updated
wallet-balance-changed
telegram-linked
otc-conversation-message
```

Emite: `join-order-view {orderNumber}`, `leave-order-view {orderNumber}`, `send-message`.

## Cuentas, pagos y bots

```
GET  /binance-accounts/user-accounts
GET  /bank-accounts
GET  /bank-integrations
GET  /bank-integrations/ad-automation
GET  /bots/binance-account/:id
GET  /message-templates/accounts/:id
GET  /dashboard/home-summary
GET  /dashboard/analytics
GET  /setup-status
GET  /notifications
POST /notifications/read-all
GET  /support/tickets
POST /support/tickets
GET  /legal/pending
GET  /system-communications/pending
GET  /suggestions
GET  /suggestions/rewards
GET  /kyc-levels/
GET  /me/channels
POST /me/channels/telegram
POST /me/channels/telegram/link
```

## OTC / WhatsApp

```
GET  /otc/accounts
GET  /otc/ads
POST /otc/ads/pause
POST /otc/ads/resume
GET  /otc/desk/pending
GET  /otc/setup
GET  /otc/summary
GET  /otc/whatsapp
POST /whatsapp/connect
POST /whatsapp/vuelta
POST /chat/mass-message
```

## Permisos de clave (respuesta real)

```json
{
  "ipRestricted": false,
  "canTrade": false,
  "canWithdraw": false,
  "canAdvertise": null,
  "expiresAt": null,
  "checkedAt": "2026-11-29T03:46:51.668Z"
}
```

`canAdvertise` es propio del vendor (no existe en Binance): lo derivan de si la
cuenta puede publicar/mover anuncios. `mark-as-paid` exige `canTrade=true`.

## Cuenta (respuesta real)

```json
{
  "id": 1275,
  "exchange": "BINANCE",
  "name": "sotillo",
  "username": "sotillo",
  "currency": "USDT",
  "hasApiKeys": true,
  "bot_allowed": false,
  "hasBankIntegration": false,
  "autoReleaseCryptoEnabled": false,
  "hasFundingPasswordConfigured": false,
  "hasTotpSecretConfigured": false,
  "isActive": true,
  "keyPermissions": { "ipRestricted": false, "canTrade": false }
}
```

## Suscripción (respuesta real)

```json
{
  "id": 1010,
  "fk_idproduct": 1,
  "status": "trial",
  "payment_status": "pending",
  "credits_per_order": "100.00000000",
  "credits_per_otc_message": "15.00000000",
  "max_credits": 0,
  "payment_fees": { "buy_a...": "..." }
}
```

Modelo de cobro: créditos por operación (orden y mensaje OTC), no por asiento.

En el clon: `subscriptions` guarda el plan y los créditos por operación en unidades menores
(`credits_per_order_minor`, `credits_per_otc_message_minor`); `plans` define precio, créditos
iniciales/mensuales y límites de cuentas/anuncios/operadores/KYC. El trial de 7 días se crea al
registrar el negocio y el cobro por orden es idempotente (`chargeOnce` con la orden como
referencia). `payment_status` del vendor equivale a `subscriptions.payment_status`
(`pending`/`paid`); las facturas viven en `plan_payments` con proveedor `manual`, `stripe` o
`binance`. La respuesta del panel expone `{subscription, plan, credits, entitlements, invoices,
plans}` en `GET /api/v1/subscription`.

## Equipo y seguridad (rutas del vendor, sin capturar)

El panel del vendor expone `/silver/settings/operadores`, `/silver/settings/seguridad` y
`/silver/operators/<id>`, pero el crawl no abrió esas páginas: no hay formas de respuesta
capturadas. El clon define su contrato propio:

- `GET/POST /api/v1/team/operators`, `PATCH /api/v1/team/operators/:id` y
  `POST .../:id/reset-password` — roles `admin`/`operator`, cuota `operators` del plan, clave
  temporal y corte de sesiones.
- `GET /api/v1/team/sessions`, `DELETE .../:id`, `POST .../revoke-others` — hash del token como id
  opaco, IP, user-agent, último uso y marca de sesión actual.
- `GET /api/v1/team/security`, `POST .../2fa/setup|confirm|disable`, `POST .../recovery-codes` —
  TOTP de 30 s, 10 códigos de recuperación de un solo uso y `must_change_password`.
- `GET /api/v1/team/audit` y `GET /admin/audit` — eventos con `action`, `actor`, `data` y fecha.
- El login con 2FA devuelve `pending2FAToken`; `verify-2fa` acepta TOTP o recuperación.
- `users.active=0` corta login, refresh, sesiones y tokens de agente.

## Perfil, avisos y compliance (formas capturadas, contrato propio)

El crawl sí capturó dos respuestas reales de estos módulos, ambas vacías en la cuenta usada:

```json
GET /api/v1/notifications?limit=20
{"items":[],"total":0,"unreadCount":0,"page":1,"limit":20}

GET /api/v1/kyc-levels
{"levels":[],"totalLevels":0}
```

El panel del vendor expone `/silver/settings/perfil`, `/silver/settings/notificaciones` y
`/silver/settings/compliance`, pero el crawl no abrió el contenido: no hay cuerpos de edición de
perfil, preferencias ni envío KYC. El clon mantiene la forma paginada de avisos y define:

- `GET/PATCH /api/v1/profile`, `POST /api/v1/profile/email` — datos personales, `businessName`
  (sólo dueño) y cambio de email con contraseña actual.
- `GET /api/v1/notifications`, `unread-count`, `.../:id/read`, `read-all`,
  `GET/PUT /api/v1/notifications/preferences` — avisos por tipo (`orders`, `security`, `billing`,
  `kyc`, `system`) y canales `inapp`/`email`.
- `GET /api/v1/kyc`, `POST /api/v1/kyc/submissions` — niveles limitados por `max_kyc_levels` del
  plan, documento enmascarado en la respuesta y reenvío permitido tras un rechazo.
- `GET /admin/kyc`, `POST /admin/kyc/:id/review` — revisión `approved`/`rejected` con notas, token
  admin y auditoría `kyc.submit` / `kyc.review`.
- Los eventos de orden pagada, pago de plan, seguridad de operadores y KYC crean avisos; el panel
  muestra **Mi cuenta**, **Compliance** y un contador de avisos.
- Entrega fuera del panel: no hay evidencia en el crawl de cómo el vendor manda emails o WhatsApp.
  El clon agrega `notification_outbox` con `EMAIL_PROVIDER=resend|webhook` y `WHATSAPP_API_URL`
  como respaldo, reintentos con backoff y consola `GET /admin/notifications/outbox` +
  `POST /admin/notifications/dispatch`.

## Anuncios y plantillas (respuestas reales)

`POST /binance-accounts/:id/ads/list` con `{page, rows}`:

```json
{
  "message": "Lista de anuncios y órdenes activas obtenidas exitosamente",
  "code": "success",
  "status": 200,
  "data": {
    "ads": { "code": "000000", "success": true, "total": 0, "data": [] },
    "pendingOrders": { "total": 0, "orders": [] },
    "binanceAccount": { "id": 1275, "key_can_trade": false, "key_can_advertise": null }
  }
}
```

`GET /message-templates/accounts/:id`:

```json
{
  "channel": "BINANCE",
  "automaticMessagesOn": null,
  "quickReplyVariables": ["orderNumber", "counterparty", "cryptoAmount", "asset", "fiatAmount", "fiat", "price"],
  "events": [
    {
      "event": "ORDER_NEW_BUY",
      "description": "Orden nueva en la que comprás",
      "moment": "open",
      "maxLength": 2000,
      "defaultBody": "En breve te realizo el pago...",
      "body": null,
      "enabled": true
    }
  ],
  "quickReplies": []
}
```

Los ocho eventos son `ORDER_NEW_SELL`, `ORDER_NEW_BUY`, `ORDER_PAID_SELL`, `ORDER_PAID_BUY`,
`ORDER_COMPLETED`, `ORDER_CANCELLED`, `KYC_VERIFIED_SELL` y `KYC_VERIFIED_BUY`.

`GET /dashboard/analytics?includeDetails=false&includeCharts=true&includePreviousPeriod=true`
devuelve `summary`, `pricing`, `volume`, `efficiency`, `clients`, `metadata` y `charts`; con la
cuenta vacía todos los totales vienen en cero. `GET /bank-integrations/ad-automation` devuelve
`{byAd: [], byMethod: []}`.

## Acciones directas en Binance (candidatas, sin validar)

El vendor resuelve `mark-as-paid`, `release-asset` y `cancel` en su backend. Las llamadas
firmadas que usa el sitio web de Binance P2P son:

```
POST /sapi/v1/c2c/orderMatch/markOrderAsPaid
POST /sapi/v1/c2c/orderMatch/releaseCoin
POST /sapi/v1/c2c/orderMatch/cancelOrder
POST /sapi/v1/c2c/orderMatch/checkIfAllowedCancelOrder
```

Headers: `X-MBX-APIKEY`, `clientType: WEB`, firma HMAC en query.

| Acción | Body | Nota |
|---|---|---|
| Marcar pagada | `{orderNumber, payId?}` | `payId` es el id de la configuración de pago del comprador |
| Liberar | `{orderNumber, authType, googleVerifyCode}` | exige 2FA (`GOOGLE`) o contraseña de fondeo |
| Cancelar | `{orderNumber, orderCancelReasonCode (int), orderCancelAdditionalInfo?}` | el código del vendor es un enum; Binance espera entero |
| Puede cancelar | `{orderNumber}` | responde `data: true/false` |

El detalle acepta `orderNumber` o `adOrderNo` según el endpoint; el clon intenta ambos.
Nada de esto está validado con claves y fondos reales: el clon habla con el puente/agente
hasta que se pruebe en vivo.

Fuentes: documentación pública de C2C (sólo historial), referencia de skills de Binance
(`/sapi/v1/c2c/agent/orderMatch/*`) y el contrato del panel del vendor.
