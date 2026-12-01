# GOAT7 — Documento maestro

> **Qué es este archivo.** La referencia única para entender GOAT7, continuar el trabajo con
> cualquier LLM y no repetir análisis ya hechos. Cubre tres cosas: lo encontrado en la aplicación
> original, lo implementado en la infraestructura nueva y lo que falta.
>
> **Versión:** 1.0 · **Fecha:** 2026-12-01 · **Estado:** demo local operativo, sin saldo para el
> primer anuncio real.
>
> **Documentos fuente que se conservan como anexos:**
> `SPEC.md` (contrato del binario original), `SPEC-PANEL.md` (captura del panel del vendor),
> `goat7/docs/MANUAL.md` (operación paso a paso), `goat7/docs/DEPLOY.md` (despliegue),
> `goat7/server/README.md` (detalle del micro), `goat7/agent/README.md` (detalle del agente),
> `goat7/docs/CAPTURA-PANEL-VENDOR.md` (rutas y contratos del panel del vendor).
>
> **Repositorio:** `https://github.com/almagomen/goat7.git` (rama `main`). Commit inicial
> `e197409`. El binario del vendor, el decompilado, los HAR, la base de datos, los backups y los
> entornos virtuales quedan fuera del repo por `.gitignore`.

---

## 0. Para un LLM que llega nuevo

Leé en este orden:

1. Este documento completo.
2. `goat7/server/README.md` si vas a tocar el servidor.
3. `goat7/agent/README.md` si vas a tocar el agente.
4. `SPEC.md` solo si necesitás el contrato exacto del vendor.

Reglas que no se negocian:

- El binario `Silver5-Payments.exe` no se modifica ni se sube al repo. Es evidencia, no producto.
- Nunca escribas secretos en código, docs, logs, commits ni en la base versionada. Las claves
  Binance viven cifradas en SQLite; las credenciales bancarias viven en el keyring del agente.
- Toda acción externa (pago, anuncio, mensaje, liberación) debe ser **idempotente**, quedar en
  cola con reintentos y registrar auditoría. Nada de llamadas sueltas desde el panel.
- Si falta teléfono, credencial, saldo o el estado de la orden es ambiguo: **fallar cerrado**.
- Los esquemas WS y HTTP son estrictos (`zod .strict()`). Un campo desconocido rechaza el mensaje;
  no relajes eso para "hacerlo funcionar".
- No inventes endpoints de Binance. Usá los caminos documentados en este archivo o verificá con
  una key real antes de escribir código.
- `SILVER_*` (variables del agente), `com.silver5.fakebank` (APK de prueba) y
  `web.silver5.local` (riel web de prueba) se conservan por compatibilidad. El producto se llama
  GOAT7; esos nombres son legado técnico. El llavero ya usa prefijo `GOAT7-`.
- Antes de cerrar un cambio: `npm run typecheck` en `goat7/server` y
  `python -m compileall -q goat7/agent/goat7_agent`.
- Para pruebas, usá otra base y otro puerto (por ejemplo 8799). No ensucies el demo de 8787.

---

## 1. Resumen ejecutivo

GOAT7 es una infraestructura para operar como comerciante P2P de criptomonedas contra Binance,
con pagos fiat en Venezuela (y rieles preparados para Argentina y Colombia). Tiene tres piezas:

| Pieza | Qué hace | Dónde vive |
|---|---|---|
| **Panel** | UI web de operación, configuración y monitoreo | `goat7/server/src/panel.html`, servido en `/app` y `/panel` |
| **Micro** | Órdenes, colas, pagos, anuncios, chat, suscripciones, KYC | `goat7/server` (Node 24 + TypeScript + SQLite) |
| **Agente** | Maneja teléfonos Android y Chrome para ejecutar pagos y recon | `goat7/agent` (Python 3.11 + PySide6) |

La arquitectura replica el reparto del vendor: el micro es dueño de las órdenes, la cola, el grafo
de pasos, los reintentos y la política de 2FA; el agente es dueño de la última milla (dispositivo,
UI, secretos locales, confirmación irreversible, comprobante, recon y updates).

**Estado real hoy:** el demo funciona, Binance está conectado por Agent SAPI, hay una cuenta BDV
con credenciales en el agente, la integración banco–Binance existe y hay un anuncio de venta de
10 USDT **en borrador**. No se puede publicar todavía porque el saldo Spot es insuficiente. El
teléfono está desconectado. El puente de chat/acciones del vendor no está disponible, así que
marcar pagado/liberar/mensajear queda en cola.

---

## 2. Arquitectura

### 2.1 Piezas

```text
┌──────────────┐      HTTP/JSON      ┌──────────────────────┐
│    Panel     │ ──────────────────► │        Micro         │
│  SPA sin     │ ◄────────────────── │  Node 24 + SQLite    │
│  build       │      polling        │  órdenes, colas      │
└──────────────┘                     └──────────┬───────────┘
                                                │ WebSocket
                                                │ /device-agent
                                     ┌──────────▼───────────┐
                                     │        Agente        │
                                     │ Python + PySide6     │
                                     │ Android / Chrome     │
                                     └──────────┬───────────┘
                                                │ adb / Playwright
                                     ┌──────────▼───────────┐
                                     │  Banco / Binance UI  │
                                     └──────────────────────┘
```

Además, el micro habla con Binance por HTTPS firmado (HMAC SHA-256) y con el puente opcional del
vendor (`CHAT_BRIDGE_URL`) para chat, acciones de orden y anuncios.

### 2.2 Reparto de responsabilidades

| Capa | Dueña de |
|---|---|
| Micro | órdenes, cola por cuenta, grafo de pasos, reintentos, selección de riel, idempotencia, validación de DTOs, política 2FA, anuncios, precios, mensajes, suscripciones |
| Agente | descubrimiento de dispositivos, primitivas de UI, login/confirm, custodia local de secretos, lectura de comprobante, guarda de no-reenvío, recon, updater |
| Binance | publicación del anuncio, órdenes P2P, estados, métodos de pago, chat (sin API pública de escritura) |
| Banco | ejecución real del pago; el agente la maneja, el micro solo declara pasos y valida resultados |

### 2.3 Flujo de un pago (compra P2P)

1. El poller de Binance detecta una orden `BUY` en `TRADING` y guarda/hidrata `pay_info`.
2. El micro busca la integración `payMethod → cuenta/riel` y valida límites, pausas y moneda.
3. Emite `payment.initiate` al agente con monto, riel, destino y `dryRun`.
4. El agente resuelve el teléfono por `deviceFingerprint` y ejecuta `login` + `confirm`.
5. Antes del toque irreversible: `abortIfPresent`, guarda fsynced, recién después el tap.
6. El agente lee el comprobante y manda `step.result`; el micro cierra `execution.finished`.
7. `AUTO_RECEIPT` encola el comprobante en el chat; `AUTO_MARK_PAID` marca pagado.
8. `syncExecutions` cruza la ejecución con la orden y copia `provider_payment_id` como comprobante.

### 2.4 Flujo de una venta P2P

1. Se crea el anuncio local. Puede ser **borrador** (`publishNow=false`) o publicarse ya.
2. Al publicar, el micro llama a Binance por Agent SAPI y guarda `advNo`.
3. Una contraparte toma el anuncio; la orden entra por el poller en ≤ 30 s.
4. El operador ve la orden, recibe el Pago Móvil/transferencia y marca pagado.
5. Se libera el activo (si corresponde) y se cierra la orden.
6. Los mensajes automáticos y el chat acompañan el ciclo; sin puente/agente que los ejecute,
   quedan en cola.

---

## 3. Hallazgos de la aplicación original

Esta sección resume `SPEC.md`. El detalle byte a byte está ahí; acá queda lo que un LLM necesita
para entender por qué GOAT7 está diseñado así.

### 3.1 Binario y build

- `Silver5-Payments.exe`: PyInstaller onefile, Python 3.12.
- SHA-256: `BBD1EF528C3E82BACABCE772EC95B8FF1B1C0813155A56498DB0597FFA7069D9`.
- Es un **ejecutor de pagos de escritorio**, no el panel ni el micro.
- El binario es deliberadamente "tonto" respecto de los bancos: recibe primitivas genéricas y
  especificaciones declarativas de login/confirm; nunca recibe PINs, passwords, seeds TOTP ni
  códigos de sesión.

