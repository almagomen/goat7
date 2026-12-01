# Silver5 Panel — contrato recuperado del HAR

> **Nota GOAT7:** captura del panel del vendor, conservada como evidencia. GOAT7 replica los
> contratos útiles; no depende del micro del vendor. Ver `GOAT7.md`.

Fuente: `capture/conectar-cuenta.har` (WebInspector, 292 entradas, 2026-11-28).
Cuenta observada: negocio nuevo, sin órdenes, con una cuenta de Binance recién conectada
(`accountId 1275`). El HAR contiene tokens de sesión y claves cifradas: no va al repo ni se
comparte.

Stack observado:

- `app.silver5ai.com`: Next.js App Router + NextAuth.
- `api.silver5ai.com`: REST bajo `/api/v1` + Socket.IO.
- Formato de éxito: `{message, code:"success", status:200, data:...}`.
- Formato de error: `{message, code, status}`.

---

## 1. Sesión y usuario

`GET /api/auth/session` devuelve:

```json
{
  "user": {
    "id": 2080,
    "firstName": "Luis",
    "lastName": "Perez",
    "email": "<email>",
    "phoneDisplay": "+58 426 *** *** 920",
    "businessLine": {
      "id": 1284,
      "name": "Luis Perez",
      "kyc_automated": false,
      "wallet": {
        "id": 1020,
        "balance": "0.00000000",
        "currency": "CREDITS",
        "is_active": true
      },
      "binanceAccounts": [],
      "kycProviders": []
    },
    "family": { "id": 4, "name": "ADMIN", "description": "..." },
    "country": "VE",
    "subscription": null,
    "email_verified": true,
    "phone_verified": false,
    "twoFactorEnabled": false,
    "totpConfigured": false,
    "availableExchanges": ["BINANCE", "BYBIT"],
    "hasExchangeAccount": false,
    "otcEnabled": true,
    "tourSeenAt": null,
    "supportWhatsapp": false
  },
  "expires": "<iso>",
  "requires_totp_setup": false,
  "needs_binance": true
}
```

NextAuth: `GET /api/auth/csrf`, `POST /api/auth/session` con `csrfToken`. El panel usa
`Authorization: Bearer <token>` contra `api.silver5ai.com` y Socket.IO con `40{"token":"..."}`.

Roles observados: familia `ADMIN`; el frontend también nombra `ROOT`, `ADMIN`, `OPERATOR`.

---

## 2. Binance

### 2.1 Conectar cuenta

`POST /api/v1/binance-accounts/connect`

```json
{
  "exchange": "BINANCE",
  "name": "sotillo",
  "username": "sotillo",
  "currency": "USDT",
  "public_key": "{\"iv\":\"...\",\"data\":\"...\"}",
  "private_key": "{\"iv\":\"...\",\"data\":\"...\"}"
}
```

- `public_key` / `private_key` son strings JSON con `{iv, data}` en base64. El panel cifra
  las claves antes de mandarlas; el servidor las descifra para llamar a Binance.
- Respuesta:

```json
{
  "message": "Cuenta de Binance conectada",
  "code": "success",
  "status": 200,
  "data": { "accountId": 1275, "exchange": "BINANCE", "reactivated": false }
}
```

### 2.2 Cuentas del negocio

`GET /api/v1/binance-accounts/user-accounts`

```json
{
  "message": "Cuentas de usuario obtenidas con éxito",
  "data": [
    {
      "id": 1275,
      "exchange": "BINANCE",
      "name": "sotillo",
      "username": "sotillo",
      "balance": null,
      "currency": "USDT",
      "hasApiKeys": true,
      "merchant_number": null,
      "address": null,
      "bot_allowed": false,
      "fk_idbusinessline": 1284,
      "hasBankIntegration": false,
      "autoReleaseCryptoEnabled": false,
      "hasFundingPasswordConfigured": false,
      "hasTotpSecretConfigured": false,
      "isActive": true,
      "deactivatedAt": null,
      "deactivatedReason": null,
      "connectionDeactivationReason": null,
      "keyPermissions": {
        "ipRestricted": false,
        "canTrade": false,
        "canWithdraw": false,
        "canAdvertise": null,
        "expiresAt": null,
        "checkedAt": "<iso>"
      }
    }
  ],
  "error": false
}
```