### 3.2 Identidad y autenticación

- Identidad de instalación persistente (`installId`), token pair (access + refresh).
- Login por clave, 2FA, y autorización web de escritorio con OAuth 8252 + PKCE S256 y callback
  loopback.
- Handshake WS con headers `x-agent-version`, `x-agent-install-id`, `x-agent-build-sha`,
  `x-agent-built-at`, `x-agent-os`, `x-agent-id`, `x-agent-token`.

### 3.3 Protocolo WebSocket

Transporte `websockets`, frames JSON `{"event": "...", "data": {...}}`.

**Entrante (micro → exe):**

```text
step.execute            queue.status           queue.confirm_required
credentials.needed      credentials.loaded      accounts.available
payment.initiate        payment.2fa.request     payment.2fa.thresholds
profile                 bank-account.banks      bank-account.create
bank-account.move       recon.capture           recon.screenshot
message.rejected        execution.finished
```

**Saliente (exe → micro):**

```text
step.result             queue.confirm           credentials.loaded
devices.announce        payment.2fa.code        payment.2fa.thresholds.set
profile.get             bank-account.banks       bank-account.created
bank-account.moved      recon.capture           recon.screenshot
```

### 3.4 Ciclo de pago

Estados y transiciones documentados en `SPEC.md` §4. Lo importante:

- La nube decide el riel, arma el grafo de pasos, reintenta y aplica política de 2FA.
- El exe ejecuta login y confirm, y reporta lecturas, timings, XML, capturas y errores.
- `dryRun` corta antes de mutar.
- La cola retenida tras una caída no se ejecuta sin confirmación del operador y vence sola.
- `DeviceBusy` no quema el pago: se reencola con espera.

### 3.5 Contrato de steps y primitivas

- Steps declarativos con selectores `resource-id`, `text`, `content-desc`, `xpath`; web agrega
  `label_contains` y scope de iframe.
- Nunca coordenadas, salvo helpers explícitos `tap_fraction` / `tap_center`.
- Primitivas observadas: abrir app, tap, escribir, esperar visible, seleccionar opción, captura,
  `press_sequentially`, lectura de campos, etc.
- Cada step puede traer `expected`, `timeoutMs`, `captureXml`, `collectTimings`, `dryRun`.

### 3.6 Confirmación irreversible

Campos del contrato de confirm:

| Campo | Uso |
|---|---|
| `sendGesture` | `swipe` (por defecto) o `tap` |
| `sendTimeout` | espera máxima del botón de envío |
| `sendSettle` | pausa entre aparición y toque |
| `sendRetapIfStill` | re-toque si el botón sigue visible (solo botones idempotentes) |
| `postSendTapIfPresent` | selector a tocar después del envío |
| `onSendTimeoutTap` | tap de escape si el botón nunca apareció |
| `otpFromConsent` | leer SMS del diálogo de consentimiento, cerrarlo, escribir y enviar |
| `successTimeout` | espera del comprobante |
| `requireReceiptId` | falla cerrado si no hay número de operación |

### 3.7 Dispositivos y watchdog

- `ScanGate`: un solo escaneo en vuelo; las solicitudes colapsan pero el último estado siempre se
  re-escanea.
- `AdbWatch`: compara la salida cruda de `adb devices`; si cambia, re-escanea y re-anuncia.
- Errores `ConnectError` o `AdbShellError` con `not found`/`offline` disparan rescaneo inmediato.
- Paquetes de banco observados: BDV, Mercantil, Banesco, Mercado Pago.

### 3.8 Credenciales y secretos

- Los secretos viven en el keyring del sistema, no en la nube.
- El micro pide slots por `ref/kind/label/accountRef`; el agente los resuelve localmente.
- `credentials.loaded` vincula al agente con la cuenta.
- La UI del agente permite cargar credenciales por fingerprint de dispositivo o por cuenta web.

### 3.9 Recon

Dos productores:

- **Android:** dump de XML por pantalla mientras el operador paga manualmente; dedupe SHA-256,
  etiqueta por actividad enfocada, scrub de `EditText`, versión de app.
- **Web:** Playwright con binding `__silverRecon`; registra acciones/navegaciones, limpia HTML,
  scrub de inputs, hashea pantallas ignorando relojes, agrupa por bytes/items.
- Upload por `recon.capture` con `bankSlug`, `sessionId`, `paymentIndex`, `rail`, `appVersion`,
  `channel`, `startUrl` y lotes.

### 3.10 Updater

- Manifiesto firmado, hash y tamaño del artefacto, anti-downgrade.
- El exe original consulta `descargas.silver5ai.com`; el arnés lo tapa con un proxy muerto al
  probarlo contra el clon.
- GOAT7 usa claves propias para firmar sus updates.

### 3.11 Guardas del original

1. Secretos solo en keyring local.
2. Guarda de envío escrita y fsynced **antes** del tap.
3. `dryRun` corta antes de mutar.
4. `abortIfPresent` antes de la guarda.
5. `requireReceiptId` falla cerrado.
6. Orden firmada opcional (`SILVER_ORDER_ENFORCE=1`).
7. Updates firmados.
8. Sin teléfono, Chrome o credencial: falla cerrado.
9. Cola retenida no se ejecuta sin confirmación.

### 3.12 Panel del vendor

Capturado en `SPEC-PANEL.md` y `goat7/docs/CAPTURA-PANEL-VENDOR.md`:

- Front Next.js app router en `app.silver5ai.com`, panel en `/silver`.
- API `api.silver5ai.com/api/v1`, Socket.IO para realtime.
- Token socket JWT propio, enviado en el paquete `40{"token":"..."}`.
- Rutas: inicio, órdenes, anuncios, cuentas, banca, chat, equipo, KYC, suscripción.
- El cliente usa `bunkerFetch({method, endpoint, key, body})` con Bearer o cookies.

### 3.13 Límites del análisis

- El micro del vendor no está disponible; el clon es la referencia ejecutable.
- Los flujos bancarios reales hay que declararlos como steps; solo BDV tiene receta validada.
- Binance no publica API de escritura de chat P2P: el envío real necesita puente o automatización
  de UI.
- La API de chat del vendor no está capturada por completo; el contrato conocido está en
  `CAPTURA-PANEL-VENDOR.md`.
- El panel del vendor usa Socket.IO; GOAT7 usa polling y no depende de ese micro.
- El binario original sigue consultando su updater; no se toca.

---

## 4. Infraestructura GOAT7 implementada

### 4.1 Stack del servidor

- Node.js ≥ 24, TypeScript ejecutado con `--experimental-strip-types` (sin build).
- `node:sqlite` (experimental) como base; `ws` para WebSocket; `zod` para validación estricta.
- Sin framework HTTP: router propio en `http.ts` y módulos `*-http.ts`.
- Panel SPA embebido en `panel.html`; no requiere build ni dependencias de front.

### 4.2 Mapa de módulos

| Módulo | Responsabilidad |
|---|---|
| `config.ts` | env tipado, defaults, sin secretos en código |
| `db.ts` | apertura SQLite, migraciones, helpers `one/all/run/tx`, auditoría, ids, ISO |
| `amount.ts` | parseo/normalización de montos por moneda |
| `totp.ts` | TOTP RFC 6238 para 2FA de usuario y umbrales |
| `protocol.ts` | eventos, esquemas zod estrictos, tipos de payload |
| `auth.ts` | usuarios, sesiones, tokens de agente, refresh, OAuth desktop PKCE |
| `mail.ts` | entrega de códigos por email en dev (`EMAIL_CODE_FILE`) |
| `rate-limit.ts` | ventanas en memoria por email/IP |
| `credits.ts` | saldo, cargo, devolución, ledger |
| `rails.ts` | catálogo de bancos, rieles, recetas BDV y `buildSteps` |
| `orchestrator.ts` | órdenes, ejecuciones, cola por cuenta, dispatch, steps, finish, retenidos |
| `ws.ts` | handshake de agente, whitelist estricta, hub de conexiones, recon a disco |
| `http.ts` | auth, tokens, OAuth, panel admin, banco demo, soporte, updates, health |
| `updates.ts` | publicación/firma de manifiestos y resolución segura de artefactos |
| `demo-bank.ts` | banco web de prueba para el riel `DEMO_WEBBANK` |
| `binance.ts` | cuentas, cifrado de claves, permisos, poller P2P, órdenes, métricas, setup |
| `binance-http.ts` | endpoints `/api/v1/binance-accounts/*`, setup y dashboard |
| `p2p-payments.ts` | integraciones método→cuenta/riel, límites, pausas, pago manual y auto pago |
| `p2p-http.ts` | endpoints de integraciones, límites, pausas, retenidos, stats y pago |
| `chat.ts` | hilos, mensajes, outbox con reintentos, transporte `local`/`http`/`agent` |
| `chat-http.ts` | endpoints de chats, acciones de orden y cola del agente |
| `order-actions.ts` | `mark-as-paid`, `release-asset`, `cancel`; verificación y cola |
| `ads.ts` | anuncios, referencias de precio, reprecio automático y cola de acciones |
| `ads-http.ts` | endpoints de anuncios, plantillas, referencias y analítica |
| `auto-messages.ts` | plantillas por evento, render de variables y envío al chat |
| `metrics.ts` | analítica y clientes derivados de órdenes locales |
| `subscriptions.ts` | planes, prueba, suscripciones, facturas, créditos y entitlements |
| `billing.ts` | checkout Stripe/Binance Pay y verificación de webhooks |
| `billing-http.ts` | planes, suscripción, facturas, webhooks y admin de planes |
| `team.ts` | operadores, cuotas del plan, 2FA, códigos de recuperación y auditoría |
| `team-http.ts` | equipo, sesiones, seguridad y auditoría |
| `account.ts` | perfil, preferencias, buzón de avisos, KYC y notificaciones |
| `account-http.ts` | perfil, notificaciones, KYC y revisión admin |
| `delivery.ts` | cola de avisos por email/WhatsApp, reintentos y backoff |
| `recon-http.ts` | sesiones de recon, XML descomprimido y screenshots |
| `panel.html` | SPA del panel en `/app` y `/panel` |
| `index.ts` | bootstrap, seed demo, barridos, poller Binance, cierre ordenado |

### 4.3 Modelo de datos

38 tablas en SQLite. Agrupadas por función:

**Identidad y negocio**

```text
users, businesses, accounts, sessions, device_tokens, devices,
desktop_codes, pending_2fa, email_codes, payment_email_codes
```

**Órdenes y ejecución**

```text
orders, executions, steps, credit_ledger, audit
```

**Binance y P2P**

```text
binance_accounts, binance_orders, binance_order_events,
bank_integrations, bank_limits, bank_pauses,
price_refs, ads, ad_actions, message_templates,
order_actions, chat_threads, chat_messages, chat_outbox
```

**Suscripción, KYC y soporte**

```text
plans, subscriptions, plan_payments,
kyc_submissions, support_reports,
notifications, notification_preferences, notification_outbox,
schema_migrations
```

Notas:

- Las claves Binance se guardan cifradas (`api_key_enc`, `api_secret_enc`) con AES-256-GCM.
- La clave maestra sale de `BINANCE_MASTER_KEY` o de `binance-master.key` junto a la DB.
- El panel nunca recibe las claves de vuelta.
- La DB del demo no se versiona.

### 4.4 Autenticación y sesiones

- Login con email/clave, 2FA opcional por TOTP y códigos por email.
- Access token + refresh token; refresh serializado para evitar carreras que borren el token.
- Tokens de agente por dispositivo; refresh y logout.
- OAuth desktop PKCE para autorizar el agente desde el navegador.
- Roles: `owner`, `admin`, `operator`; cuotas por plan.
- Rate limiting por email/IP en memoria (suficiente para una instancia).
- Códigos de desarrollo: `DEV_2FA_CODE=000000`, `DEV_EMAIL_CODE=000000`; solo demo.

### 4.5 Protocolo WebSocket

Handshake `GET /device-agent` con headers:

```text
x-agent-token       access token de agente (obligatorio)
x-agent-id          id del agente
x-agent-install-id  instalación estable
x-agent-version     versión
x-agent-build-sha   build
x-agent-built-at    fecha de build
x-agent-os          sistema
```

Entrante (validado con zod estricto):

```text
step.result  queue.confirm  credentials.loaded  devices.announce
payment.initiate  payment.2fa.request  payment.2fa.thresholds.set
profile.get  bank-account.banks  bank-account.create  bank-account.move
recon.capture  recon.screenshot
```

Saliente:

```text
step.execute  execution.finished  queue.status  queue.confirm_required
accounts.available  credentials.needed  profile  payment.2fa.code
payment.2fa.thresholds  bank-account.banks  bank-account.created
bank-account.moved  message.rejected
```

`message.rejected` lleva `{event, errors, code}` y no cierra la conexión. Un agente con versión
menor a `MIN_AGENT_VERSION` recibe `UPDATE_REQUIRED`.

### 4.6 Orquestador de pagos

- `orders` + `executions` + `steps`: una ejecución por intento, pasos persistidos.
- Cola por cuenta; un solo pago activo por cuenta.
- `DeviceBusy` reencola con espera (`BUSY_RETRY_MS`, `BUSY_RETRY_MAX`).
- Caída de dispositivo: la ejecución queda retenida (`queue-holds`) y no se ejecuta hasta
  confirmación del operador; vence por `QUEUE_HOLD_TTL_MS`.
- `builder` de pasos por riel; el agente ejecuta primitivas y reporta.
- `syncExecutions` copia comprobante y estado a la orden.
- Créditos por orden y ledger; el pago se cobra/refunda según resultado.

### 4.7 Rieles y recetas

Rieles declarados:

```text
PAGO_MOVIL_VE  TRANSFER_INTRABANK_VE  TRANSFER_INTERBANK_VE
TRANSFER_AR    TRANSFER_LEMON_AR      BREB_KEYS_CO
DEMO_WEBBANK   WEBBANK                DEMO_FAKEBANK  FAKEBANK
```

- BDV tiene receta real capturada: login, Pago Móvil, transferencia intrabank e interbank.
- Los demás bancos usan un flujo genérico de login + confirm hasta capturar sus pantallas.
- `goat7/tools/fakebank` es un APK de prueba para ejercitar el camino Android completo.
- `goat7/demo-bank.ts` sirve un banco web de prueba para el riel `DEMO_WEBBANK`.
- Los campos por riel salen de `railFields`/`railFieldsByProvider`; el panel los pide al crear la
  cuenta o al pagar manualmente.

### 4.8 Integración Binance

**Cuentas y claves**

- Alta con `POST /api/v1/binance-accounts/connect`; valida contra
  `/sapi/v1/account/apiRestrictions` antes de guardar.
- Persiste `ipRestrict`, `enableSpotAndMarginTrading`, `enableWithdrawals`, vencimiento y
  `key_permissions`.
- La key debe ser lectura + spot trading, **sin retiros**.
- La IP de egreso se muestra en el panel (`EGRESS_IP` o autodetección con cache de 10 min).

**Poller de órdenes**

- Cada `BINANCE_POLL_MS` (30 s por defecto) recorre cuentas activas y pide compras/ventas a
  `/sapi/v1/c2c/orderMatch/listUserOrderHistory`.
- Upsert idempotente por `(account_id, order_number)`.
- Cada cambio de estado deja un evento en `binance_order_events`.
- Si Binance falla: backoff exponencial hasta 15 min y `last_error`.
- `history-summary` y `dashboard/home-summary` se calculan sobre la tabla local.

**Agent SAPI (anuncios directos)**

Con `BINANCE_AGENT_SAPI=1`, el micro habla directo con Binance sin puente:

```text
POST /sapi/v1/c2c/agent/ads/listWithPagination   listar
POST /sapi/v1/c2c/agent/ads/post                 publicar
POST /sapi/v1/c2c/agent/ads/getDetailByNo        detalle
POST /sapi/v1/c2c/agent/ads/update               actualizar (objeto completo)
POST /sapi/v1/c2c/agent/ads/updateStatus         pausar (3) / activar (1)
```

Los métodos de pago se resuelven por nombre:

- SELL: `getPayMethodByUserId` → `payId`.
- BUY: `listAllTradeMethods` → `identifier`.
- Si el nombre no existe, la acción falla con la lista de métodos disponibles.

**Setup status**

`GET /api/v1/setup-status` devuelve cuatro pasos:

1. `binance` — cuenta conectada.
2. `bot_posicionamiento` — existe al menos un anuncio con `auto_price=1`.
3. `pagos_automaticos` — dispositivo + cuenta bancaria + integración + anuncio automatizado.
4. `mensajes_automaticos` — existe al menos una plantilla.

### 4.9 Pagos P2P automáticos

Flujo:

```text
orden Binance BUY en TRADING
  → pay_info
  → integración payMethod → cuenta/riel
  → payment.initiate
  → ejecución del agente
  → comprobante
  → orden pagada
```

- `POST /api/v1/bank-integrations` vincula un `payMethod` de Binance con una cuenta y un riel.
- La clave de emparejamiento es el nombre normalizado (sin acentos ni mayúsculas).
- El pago manual (`POST /api/v1/binance-orders/:orderNumber/pay`) acepta overrides de destino; si
  faltan campos obligatorios responde `422 MISSING_FIELDS`.
- El auto pago corre cada `P2P_AUTOMATION_MS`, toma integraciones activas con `auto_pay=1` y paga
  hasta 10 órdenes por ciclo. Nunca reintenta una orden que ya tiene `execution_id`.
- `payment_status`: `paying`, `paid`, `failed`, `error`, `needs_details`.

Guardas antes de iniciar:

- moneda igual a la del riel;
- monto válido;
- límite global `SYSTEM_PAYMENT_LIMIT`;
- límite por orden, diario y semanal (`bank_limits`);
- pausas activas (`bank_pauses`, por integración o globales);
- cuenta y riel existentes.

`queue-holds` lista ejecuciones retenidas por caída de dispositivo. `syncExecutions` copia
`provider_payment_id` como comprobante.

### 4.10 Anuncios, precios y mensajes

**Ciclo del anuncio**

- `POST /api/v1/ads` crea el anuncio local.
- Con `publishNow=true` (default de la API) encola `publish`.
- Con `publishNow=false` queda en `draft` y **no** encola nada.
- `POST /api/v1/ads/:id/publish` pasa el borrador a `pending` y encola `publish`.
- `PATCH /api/v1/ads/:id` encola `update_price` (o `publish` si no tiene `advNo`).
- `pause`/`resume` actualizan estado local y encolan la acción.
- `DELETE /api/v1/ads/:id` pausa en Binance si tiene `advNo` y cierra localmente.

**Precio**

- `price_refs` guarda la referencia por `asset/fiat`.
- `POST /api/v1/price-refs/refresh` la recalcula con el precio medio ponderado de las órdenes
  completadas de los últimos días.
- Anuncios con `auto_price=1` se reprecian con `ref * (1 + margin_pct/100)`, respetando
  `price_floor`, `price_ceiling` y `ADS_PRICE_COOLDOWN_MS`.
- El reprecio **ignora** estados `draft`, `closed`, `cancelled`, `ended`, `failed`.
- No consulta el libro P2P de Binance; usa la referencia local.

**Mensajes automáticos**

Ocho eventos:

```text
ORDER_NEW_SELL   ORDER_NEW_BUY   ORDER_PAID_SELL   ORDER_PAID_BUY
ORDER_COMPLETED  ORDER_CANCELLED KYC_VERIFIED_SELL KYC_VERIFIED_BUY
```

Variables: `{orderNumber}`, `{counterparty}`, `{cryptoAmount}`, `{asset}`, `{fiatAmount}`,
`{fiat}`, `{price}`. El envío usa la cola de chat con clave de idempotencia.

### 4.11 Chat y acciones de orden

**Chat**

- Hilos y mensajes en `chat_threads`/`chat_messages`.
- Mensajes propios van a `chat_outbox` con clave de idempotencia.
- Transportes: `local`, `http` (puente) o `agent`.
- `200` del puente: `sent`; `202`: `unconfirmed`; `4xx/5xx`: backoff hasta `CHAT_MAX_ATTEMPTS`.
- `CHAT_TRANSPORT=agent`: el agente recoge con `GET /api/v1/agent/chat/pending` y reporta con
  `POST /api/v1/agent/chat/:outboxId/result`.
- Entrantes: `POST /api/v1/chats/inbound` con `x-bridge-token` o sesión; idempotentes por
  `external_id`.

**Acciones de orden**

- `mark-as-paid`: exige `BUY`, estado `TRADING`/`PENDING`, pago no aplicado y `canTrade=true`.
- `release-asset`: exige `SELL`, estado abierto y no liberado antes.
- `cancel`: exige estado abierto y orden no liberada; acepta motivo y detalle.
- Con puente: `200` aplica, `202` deja en cola.
- Sin puente: cola para el agente (`GET /api/v1/agent/order-actions/pending` +
  `POST .../:id/result`).
- **Importante:** el agente implementado todavía no consume esas colas ni la de chat. Sin puente,
  las acciones quedan en cola y los mensajes no salen.

### 4.12 Suscripciones, facturación y equipo

**Planes**

| Plan | Precio | Binance | Bots | Operadores | KYC |
|---|---|---|---|---|---|
| Básico | USD 99 | 1 | 3 | 1 | 1 |
| Pro | USD 249 | 3 | 10 | 5 | 3 |

- Los precios están en `priceMinor` (centavos).
- Prueba: `TRIAL_DAYS` (7), plan `basico`, créditos iniciales.
- Créditos por orden y por mensaje OTC; ledger en `credit_ledger`.
- Checkout Stripe y Binance Pay; webhooks verificados.
- `BILLING_AUTO_APPROVE=1` aprueba pagos sin intervención (solo pruebas).

**Equipo**

- Operadores con rol `operator`; cuota `maxOperators`.
- `admin` también consume cupo.
- Sesiones revocables, 2FA por usuario, códigos de recuperación, auditoría.
- El dueño no consume cupo.

### 4.13 KYC y notificaciones

- Niveles: 1 identidad, 2 domicilio, 3 origen de fondos.
- Archivos en `KYC_DIR`, límite `KYC_MAX_BYTES` (3 MB).
- Revisión admin en `/admin/kyc`.
- En este build **KYC no bloquea pagos**; es informativo y sujeto al plan.
- Notificaciones: preferencias por usuario, outbox y entrega por email/WhatsApp con reintentos.
- `EMAIL_PROVIDER`, `EMAIL_API_KEY`, `WHATSAPP_API_URL`, `WHATSAPP_TOKEN` opcionales.

### 4.14 Recon y updates

**Recon**

- `POST /api/v1/recon/sessions` y endpoints de lectura.
- XML descomprimido y screenshots con sesión.
- El agente sube lotes con `recon.capture`.

**Updates**

- Manifiesto firmado, SHA-256/tamaño del artefacto, anti-downgrade.
- `POST /admin/updates/sign` firma `latest.json`.
- El agente verifica firma, hash y versión antes de instalar.
- Claves propias; no las del vendor.

### 4.15 Panel

- SPA sin build en `panel.html`; se sirve en `/app` y `/panel`.
- Login, 2FA, dashboard, órdenes, anuncios, cuentas bancarias, Binance, chats, equipo, KYC,
  suscripción, ajustes.
- Polling; no Socket.IO.
- Botones con feedback visible; los bancos muestran solo apps instaladas en el teléfono.
- Formulario de anuncio con monto total, rango, precio, margen, reprecio y “Publicar ahora”.

### 4.16 Agente

**Stack:** Python ≥ 3.11, PySide6, websockets, uiautomator2, adbutils, Playwright, keyring,
cryptography, pyotp, Pillow.

**Transporte y sesión**

- `ws_client.py`: handshake, reconexión con backoff, ping/pong, cola de salida.
- `auth.py`: login, 2FA, tokens, refresh, OAuth desktop PKCE.
- `protocol.py`: nombres de eventos y constructores.
- `outbox.py`: `step.result` sin conexión se guarda y se reenvía.
- `state.py`: `installId` persistente y escritura JSON atómica.

**Android**

- `devices.py`: adb, BlueStacks, `android_id` como fingerprint, paquetes instalados.
- `driver.py`: uiautomator2 (taps, textos, EditText/hints, swipe, capturas).
- `executor.py`: primitivas, capturas gzip+base64, timings, scrub de secretos.
- `stepped.py`: login/confirm, guarda de no-reenvío, comprobante, 2FA, SMS, reintentos.
- `twofa_entry.py`, `order_signature.py`.

**Web**