### 2.3 Permisos de la clave

`GET /api/v1/binance-accounts/:id` devuelve la cuenta con `keyPermissions`.
`POST /api/v1/binance-accounts/:id/key-permissions/refresh` refresca contra Binance.

El onboarding pide:

1. habilitar lectura (estado inicial);
2. habilitar spot/margin/trading para que el bot mueva anuncios;
3. restringir IP a la IP de egreso del servidor;
4. no habilitar retiros.

### 2.4 IP de egreso

`GET /api/v1/binance-accounts/egress-ip` (referenciado por el frontend; no capturado).
El panel muestra la IP que hay que pegar en Binance. En la captura: `18.231.240.166`.

### 2.5 Anuncios y órdenes pendientes

`POST /api/v1/binance-accounts/:id/ads/list`

```json
{ "page": 1, "rows": 20 }
```

Respuesta:

```json
{
  "message": "Lista de anuncios y órdenes activas obtenidas exitosamente",
  "code": "success",
  "status": 200,
  "data": {
    "ads": { "code": "000000", "message": "success", "data": [], "total": 0, "success": true },
    "pendingOrders": { "total": 0, "orders": [] },
    "binanceAccount": {
      "id": 1275,
      "exchange": "BINANCE",
      "name": "sotillo",
      "username": "sotillo",
      "balance": null,
      "currency": "USDT",
      "secret_name_aws": "binance-account-1275-...",
      "merchant_number": null,
      "bots": [],
      "fk_idbusinessline": 1284,
      "user_no": "s7e...",
      "binance_nickname": "almagomen",
      "merchant_status": null,
      "binance_spot_uid": "167551446",
      "key_ip_restricted": false,
      "key_can_trade": false,
      "key_can_withdraw": false,
      "key_permissions_checked_at": "<iso>",
      "key_can_advertise": null,
      "key_expires_at": null,
      "address": null,
      "bot_allowed": false,
      "deactivated_at": null,
      "deactivated_reason": null,
      "deactivated_by": null
    }
  }
}
```

### 2.6 Historial y timeline

`GET /api/v1/binance-accounts/:id/history-summary`

```json
{
  "status": "done",
  "summary": {
    "days": 30,
    "orders": { "total": 6, "completed": 5 },
    "volumeUsdt": 2597.67,
    "completionRate": 0.8333,
    "completedPerDay": 0.17,
    "estimatedHoursSavedPerMonth": 0.2,
    "avgPayTime": null,
    "avgReleaseTime": null
  }
}
```

`GET /api/v1/binance-accounts/:id/order-timeline?before_id=&page=`
(referenciado; no capturado).

`GET /api/v1/binance-accounts/:id/orders/:orderId` (referenciado; no capturado).

### 2.7 Chat de Binance

Endpoints referenciados por el frontend:

```
POST /api/v1/binance/chat/send-text
POST /api/v1/binance/chat/send-file
POST /api/v1/binance/chat/upload-image
POST /api/v1/binance/chat/mark-read
POST /api/v1/binance/chat/diagnose
GET  /api/v1/chats/bot-messages/:orderId
GET  /api/v1/chats/viewers/:orderId
```

No capturados. La API pública de Binance no cubre todo el chat P2P; probablemente el vendor
usa endpoints internos o el agente. Hay que decidir estrategia (API interna, navegador o
automatización) antes de implementarlo.

### 2.8 Seguridad de la cuenta

Campos y operaciones referenciados:

- `hasFundingPasswordConfigured` / funding password de Binance para auto-release.
- `hasTotpSecretConfigured` / TOTP de la cuenta.
- `autoReleaseCryptoEnabled`.
- Renombrar, borrar y desactivar cuenta.
- `bot_allowed`.

### 2.9 Mercado público P2P

`POST app.silver5ai.com/api/p2p`

```json
{ "asset": "USDT", "fiat": "VES", "tradeType": "BUY", "page": 1, "rows": 5 }
```

Devuelve anuncios públicos: `adId`, `tradeType`, `asset`, `fiat`, `price`, `available`,
`minAmount`, `maxAmount`, `payTimeLimit`, `paymentMethods[]`, `advertiser{}`.