- `chrome_locator.py`, `browser_driver.py`, `browser_runtime.py`, `web_runner.py`.
- Un hilo fijo por `accountRef`; perfil persistente por cuenta; sin autofill.
- Login web, preguntas de seguridad, `session_code`, confirm con guarda y comprobante.

**Credenciales**

- `keyring_store.py`, `secrets_store.py`, `secrets_schema.py`.
- Slots por fingerprint o cuenta web; migración/adopción de credenciales.
- `credentials.needed` puede traer `bdv_user`/`bdv_pass` con `deviceFingerprint`.

**Recon, UI y soporte**

- `recon.py`, `recon_web.py`, `recon_js.py`, `recon_rieles.py`.
- `ui.py`: cockpit Qt (conexión, dispositivos, cuentas, credenciales, pago de prueba, umbrales,
  recon, log).
- `app.py`: bootstrap, logging rotativo, cierre ordenado.
- `support_link.py`, `amount.py`, `field_normalize.py`, `sent_guard.py`, `updater.py`.

**Guardas**

1. Secretos solo en keyring.
2. Guarda fsynced antes del tap.
3. `dryRun` corta antes de mutar.
4. `abortIfPresent` antes de la guarda.
5. `requireReceiptId` falla cerrado.
6. Orden firmada si `SILVER_ORDER_ENFORCE=1`.
7. Updates firmados.
8. Sin teléfono/Chrome/credencial: falla cerrado.
9. Cola retenida no se ejecuta sin confirmación.

---

## 5. Superficie HTTP

Convenciones:

- `Bearer <access token>` para usuarios; `x-agent-token` para endpoints de agente.
- `/admin/*` usa `ADMIN_TOKEN` (header `x-admin-token` o Bearer configurado).
- Webhooks validan firma propia.
- Respuesta estándar: `{message, code, status, data}` o `{error:{code,message}}`.

### 5.1 Público y auth

| Método | Ruta | Nota |
|---|---|---|
| GET | `/health` | estado, migración, DB, devicesOnline |
| POST | `/api/v1/auth/login` | email + clave |
| POST | `/api/v1/auth/verify-2fa` | código TOTP/email |
| POST | `/api/v1/auth/password/forgot` | envía código |
| POST | `/api/v1/auth/password/reset` | código + nueva clave |
| POST | `/api/auth/register` | alta de negocio |
| GET | `/api/auth/registration-state` | registro abierto/cerrado |
| POST | `/api/v1/auth/desktop/token` | canje PKCE |
| POST | `/api/v1/auth/desktop/authorize` | autorización desktop |
| GET | `/api/desktop-app/authorize-request` | página de autorización |
| GET | `/oauth/authorize` | OAuth desktop |
| GET | `/updates/*` | manifiesto/artefacto firmado |
| GET | `/demo/bank` | banco web de prueba |

### 5.2 Usuario

| Método | Ruta | Nota |
|---|---|---|
| GET/PATCH | `/api/v1/users/me` | perfil |
| POST | `/api/v1/users/me/2fa/send-email-code` | código 2FA |
| GET/POST | `/api/v1/users/me/agent-tokens` | tokens de agente |
| POST | `/api/v1/users/me/password` | cambio de clave |
| GET | `/api/v1/setup-status` | checklist |
| GET | `/api/v1/dashboard/home-summary` | resumen |
| GET | `/api/v1/dashboard/analytics` | analítica |
| GET | `/api/v1/clients` | clientes derivados |

### 5.3 Binance

| Método | Ruta | Nota |
|---|---|---|
| POST | `/api/v1/binance-accounts/connect` | alta y validación |
| GET | `/api/v1/binance-accounts` | lista |
| GET | `/api/v1/binance-accounts/egress-ip` | IP de salida |
| GET | `/api/v1/binance-accounts/user-accounts` | cuentas del usuario |
| POST | `/api/v1/binance-accounts/:id/refresh` | permisos |
| POST | `/api/v1/binance-accounts/:id/poll` | poll manual |
| POST | `/api/v1/binance-accounts/:id/ads/list` | anuncios |
| GET | `/api/v1/binance-orders` | órdenes locales |
| GET | `/api/v1/binance-orders/:orderNumber` | detalle |
| POST | `/api/v1/binance-orders/:orderNumber/pay` | pago manual |
| GET | `/api/v1/binance-orders/history-summary` | resumen |

### 5.4 Banca y pagos

| Método | Ruta | Nota |
|---|---|---|
| GET/POST | `/api/v1/bank-accounts` | cuentas |
| PATCH/DELETE | `/api/v1/bank-accounts/:id` | edición/cierre |
| GET/POST | `/api/v1/bank-integrations` | método→cuenta/riel |
| PATCH/DELETE | `/api/v1/bank-integrations/:id` | edición |
| GET/PUT | `/api/v1/bank-integrations/limits` | topes |
| POST | `/api/v1/bank-integrations/pauses` | pausas |
| GET | `/api/v1/bank-integrations/queue-holds` | retenidos |
| GET | `/api/v1/bank-integrations/today-stats` | stats |
| GET/PUT | `/api/v1/bank-integrations/system-payment-limit` | límite global |
| POST | `/api/v1/bank-integrations/ad-automation` | auto pago |

### 5.5 Anuncios y precios

| Método | Ruta | Nota |
|---|---|---|
| GET/POST | `/api/v1/ads` | lista/crear |
| GET/PATCH/DELETE | `/api/v1/ads/:id` | detalle/editar/cerrar |
| POST | `/api/v1/ads/:id/price` | precio |
| POST | `/api/v1/ads/:id/pause` | pausar |
| POST | `/api/v1/ads/:id/resume` | activar |
| POST | `/api/v1/ads/:id/publish` | publicar borrador |
| GET | `/api/v1/ad-actions` | cola de acciones |
| GET/POST | `/api/v1/price-refs` | referencias |
| POST | `/api/v1/price-refs/refresh` | recalcular |
| GET | `/api/v1/message-templates/accounts/:accountId` | plantillas |
| PUT | `/api/v1/message-templates/accounts/:accountId/events/:event` | guardar |

### 5.6 Chats y órdenes

| Método | Ruta | Nota |
|---|---|---|
| GET | `/api/v1/chats/threads` | hilos |
| GET | `/api/v1/chats/:orderNumber` | mensajes |
| POST | `/api/v1/chats/:orderNumber/send` | enviar |
| POST | `/api/v1/chats/inbound` | entrante (puente) |
| GET | `/api/v1/chats/unread` | no leídos |
| POST | `/api/v1/chats/flush` | forzar outbox |
| GET | `/api/v1/order-actions` | cola |
| POST | `/api/v1/order-actions/:orderNumber/:action` | marcar/liberar/cancelar |
| GET | `/api/v1/agent/chat/pending` | agente |
| POST | `/api/v1/agent/chat/:outboxId/result` | agente |
| GET | `/api/v1/agent/order-actions/pending` | agente |
| POST | `/api/v1/agent/order-actions/:id/result` | agente |
| GET | `/api/v1/agent/ad-actions/pending` | agente |
| POST | `/api/v1/agent/ad-actions/:id/result` | agente |

### 5.7 Equipo, KYC, avisos y suscripción

| Método | Ruta | Nota |
|---|---|---|
| GET/POST | `/api/v1/team/operators` | operadores |
| PATCH/DELETE | `/api/v1/team/operators/:id` | edición |
| GET | `/api/v1/team/audit` | auditoría |
| GET | `/api/v1/team/sessions` | sesiones |
| POST | `/api/v1/team/sessions/revoke-others` | revocar |
| GET/POST | `/api/v1/team/security/*` | 2FA y recuperación |
| GET/POST | `/api/v1/kyc` | KYC |
| GET | `/api/v1/kyc/submissions` | envíos |
| GET/POST | `/api/v1/notifications` | avisos |
| GET/PUT | `/api/v1/notifications/preferences` | preferencias |
| GET | `/api/v1/notifications/unread-count` | contador |
| POST | `/api/v1/notifications/read-all` | marcar leídos |
| GET | `/api/v1/plans` | planes |
| GET | `/api/v1/subscription` | suscripción |
| POST | `/api/v1/subscription/checkout` | checkout |
| POST | `/api/v1/subscription/cancel` | cancelar |
| POST | `/api/v1/subscription/resume` | reanudar |
| GET | `/api/v1/subscription/invoices` | facturas |