---

## 3. Dashboard

`GET /api/v1/dashboard/home-summary?tz=America%2FCaracas`

```json
{
  "days": [
    { "date": "2026-11-22", "completed": 0, "cancelled": 0 }
  ],
  "completed": 0,
  "cancelled": 0,
  "previousCompleted": 0,
  "volumeUsdt": 0,
  "topFiat": null
}
```

---

## 4. Onboarding

`GET /api/v1/setup-status`

```json
{
  "setup": {
    "pasos": [
      { "clave": "binance", "estado": "pendiente", "alcanzadoEl": null },
      { "clave": "bot_posicionamiento", "estado": "pendiente", "alcanzadoEl": null },
      {
        "clave": "pagos_automaticos",
        "estado": "pendiente",
        "alcanzadoEl": null,
        "subPasos": [
          { "clave": "dispositivo", "estado": "hecho", "alcanzadoEl": "<iso>" },
          { "clave": "cuenta_bancaria", "estado": "hecho", "alcanzadoEl": "<iso>" },
          { "clave": "integracion_bancaria", "estado": "pendiente", "alcanzadoEl": null },
          { "clave": "anuncio_automatizado", "estado": "pendiente", "alcanzadoEl": null }
        ]
      },
      { "clave": "mensajes_automaticos", "estado": "pendiente", "alcanzadoEl": null }
    ],
    "hechos": 0,
    "total": 4,
    "trabadoEn": "binance",
    "trabadoDesde": "<iso>"
  }
}
```

Estados: `pendiente`, `en_curso`, `hecho`.

---

## 5. Suscripción, planes y créditos

Forma de `subscription` observada en la sesión:

```json
{
  "id": 1010,
  "fk_idproduct": 1,
  "start_date": "<iso>",
  "end_date": "<iso>",
  "status": "trial",
  "payment_status": "pending",
  "payment_provider": null,
  "last_payment_date": null,
  "next_payment_date": null,
  "binance_payment_id": null,
  "stripe_customer_id": null,
  "stripe_subscription_id": null,
  "stripe_price_id": null,
  "stripe_checkout_session_id": null,
  "cancel_at_period_end": false,
  "credits_per_order": "100.00000000",
  "credits_per_otc_message": "15.00000000",
  "max_credits": 0,
  "fk_idcredit_tier": null,
  "payment_fees": {
    "buy_auto":  { "fee_type": "PERCENTAGE", "percentage": 0.1, "cap_to_fixed": true, "fixed_amount": 300 },
    "sell_auto": { "fee_type": "PERCENTAGE", "percentage": 0.1, "cap_to_fixed": true, "fixed_amount": 75000 },
    "buy_manual":  { "fee_type": "PERCENTAGE", "percentage": 0, "cap_to_fixed": true, "fixed_amount": 0 },
    "sell_manual": { "fee_type": "PERCENTAGE", "percentage": 0, "cap_to_fixed": true, "fixed_amount": 0 }
  },
  "welcome_bonus_granted": false,
  "payment_bots": null,
  "payment_bot_unit_price": null,
  "product": {
    "id": 1,
    "name": "Plan Básico",
    "name_en": "Basic plan",
    "code": "basico",
    "description": "Para arbitradores individuales",
    "price": 99,
    "category": "Planes",
    "features": [
      "3 bots de posicionamiento",
      "1 cuenta de Binance",
      "1 operador",
      "1 nivel de KYC",
      "Órdenes ilimitadas",
      "Verificaciones ilimitadas"
    ],
    "max_positioning_bots": 3,
    "max_binance_accounts": 1,
    "max_operators": 1,
    "max_kyc_levels": 1,
    "max_ai_agents": 0,
    "max_notifications": 0,
    "max_ai_tokens": "0",
    "max_arbitrage_configs": 3,
    "initial_credits": 25000,
    "monthly_credits": 0,
    "plan_features": {}
  }
}
```

Trial observado: 7 días (`start_date` a `end_date`), `status:"trial"`, `payment_status:"pending"`.
El banner del panel muestra “Prueba gratis: quedan 7 días” y “Activar plan”.

Endpoints referenciados:

```
GET  /api/v1/products
GET  /api/v1/subscriptions/access
POST /api/v1/subscriptions/payment/request
GET  /api/v1/subscriptions/payment/my-requests
GET  /api/v1/subscriptions/payment/requests/:id
POST /api/v1/billing/stripe/checkout-session
GET  /api/v1/recharge/config
POST /api/v1/recharge/request
GET  /api/v1/recharge/requests/:id
```

`checkout-session` no fue llamado en la captura. El frontend tiene textos de Stripe, pago
manual y prepago de 3/6/12 meses.

Créditos: wallet `CREDITS`, `credits_per_order`, `credits_per_otc_message`, `initial_credits`,
`monthly_credits`, `max_credits`, `fk_idcredit_tier`, `welcome_bonus_granted`.

---

## 6. Integraciones bancarias y automatización

Endpoints referenciados:

```
GET  /api/v1/bank-integrations
GET  /api/v1/bank-integrations/ad-automation
GET  /api/v1/bank-integrations/limits/:id
GET  /api/v1/bank-integrations/pauses
GET  /api/v1/bank-integrations/queue-holds
GET  /api/v1/bank-integrations/system-payment-limit
GET  /api/v1/bank-integrations/today-stats
GET  /api/v1/bank-integrations/binance-account/:id
```

`GET /api/v1/bank-integrations/ad-automation` devuelve `{byAd:[], byMethod:[]}`.

El frontend muestra límites diarios/semanales, pausas, retenciones de cola, límite global de
pagos y estadísticas del día.

---

## 7. Bots, anuncios, chats, clientes, métricas

Rutas del panel:

```
/silver/dashboard
/silver/orders
/silver/chat
/silver/advertisements
/silver/mesa-otc
/silver/p2p
/silver/bot
/silver/bot/create
/silver/strategies
/silver/strategies/create
/silver/arbitrage
/silver/agente
/silver/clients
/silver/payments
/silver/usage
/silver/referrals
/silver/notifications
/silver/novedades
/silver/help
/silver/soporte
/silver/settings/perfil
/silver/settings/seguridad
/silver/settings/suscripcion
/silver/settings/operadores
/silver/settings/compliance
/silver/settings/metodos-de-pago
/silver/settings/mensajes-automaticos
/silver/settings/numeros-otc
/silver/settings/notificaciones
/silver/settings/app-de-escritorio
/silver/settings/binance
/silver/bank-accounts
/silver/bank-integrations
/silver/billing/success
/silver/billing/cancel
/silver/operators/:id
```

Módulos del sidebar observados: Inicio, Chats, Órdenes, Anuncios, WhatsApp OTC,
Precios Automáticos, Mensajes Automáticos, Pagos automáticos, Pagos, Clientes, Métricas,
Soporte, Ajustes, Agente IA, Arbitraje, Estrategias, Referidos, Uso, Novedades.

Endpoints de bots:

```
GET  /api/v1/bots/binance-account/:id
POST /api/v1/bots
GET  /api/v1/bots/:id
```

---

## 8. Notificaciones, soporte, sugerencias, comunicaciones

```
GET  /api/v1/notifications?limit=20
POST /api/v1/notifications/read-all
GET  /api/v1/support/tickets
POST /api/v1/support/tickets
POST /api/v1/support/assistant/messages
POST /api/v1/support/assistant/feedback
POST /api/v1/support/attachments
GET  /api/v1/suggestions
POST /api/v1/suggestions
POST /api/v1/suggestions/attachments
GET  /api/v1/suggestions/rewards
GET  /api/v1/system-communications/pending
POST /api/v1/system-communications/register-display
POST /api/v1/system-communications/acknowledge
GET  /api/v1/system-communications/history
GET  /api/v1/system-communications/unread-count
POST /api/v1/users/me/tour-seen
```

Formas observadas:

```json
// notifications
{ "items": [], "total": 0, "unreadCount": 0, "page": 1, "limit": 20 }

// support/tickets
{ "message": "Tickets", "code": "success", "status": 200, "data": [] }

// suggestions/rewards
{ "IMPROVEMENT": 30000, "FEATURE_REQUEST": 50000 }
```

`system-communications/pending` devuelve un modal con `schema:"system_modal.v1"`, header,
body, footer y video.

---

## 9. Legal