### 5.8 Admin y agente

| Método | Ruta | Nota |
|---|---|---|
| GET | `/admin/overview` | métricas |
| GET | `/admin/businesses` | negocios |
| GET/POST | `/admin/accounts` | cuentas |
| GET/POST | `/admin/banks` | bancos/rieles |
| GET/POST | `/admin/credits` | créditos |
| GET | `/admin/ledger` | ledger |
| GET | `/admin/users` | usuarios |
| GET/POST | `/admin/plans` | planes |
| GET/POST | `/admin/subscriptions` | suscripciones |
| GET | `/admin/invoices` | facturas |
| GET | `/admin/support` | tickets |
| GET | `/admin/kyc` | KYC |
| GET | `/admin/notifications/outbox` | outbox |
| GET | `/admin/thresholds` | umbrales |
| GET/POST | `/admin/updates/*` | updates |
| GET/POST | `/api/v1/recon/sessions` | recon |
| GET | `/api/v1/recon/:id` | detalle |
| POST | `/device-agent/token/refresh` | refresh agente |
| POST | `/device-agent/token/logout` | logout agente |

---

## 6. Configuración

### 6.1 Servidor

| Variable | Default | Uso |
|---|---|---|
| `PORT` | `8787` | puerto |
| `PANEL_URL` | `http://127.0.0.1:8787` | base del panel |
| `DB_PATH` | `./data/goat7.db` | SQLite |
| `ADMIN_TOKEN` | `dev-admin-token` | admin; cambiar en producción |
| `LOG_LEVEL` | `info` | log |
| `SEED_DEMO` | `0` | crea demo |
| `DEV_2FA_CODE` | vacío | código fijo de demo |
| `DEV_EMAIL_CODE` | vacío | código fijo de demo |
| `ACCESS_TTL_MIN` | `60` | access token |
| `REFRESH_TTL_DAYS` | `30` | refresh token |
| `STEP_TIMEOUT_MS` | `120000` | timeout de step |
| `OFFLINE_THRESHOLD_MS` | `30000` | agente offline |
| `QUEUE_HOLD_TTL_MS` | `900000` | retención |
| `BUSY_RETRY_MS` | `5000` | reintento ocupado |
| `BUSY_RETRY_MAX` | `60` | máximo |
| `MIN_AGENT_VERSION` | vacío | gate de versión |
| `BINANCE_BASE_URL` | `https://api.binance.com` | API |
| `BINANCE_MASTER_KEY` | vacío | clave AES de claves |
| `BINANCE_POLL_MS` | `30000` | poller |
| `BINANCE_RECV_WINDOW` | `5000` | firma |
| `BINANCE_AGENT_SAPI` | `0` | anuncios directos |
| `EGRESS_IP` | vacío | IP de salida fija |
| `P2P_AUTOMATION_MS` | `15000` | auto pago |
| `SYSTEM_PAYMENT_LIMIT` | vacío | límite global |
| `CHAT_BRIDGE_URL` | vacío | puente |
| `CHAT_BRIDGE_TOKEN` | vacío | token puente |
| `CHAT_TRANSPORT` | vacío | `local`/`http`/`agent` |
| `CHAT_OUTBOX_MS` | `3000` | outbox |
| `CHAT_MAX_ATTEMPTS` | `6` | reintentos |
| `AUTO_RECEIPT` | `1` | comprobante al chat |
| `AUTO_MARK_PAID` | `0` | marcar pagado |
| `AUTO_MESSAGES` | `1` | mensajes automáticos |
| `ADS_AUTOMATION_MS` | `60000` | cola de anuncios |
| `ADS_PRICE_COOLDOWN_MS` | `900000` | cooldown de reprecio |
| `AD_ACTION_MAX_ATTEMPTS` | `6` | reintentos |
| `TRIAL_DAYS` | `7` | prueba |
| `TRIAL_PLAN_CODE` | `basico` | plan de prueba |
| `BILLING_AUTO_APPROVE` | `0` | aprobar pagos |
| `KYC_DIR` | `./data/kyc` | archivos |
| `KYC_MAX_BYTES` | `3000000` | límite |
| `RECON_DIR` | `./data/recon` | recon |
| `UPDATE_DIR` | `./data/updates` | updates |
| `UPDATE_SIGNING_KEY` | vacío | firma |
| `UPDATE_PUBLIC_KEY` | vacío | verificación |
| `ORDER_SIGNING_KEY` | vacío | orden firmada |
| `EMAIL_PROVIDER` | vacío | `resend` |
| `EMAIL_API_KEY` | vacío | proveedor |
| `EMAIL_FROM` | vacío | remitente |
| `EMAIL_CODE_FILE` | `./data/email-codes.log` | dev |
| `EMAIL_CODE_TTL_MIN` | `10` | código |
| `EMAIL_CODE_COOLDOWN_SEC` | `30` | cooldown |
| `WHATSAPP_API_URL` | vacío | avisos |
| `WHATSAPP_TOKEN` | vacío | avisos |
| `STRIPE_SECRET_KEY` | vacío | billing |
| `STRIPE_WEBHOOK_SECRET` | vacío | billing |
| `BINANCE_PAY_API_KEY` | vacío | billing |
| `BINANCE_PAY_API_SECRET` | vacío | billing |

### 6.2 Agente

| Variable | Uso |
|---|---|
| `SILVER_WS_URL` | URL del WS (default `ws://127.0.0.1:8787/device-agent`) |
| `SILVER_PANEL_URL` | URL del panel para soporte/autorización |
| `SILVER_HOME` | carpeta de estado local y guarda de envíos |
| `SILVER_ADB` | ruta de `adb` |
| `SILVER_AGENT_VERSION` | versión anunciada |
| `SILVER_BUILD_SHA` | build anunciado |
| `SILVER_BUILT_AT` | fecha de build |
| `SILVER_AGENT_OS` | SO |
| `SILVER_ORDER_ENFORCE` | `1` exige orden firmada |
| `SILVER_ORDER_PUBKEY` | clave pública de orden |
| `SILVER_ORDER_MAX_AGE_S` | edad máxima |
| `SILVER_RECON_*` | límites de recon |
| `SILVER_UPDATE_URL` | manifiesto |
| `SILVER_UPDATE_PUBKEY` | clave pública |
| `SILVER_UPDATE_INTERVAL_S` | intervalo |

---

## 7. Estado actual del demo

Fecha de corte: **2026-12-01 05:30 UTC**.

### 7.1 Servicios

```text
Panel       http://127.0.0.1:8787/panel  (también /app)
Usuario     demo@goat7.local / demo1234
2FA demo    000000
DB          goat7/data/demo/goat7.db
Health      ok, migración 19, devicesOnline 0
```

### 7.2 Binance

```text
Cuenta       bac_a07c6e2ba41a433786db8f246fa62875
Exchange     BINANCE
Nombre       almagomen
Moneda       USDT
Key          silver5 (prefijo omitido)
Permisos     ipRestricted=true, canTrade=true, canWithdraw=false
Poller       activo, last_error=null, 7 órdenes locales
Agent SAPI   BINANCE_AGENT_SAPI=1
Egress       WARP; 104.28.203.220 para Binance, 104.28.203.222 para Cloudflare
Whitelist    ambas IPs cargadas en la key
```

Saldo al último chequeo:

```text
Spot USDT     0.00233962
Funding USDT  0
```

No alcanza para publicar una venta real de 10 USDT.

### 7.3 Banco e integración

```text
Cuenta       acc_b52e1f0e8b144887b924b55ef16c7c1c
Proveedor    BANCO_DE_VENEZUELA_VE
Etiqueta     Principal
Canal        ANDROID
Rieles       PAGO_MOVIL_VE, TRANSFER_INTRABANK_VE, TRANSFER_INTERBANK_VE
Credenciales bdv_user / bdv_pass en el keyring del agente
Integración  bin_6d15a68f85584daebf375a54eb39c8bd
Pay method   BancoDeVenezuela
Riel         PAGO_MOVIL_VE
Auto pay     0
Límites      diario/semanal/por orden = null
```

### 7.4 Anuncio de prueba

```text
ID           ad_5adad146a0344e688df5d0287798c821
Tipo         SELL USDT/VES
Precio       1101.8534  (ref 1085.5699 + 1.5%)
Total        10 USDT
Rango        1000 — 11000 VES
Pago         BancoDeVenezuela
Estado       draft
advNo        null
En Binance   0 anuncios
Acciones     1 publish cancelada (borrador: no publicar)
```

El reprecio automático está activo en el anuncio, pero ya no toca borradores.

### 7.5 Checklist

```text
binance                 hecho
bot_posicionamiento     hecho (por el anuncio automático en borrador)
pagos_automaticos       hecho (dispositivo, cuenta, integración)
mensajes_automaticos    hecho (8 plantillas cargadas)
Total                   4/4
```

Ojo: el checklist no distingue “hecho” de “listo para operar”. El anuncio está en borrador y el
teléfono está desconectado.

### 7.6 Teléfono y agente

- Último `adb devices`: vacío.
- `devicesOnline=0`.
- El agente corre desde `~\GOAT7-Clone`, conectado al WS, con el refresh token migrado y las
  credenciales BDV visibles en el llavero (`GOAT7-Credenciales-Device`). Anuncia 0 teléfonos
  porque no hay ninguno conectado.
- Para la venta de mañana el teléfono no es obligatorio; para compras y automatización bancaria, sí.

### 7.7 Mensajes y chat

- 8 plantillas creadas y habilitadas.
- `CHAT_BRIDGE_URL`/`CHAT_BRIDGE_TOKEN` vacíos.
- El agente no consume `chat/pending` ni `order-actions/pending`.
- Resultado: los mensajes automáticos y las acciones manuales quedan en cola; no se ejecutan.

### 7.8 KYC, billing y otros

- KYC: sin envíos.
- Stripe/Binance Pay: sin credenciales.
- Email/WhatsApp: sin proveedor; códigos solo por archivo de dev.
- Updates: sin claves configuradas.
- Plan: Básico (prueba).

### 7.9 Correcciones recientes

- `adb` oculto con `CREATE_NO_WINDOW`; sin parpadeo de consolas.
- Sondeo de emuladores solo si no hay teléfono.
- Refresh de token serializado; solo se borra si el token guardado coincide con el que falló.
- `adInput` acepta `priceCeiling`/`price_ceiling`.
- Formulario de anuncios con **Monto total (USDT)**.
- `publishNow` en API y panel; estado `draft`; endpoint `/publish`.
- Reprecio ignora borradores y estados cerrados.
- `priceCeiling` corregido.
- Rename de llavero `Silver5-*` → `GOAT7-*` (refresh, token de agente y credenciales de
  dispositivo). Las entradas viejas se migraron al home `~\GOAT7-Clone`; si se vuelve a renombrar
  la marca, hay que migrar el llavero o las credenciales quedan huérfanas.
- Agente revalidado tras el rename: `pip install -e`, `compileall`, `goat7-agent --version` y
  conexión WS correcta.

---

## 8. Lo que falta

### 8.1 P0 — antes de la primera operación real

| # | Falta | Por qué | Próximo paso |
|---|---|---|---|
| 1 | Saldo Spot ≥ 12 USDT | sin inventario no se publica | fondear y avisar “fondiado” |
| 2 | Publicar el borrador y verificar `advNo` | valida Agent SAPI de escritura | `POST /ads/:id/publish`, revisar Binance |
| 3 | Contraparte real para la venta de 10 USDT | el ciclo completo necesita otra persona | amigo/familiar compra, paga Pago Móvil, se libera |
| 4 | Teléfono conectado | dispositivo y compras | USB + depuración + aceptar huella |
| 5 | Ejecutar acciones de orden | sin puente quedan en cola | implementar consumidor en el agente o cargar puente |
| 6 | Enviar mensajes automáticos | sin transporte no salen | mismo camino que el punto 5 |

### 8.2 P1 — para operar de verdad

| # | Falta | Detalle |
|---|---|---|
| 7 | Límites de la integración | hoy `null`; definir por orden, diario, semanal |
| 8 | KYC nivel 1 | nombre, documento, país y archivo |
| 9 | `ads-e2e` completo | la fase directa no se confirmó en una corrida sin truncar |
| 10 | Recetas de otros bancos | Mercantil, Banesco, Mercado Pago; solo BDV validado |
| 11 | Guarda de saldo antes de publicar | evitar anuncios sin inventario |
| 12 | E2E de orden real | estados `TRADING → PAID → COMPLETED`, eventos y métricas |
| 13 | Chat entrante real | bridge o automatización de UI de Binance |
| 14 | Consumidor de chat/acciones/anuncios en el agente | hoy no existe |
| 15 | Empaquetado del agente | PyInstaller, instalador, firma, updater |
| 16 | Email/WhatsApp reales | proveedor y plantillas |
| 17 | Billing real | Stripe/Binance Pay y webhooks |
| 18 | Backups y restore probados | `scripts/backup.ts`, incluir clave maestra |

### 8.3 P2 — madurez

| # | Falta | Detalle |
|---|---|---|
| 19 | Realtime | Socket.IO del vendor no replicado; el panel usa polling |
| 20 | Rate limit compartido | hoy en memoria; varias instancias lo rompen |
| 21 | Observabilidad | métricas, alertas, trazas, dashboards |
| 22 | Multi-exchange | solo Binance |
| 23 | Más rieles | AR/CO declarados, sin recetas validadas |
| 24 | Endurecimiento multi-tenant | revisar aislamiento, roles y auditoría |
| 25 | Documentación de API formal | OpenAPI o similar |
| 26 | CI | typecheck, compileall, e2e en cada push |

---

## 9. Próxima prueba: venta de 10 USDT

Objetivo: validar publicación, ingesta, estados, pago, liberación, mensajes y límites con riesgo
mínimo.

### 9.1 Antes

1. Reconectar el teléfono (para dejarlo listo, aunque la venta no lo use).
2. Cargar **12 USDT** en Spot (10 del anuncio + margen para comisión).
3. Confirmar que la key sigue con `canTrade=true` y sin retiros.
4. Confirmar que la IP de egreso sigue en la whitelist.

### 9.2 Publicar

```powershell
# login
$login = Invoke-RestMethod -Method Post -Uri http://127.0.0.1:8787/api/v1/auth/login `
  -ContentType "application/json" `
  -Body (@{email="demo@goat7.local";password="demo1234"} | ConvertTo-Json)
$h = @{ Authorization = "Bearer $($login.token)" }

# publicar el borrador
Invoke-RestMethod -Method Post `
  -Uri "http://127.0.0.1:8787/api/v1/ads/ad_5adad146a0344e688df5d0287798c821/publish" `
  -Headers $h -ContentType "application/json" -Body "{}"

# verificar
Invoke-RestMethod -Uri "http://127.0.0.1:8787/api/v1/ads" -Headers $h
Invoke-RestMethod -Method Post `
  -Uri "http://127.0.0.1:8787/api/v1/binance-accounts/bac_a07c6e2ba41a433786db8f246fa62875/ads/list" `
  -Headers $h -ContentType "application/json" -Body (@{page=1;rows=20} | ConvertTo-Json)
```

Resultado esperado: `status` pasa a `pending`/`active`, aparece `advNo`, y Binance muestra el
anuncio. Si Binance rechaza por monto mínimo, subir a 20 o 50 USDT.

### 9.3 Durante

1. La contraparte toma el anuncio.
2. Verificar que la orden entra por el poller en ≤ 30 s.
3. Revisar método de pago, contraparte, montos y estado en el panel.
4. Recibir el Pago Móvil en BDV; validar monto y referencia.
5. Marcar pagado (si hay puente/consumidor) o hacerlo desde Binance.
6. Liberar el activo.
7. Verificar `COMPLETED`, eventos, métricas y referencia de precio.

### 9.4 Después

- Revisar `audit`, `binance_order_events`, `chat_outbox` y `order_actions`.
- Si algo quedó en cola, documentar el motivo exacto.
- Ajustar límites y mensajes antes de la siguiente operación.
- No repetir la prueba con la misma cuenta de contraparte si Binance lo detecta como autotrade.

---

## 10. Runbook

### 10.1 Arrancar y detener

```powershell
# demo
goat7\ABRIR-PANEL.cmd
goat7\DETENER-PANEL.cmd

# manual
cd goat7\server
npm install
$env:SEED_DEMO="1"
npm start
```

### 10.2 Backup