```
GET /api/v1/legal/active?kind=BANK_INTEGRATION_TERMS&jurisdiction=AR
GET /api/v1/legal/active?kind=DATA_PROCESSING_CONSENT&jurisdiction=AR
GET /api/v1/legal/pending
POST /api/v1/legal/accept
```

`legal/active` devuelve `{kind, version, jurisdiction, content}` con HTML inmutable.
`legal/pending` devuelve `{blocking:[], optional:[]}`.

---

## 10. Invitaciones y teléfono

```
POST /api/v1/auth/validate-invitation
POST /api/v1/auth/accept-invitation
POST /api/v1/auth/accept-operator-invitation
POST /api/v1/auth/resend-invitation
POST /api/v1/users/me/phone/setup
POST /api/v1/users/me/phone/verify
```

---

## 11. Realtime

Socket.IO en `api.silver5ai.com/socket.io`, autenticado con `40{"token":"..."}`. El panel lo
usa para notificaciones, chats y estado de órdenes. El clon puede usar el WS propio o SSE;
no hace falta copiar Socket.IO.

---

## 12. Gaps de la captura

La cuenta estaba recién creada. No hay payloads de:

- órdenes reales, timeline, detalle ni chat;
- anuncios propios y bot de posicionamiento;
- checkout de Stripe, pago manual, recarga de créditos;
- refresco de permisos de la clave;
- invitaciones de operadores;
- guardado de ajustes, métodos de pago, mensajes automáticos y números OTC;
- WhatsApp OTC, agente IA, arbitraje, estrategias, referidos.

Para contratos exactos de esos flujos hace falta un HAR por flujo. Si no, se diseñan propios
con la misma semántica.

---

## 13. Mapa al clon

El clon no necesita Next.js, NextAuth ni Socket.IO. Se mantiene Node 24 + TypeScript +
`node:sqlite` + `ws`, y se agrega un panel propio.

### 13.1 Tablas nuevas

```
binance_accounts        credenciales cifradas, permisos, egress, estado
binance_orders          órdenes P2P normalizadas
binance_order_events    timeline por orden
binance_chats           conversaciones por orden
binance_messages        mensajes, adjuntos, bot/operador
bank_integrations       cuenta banco <-> método de pago Binance
bank_limits             límites diarios/semanales por método
bank_pauses             pausas y retenciones de cola
pricing_bots            bots de posicionamiento
auto_messages           plantillas y disparadores
clients                 contrapartes y historial
plans                   productos y límites
subscriptions           trial/activa/vencida, Stripe/manual
credit_wallets          saldo y movimientos
recharge_requests       recargas de créditos
step_captures           XML por paso
recon_sessions          sesiones de recon
recon_shots             screenshots
```

### 13.2 Módulos del micro

```
binance/crypto.ts       AES-256-GCM de claves en reposo
binance/client.ts       firmas, permisos, órdenes, anuncios, release
binance/poller.ts       polling idempotente por cuenta
p2p/orders.ts           normalización y timeline
p2p/chat.ts             mensajes y adjuntos
p2p/pricing.ts          bot de posicionamiento
p2p/automation.ts       pagos automáticos, límites, pausas
billing/plans.ts        planes, trial, entitlements
billing/stripe.ts       checkout y webhooks
billing/credits.ts      wallet, cargos, recargas
panel/                  API JSON + SPA
```

### 13.3 Orden de implementación

1. **Panel base + Binance read-only.** Conectar cuenta, cifrar claves, verificar permisos,
   IP de egreso, poller de órdenes, lista/detalle, dashboard, onboarding paso 1.
2. **Pagos automáticos.** Orden -> cuenta/riel -> ejecución del agente -> comprobante ->
   estado de la orden. Límites, pausas, queue holds, stats, auto-release.
3. **Automatización.** Precios, anuncios, mensajes, chats, clientes.
4. **Suscripción y créditos.** Planes, trial, Stripe/manual, recargas, fees, gating.
5. **Seguridad y operadores.** Roles, invitaciones, teléfono, 2FA, auditoría.
6. **Canales extra.** WhatsApp OTC, agente IA, arbitraje, estrategias, referidos.

Las capturas y el recon entran en el paso 1 y 2 como parte del detalle de ejecución.