```powershell
cd goat7\server
npm run backup
```

Incluye DB, KYC, recon, updates y la clave maestra. Guardar fuera del repo.

### 10.3 Logs

- Servidor: stdout del proceso o `goat7/data/demo/panel.out.log`/`panel.err.log`.
- Agente: `C:\Users\almag\GOAT7-Clone\logs\agent.log` o el log rotativo configurado por
  `SILVER_HOME`.
- Binance: `binance_accounts.last_error`, `binance_order_events`, auditoría.

### 10.4 Errores típicos

| Síntoma | Causa | Solución |
|---|---|---|
| `-2015` en Binance | IP no whitelisted | agregar la IP de egreso correcta |
| `devicesOnline=0` | teléfono desconectado | USB, depuración, aceptar huella |
| Anuncio en `draft` | `publishNow=false` | `POST /ads/:id/publish` |
| Acción en `queued` | sin puente ni consumidor | cargar puente o implementar agente |
| `422 MISSING_FIELDS` | faltan datos del riel | completar destino/campos |
| `DeviceBusy` | teléfono ocupado | esperar; el micro reencola |
| `UPDATE_REQUIRED` | agente viejo | actualizar agente |
| Precio no cambia | cooldown o estado no elegible | revisar `ADS_PRICE_COOLDOWN_MS` y estado |

### 10.5 Despliegue

Ver `goat7/docs/DEPLOY.md`. Resumen:

- Node 24 en Windows/Linux, servicio con NSSM o systemd.
- HTTPS por reverse proxy.
- DB en disco persistente; backups.
- `ADMIN_TOKEN` largo y aleatorio.
- `BINANCE_MASTER_KEY` estable y respaldada.
- Firewall: solo el micro sale a Binance; el agente no necesita ingress.
- Egress fijo (WARP o IP propia) y whitelist en Binance.

---

## 11. Convenciones para LLMs y contribuyentes

### 11.1 Dónde tocar

| Querés cambiar | Archivo |
|---|---|
| orden, cola, steps | `goat7/server/src/orchestrator.ts`, `rails.ts` |
| pago P2P | `p2p-payments.ts`, `p2p-http.ts` |
| anuncios | `ads.ts`, `ads-http.ts` |
| Binance | `binance.ts`, `binance-http.ts` |
| chat/acciones | `chat.ts`, `order-actions.ts`, `chat-http.ts` |
| panel | `panel.html` |
| agente Android | `driver.py`, `executor.py`, `stepped.py` |
| agente web | `browser_driver.py`, `web_runner.py` |
| recon | `recon.py`, `recon_web.py` |
| updates | `updates.ts`, `updater.py` |
| auth/2FA | `auth.ts`, `team.ts`, `totp.ts` |
| KYC/avisos | `account.ts`, `delivery.ts` |

### 11.2 Invariantes

- Un pago activo por cuenta.
- Idempotencia por `(account_id, order_number)` en órdenes y por clave en outbox/acciones.
- Guarda antes del tap; nunca al revés.
- `dryRun` no muta.
- Falla cerrado si falta dispositivo, credencial, comprobante o estado claro.
- No reintentar a ciegas un envío irreversible.
- No publicar un anuncio sin inventario (pendiente de guarda).
- No borrar tokens de refresh si el guardado no coincide con el que falló.
- No tocar `SILVER_*`, `com.silver5.fakebank` ni `web.silver5.local`.
- No meter secretos en el repo.

### 11.3 Pruebas

```powershell
cd goat7\server
npm run typecheck

cd ..\agent
python -m compileall -q goat7_agent
```

E2E disponibles (requieren servidor en 8799 y DB temporal):

```text
goat7/server/scripts/smoke-ws.ts
goat7/server/scripts/busy-retry.ts
goat7/server/scripts/email-2fa.ts
goat7/server/scripts/support.ts
goat7/server/scripts/version-gate.ts
goat7/server/scripts/desktop-flow.ts
goat7/server/scripts/account-e2e.ts
goat7/server/scripts/ads-e2e.ts
goat7/server/scripts/binance-e2e.ts
goat7/server/scripts/billing-e2e.ts
goat7/server/scripts/chat-e2e.ts
goat7/server/scripts/close-e2e.ts
goat7/server/scripts/team-e2e.ts
goat7/server/scripts/kyc-file-e2e.ts
goat7/server/scripts/notify-e2e.ts
goat7/server/scripts/panel-smoke.ts
goat7/server/scripts/ws-tap.ts
goat7/agent/scripts/integration_test.py
goat7/agent/scripts/web_test.py
goat7/agent/scripts/emulator_test.py
goat7/agent/scripts/updater_test.py
goat7/agent/scripts/outage_test.py
goat7/agent/scripts/expiry_test.py
```

No correr E2E contra el demo de 8787. Usar `PORT=8799`, `DB_PATH` temporal y
`EMAIL_CODE_COOLDOWN_SEC=1`.

### 11.4 Estilo

- TypeScript estricto; sin `any` innecesario; nombres reales.
- Python tipado donde ya lo está; no romper firmas.
- Errores como valores/estructuras, no strings sueltos.
- Comentarios que expliquen por qué, no qué.
- Bucles acotados y timeouts.
- Nada de `console.log` de secretos.
- Tests con datos sintéticos, no con la cuenta real.

### 11.5 Decisiones vigentes

| Fecha | Decisión | Motivo |
|---|---|---|
| 2026-11-29 | Plan Básico | alcanza para el primer test; no pagar Pro todavía |
| 2026-11-29 | `DEVICE_CONFLICT` es unicidad teléfono+banco | no es límite de plan |
| 2026-11-30 | `Bancos` muestra solo apps instaladas | evitar configurar bancos inexistentes |
| 2026-11-30 | WARP se mantiene | no romper la salida a Binance |
| 2026-11-30 | Egress `.220` para Binance | WARP elige IP por destino |
| 2026-11-30 | `BINANCE_AGENT_SAPI=1` | anuncios directos sin puente |
| 2026-12-01 | Anuncio en borrador | no publicar sin saldo |
| 2026-12-01 | Reprecio ignora borradores | evitar publish accidental |
| 2026-12-01 | `publishNow` default true en API | compatibilidad; el panel manda checkbox |
| 2026-12-01 | GOAT7 como nombre de producto | binario y vendor quedan como referencia |

---

## 12. Glosario

- **Micro:** servidor GOAT7; dueño de órdenes, colas y pagos.
- **Agente:** programa de escritorio que maneja el teléfono/Chrome.
- **Riel:** camino de pago (Pago Móvil, transferencia, Bre-B, etc.).
- **Pay method:** nombre del método de pago en Binance (`BancoDeVenezuela`).
- **Integración:** vínculo `payMethod → cuenta bancaria + riel`.
- **advNo:** número de anuncio en Binance; null si no está publicado.
- **Draft:** anuncio local creado sin publicar.
- **Agent SAPI:** API de Binance que permite publicar/editar anuncios directo.
- **Puente:** servicio del vendor para chat, acciones y anuncios; opcional.
- **Retenido:** ejecución que no se corre hasta confirmación del operador.
- **DeviceBusy:** teléfono ocupado; se reencola sin quemar el pago.
- **Recon:** captura de pantallas/HTML para reconstruir recetas bancarias.
- **WARP:** túnel de Cloudflare; fija la IP de egreso.
- **KYC:** verificación de identidad por niveles.
- **Entitlement:** límite/capacidad habilitada por el plan.

---

## 13. Anexos

- `SPEC.md` — contrato del binario original.
- `SPEC-PANEL.md` — captura del panel del vendor.
- `goat7/docs/CAPTURA-PANEL-VENDOR.md` — rutas y contratos del vendor.
- `goat7/docs/MANUAL.md` — operación paso a paso.
- `goat7/docs/DEPLOY.md` — despliegue.
- `goat7/server/README.md` — detalle del micro.
- `goat7/agent/README.md` — detalle del agente.
- `goat7/tools/fakebank/README.md` — APK de prueba.
- `goat7/tools/abrir-panel.ps1` — arranque demo.
- `goat7/server/scripts/*` — E2E del servidor.
- `goat7/agent/scripts/*` — E2E del agente.

---

**Fin del documento.** Si algo de acá no coincide con el código, gana el código; corregí este
archivo en el mismo cambio.
