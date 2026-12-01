# GOAT7 — Documento maestro

> **Qué es este archivo.** La **única fuente de verdad autocontenida** para entender GOAT7,
> desplegarlo en Oracle Cloud Free Tier y continuar el desarrollo con cualquier LLM sin leer
> otros READMEs ni repetir análisis ya hechos. Cubre: arquitectura y contratos del vendor, toda la
> infraestructura implementada, endurecimiento de seguridad, claves ECDSA P-256, runbook completo
> de Oracle (modo IP → dominio HTTPS), pruebas y roadmap.
>
> **Versión:** 1.1 · **Fecha:** 2026-12-01 · **Estado:** servidor endurecido y probado (migración
> 20), claves ECDSA P-256 automatizadas y suite de despliegue lista para Oracle Cloud Free Tier.
>
> **Anexos históricos (solo consulta puntual):**
> `SPEC.md` (contrato byte a byte del binario original), `SPEC-PANEL.md` y
> `goat7/docs/CAPTURA-PANEL-VENDOR.md` (captura del panel del vendor), `goat7/docs/MANUAL.md`.
>
> **Repositorio:** `https://github.com/almagomen/goat7.git` (rama `main`). El binario del vendor,
> el decompilado, los HAR, la base de datos, los backups, claves privadas y entornos virtuales
> quedan fuera del repo por `.gitignore`.

---

## 0. Para un LLM que llega nuevo

**Solo necesitás leer este archivo (`GOAT7.md`).** Todo lo operativo, arquitectónico, de seguridad
y de despliegue está centralizado acá. Consultá `SPEC.md` únicamente si necesitás un detalle byte a
byte del protocolo del binario original.

Reglas que no se negocian:

- El binario `Silver5-Payments.exe` no se modifica ni se sube al repo. Es evidencia, no producto.
- Nunca escribas secretos ni claves privadas en código, docs, logs, commits ni en la base
  versionada. Las claves Binance viven cifradas en SQLite (`AES-256-GCM`); las credenciales
  bancarias viven en el keyring del agente; las claves privadas de firma viven solo en
  `/etc/goat7/micro.env` (chmod `640`).
- Toda acción externa (pago, anuncio, mensaje, liberación) debe ser **idempotente**, quedar en
  cola con reintentos y registrar auditoría. Nada de llamadas sueltas desde el panel.
- Si falta teléfono, credencial, saldo, firma exigida o el estado de la orden es ambiguo:
  **fallar cerrado**.
- Los esquemas WS y HTTP son estrictos (`zod .strict()`). Un campo desconocido rechaza el mensaje;
  no relajes eso para "hacerlo funcionar".
- No inventes endpoints de Binance. Usá los caminos documentados en este archivo o verificá con
  una key real antes de escribir código.
- `SILVER_*` (variables del agente), `com.silver5.fakebank` (APK de prueba) y
  `web.silver5.local` (riel web de prueba) se conservan por compatibilidad. El producto se llama
  GOAT7; esos nombres son legado técnico. El llavero ya usa prefijo `GOAT7-`.
- Antes de cerrar un cambio:
  - `npm --prefix goat7/server run typecheck`
  - `npx --yes tsx --test goat7/server/src/security.test.ts`
  - `python3 -m compileall -q goat7/agent/goat7_agent`
  - `python3 goat7/agent/scripts/security_test.py`
  - `bash -n goat7/deploy/oracle/*.sh` (si tocás scripts de despliegue)
- Para pruebas locales, usá otra base y otro puerto (por ejemplo `8799`). No ensucies producción ni
  el demo de `8787`.

---

## 1. Resumen ejecutivo

GOAT7 es una infraestructura para operar como comerciante P2P de criptomonedas contra Binance,
con pagos fiat en Venezuela (y rieles preparados para Argentina y Colombia). Tiene tres piezas:

| Pieza | Qué hace | Dónde vive |
|---|---|---|
| **Panel** | UI web de operación, configuración y monitoreo | `goat7/server/src/panel.html`, servido en `/app` y `/panel` |
| **Micro** | Órdenes, colas, pagos, anuncios, chat, suscripciones, KYC | `goat7/server` (Node ≥ 22.18 LTS + TypeScript + SQLite) |
| **Agente** | Maneja teléfonos Android y Chrome para ejecutar pagos, colas y recon | `goat7/agent` (Python ≥ 3.11 + PySide6) |
| **Despliegue OCI** | Instalador IP-first, migración HTTPS, claves P-256, systemd y backups | `goat7/deploy/oracle/` |

La arquitectura replica el reparto del vendor: el micro es dueño de las órdenes, la cola, el grafo
de pasos, los reintentos y la política de 2FA; el agente es dueño de la última milla (dispositivo,
UI, secretos locales, confirmación irreversible, comprobante, recon y updates).

**Estado real hoy:** la infraestructura está endurecida (arranque seguro en producción, CORS por
allowlist, tokens del panel solo en memoria, caídas persistidas en SQLite migración 20, guarda de
saldo en anuncios `SELL`, verificación de metadatos firmados con ECDSA P-256, consumidor de colas
`queue_worker.py` en el agente) y **ya desplegada** en Oracle Cloud Free Tier por IP pública
(`129.80.85.177`, migración 20, health OK), con migración posterior en un comando a dominio +
HTTPS (`switch-domain.sh`). Hay **129.01175551 USDT** libres en Spot; el borrador de 10 USDT sigue
sin publicar a la espera de decidir si la primera venta se opera desde el demo local o desde Oracle.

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

- Node.js ≥ 22.18 (compatible con Node 22 LTS en Ubuntu 24.04 OCI y Node 24), TypeScript ejecutado
  con `--experimental-strip-types` (sin build).
- `node:sqlite` como base; `ws` para WebSocket; `zod` para validación estricta.
- Sin framework HTTP: router propio en `http.ts` y módulos `*-http.ts`, con capa centralizada de
  seguridad HTTP/CORS en `http-security.ts`.
- Panel SPA embebido en `panel.html`; no requiere build ni dependencias de front.

### 4.2 Mapa de módulos

| Módulo | Responsabilidad |
|---|---|
| `config.ts` | env tipado, defaults, `validateProductionConfig` / `assertProductionConfig` (fail-closed en prod) |
| `http-security.ts` | CORS estricto por allowlist (`CORS_ORIGINS`, sin `*`), `PUT`/`PATCH`, cabeceras `nosniff` y `no-referrer` |
| `signing-keys.ts` | generación y verificación ECDSA P-256 (`prime256v1`) para órdenes y updates (`scripts/gen-signing-keys.ts`) |
| `db.ts` | apertura SQLite, 20 migraciones (`business_offline_state`), helpers `one/all/run/tx`, auditoría, ids, ISO |
| `amount.ts` | parseo/normalización de montos por moneda |
| `totp.ts` | TOTP RFC 6238 para 2FA de usuario y umbrales |
| `protocol.ts` | eventos, esquemas zod estrictos, tipos de payload |
| `auth.ts` | usuarios, sesiones, tokens de agente, refresh, OAuth desktop PKCE |
| `mail.ts` | entrega de códigos por email en dev (`EMAIL_CODE_FILE`) |
| `rate-limit.ts` | ventanas en memoria por email/IP |
| `credits.ts` | saldo, cargo, devolución, ledger |
| `rails.ts` | catálogo de bancos, rieles, recetas BDV y `buildSteps` |
| `orchestrator.ts` | órdenes, ejecuciones, cola por cuenta, dispatch, firma `orderSignature`+`orderMeta`, caídas persistentes |
| `ws.ts` | handshake de agente, whitelist estricta, hub de conexiones, recon a disco |
| `http.ts` | auth, tokens, OAuth, panel admin, banco demo, soporte, updates, health |
| `updates.ts` | publicación/firma ECDSA P-256 de manifiestos y resolución segura de artefactos |
| `demo-bank.ts` | banco web de prueba para el riel `DEMO_WEBBANK` |
| `binance.ts` | cuentas, cifrado de claves, permisos, poller P2P, saldo Spot+Funding (`getAvailableAssetBalance`), métricas |
| `binance-http.ts` | endpoints `/api/v1/binance-accounts/*`, setup y dashboard |
| `p2p-payments.ts` | integraciones método→cuenta/riel, límites, pausas, pago manual y auto pago |
| `p2p-http.ts` | endpoints de integraciones, límites, pausas, retenidos, stats y pago |
| `chat.ts` | hilos, mensajes, outbox con reintentos, transporte `local`/`http`/`agent` |
| `chat-http.ts` | endpoints de chats, acciones de orden y cola del agente |
| `order-actions.ts` | `mark-as-paid`, `release-asset`, `cancel`; verificación y cola |
| `ads.ts` | anuncios, guarda de inventario `validateSellInventory`, referencias de precio, reprecio y cola |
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
| `panel.html` | SPA del panel en `/app` y `/panel` (tokens estrictamente en memoria, sin `localStorage`) |
| `security.test.ts` | pruebas unitarias (`node:test`) de config prod, CORS, saldo SELL, caídas persistentes y firmas P-256 |
| `index.ts` | `assertProductionConfig`, bootstrap, bind `HOST:PORT`, seed demo, poller, cierre ordenado (`adsService.stop()`) |

### 4.3 Modelo de datos

39 tablas en SQLite (migración **20**). Agrupadas por función:

**Identidad y negocio**

```text
users, businesses, accounts, sessions, device_tokens, devices,
desktop_codes, pending_2fa, email_codes, payment_email_codes
```

**Órdenes y ejecución**

```text
orders, executions, steps, credit_ledger, audit, business_offline_state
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

- `business_offline_state` (migración 20) persiste `offline_since` en SQLite para que un reinicio
  del servidor durante una caída del agente no pierda el conteo y siga exigiendo
  `queue.confirm_required`.
- Las claves Binance se guardan cifradas (`api_key_enc`, `api_secret_enc`) con AES-256-GCM.
- La clave maestra sale de `BINANCE_MASTER_KEY` o de `binance-master.key` junto a la DB.
- El panel nunca recibe las claves de vuelta.
- La DB del demo no se versiona.

### 4.4 Autenticación, sesiones y endurecimiento HTTP

- Login con email/clave, 2FA opcional por TOTP y códigos por email.
- Access token + refresh token; refresh serializado para evitar carreras que borren el token.
- Tokens de agente por dispositivo; refresh y logout.
- OAuth desktop PKCE para autorizar el agente desde el navegador.
- Roles: `owner`, `admin`, `operator`; cuotas por plan.
- Rate limiting por email/IP en memoria (suficiente para una instancia).
- **Guardas de producción (`assertProductionConfig`)**: si `NODE_ENV=production` (o `STRICT_PROD=1`),
  el servidor se niega a arrancar si `ADMIN_TOKEN` falta, es default o tiene `< 24` caracteres, o si
  están activos `DEV_2FA_CODE`, `DEV_EMAIL_CODE`, `SEED_DEMO=1` o `BILLING_AUTO_APPROVE=1`.
- **CORS estricto (`http-security.ts`)**: sin comodín `*`; solo refleja orígenes en `PANEL_URL` y
  `CORS_ORIGINS` (más loopback en dev), habilita `GET, POST, PUT, PATCH, DELETE, OPTIONS` y envía
  `x-content-type-options: nosniff` y `referrer-policy: no-referrer`.
- **Tokens del panel solo en memoria**: `panel.html` no lee ni escribe `s5.panel.token` ni
  `s5.panel.adminToken` en `localStorage` (limpia cualquier clave heredada al cargar).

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
- **Guarda de saldo `SELL` (implementada)**: antes de publicar un anuncio de venta vía Agent SAPI,
  `ads.ts` (`validateSellInventory`) consulta `getAvailableAssetBalance` en `binance.ts` (Spot
  `/api/v3/account` + Funding `/sapi/v1/asset/get-funding-asset`) y falla cerrado con HTTP 422
  `AD_INSUFFICIENT_BALANCE` si no alcanza el saldo disponible (solo se puede saltar en pruebas con
  `SKIP_BALANCE_CHECK=1`).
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
- **Consumidor en el agente (`queue_worker.py`)**: implementado con `AgentQueueWorker` +
  `QueueHandlers` (opt-in vía `SILVER_ENABLE_QUEUE_CONSUMER=1`, polling cada `SILVER_QUEUE_POLL_S`).
  Falla cerrado si no hay handler registrado para chat/órdenes/anuncios (pendiente conectar los
  handlers concretos de Playwright sobre Binance web si se quiere automatizar chat/marcar pagado).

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

### 4.14 Recon, firmas criptográficas ECDSA P-256 y updates

**Recon (crear recetas bancarias nuevas sin la app original)**

- **Android (`recon.py`)**: el operador paga a mano en el teléfono por ADB mientras el agente
  captura árboles XML deduplicados (limpiando `EditText` para nunca guardar claves) + screenshots.
- **Web (`recon_web.py`)**: abre Chrome aislado, graba HTML por frame y selectores de acción sin
  valores tipeados, y borra el perfil al terminar.
- El agente sube lotes por `recon.capture` / `recon.screenshot` y el panel los expone en **Recon**
  (`/api/v1/recon/sessions`). Con esa captura se construye la receta en `goat7/server/src/rails.ts`.

**Firmas criptográficas ECDSA P-256 (`SECP256R1` + `SHA-256`, DER base64)**

El sistema usa **dos pares independientes** de claves ECDSA P-256 generados automáticamente por
`provision-keys.sh` (o `scripts/gen-signing-keys.ts`) en el servidor:

1. **Firma de órdenes (`ORDER_SIGNING_KEY` → `SILVER_ORDER_PUBKEY` + `SILVER_ORDER_ENFORCE=1`)**:
   `orchestrator.ts` firma la cadena canónica
   `v1|externalId|amount|currency|destinationAccount|destinationBankCode|executionRail|signedAt`
   y adjunta `orderSignature` + `orderMeta` en cada `step.execute` de confirm. `order_signature.py`
   valida la firma P-256, la vigencia (`MAX_AGE_S`) y cruza `canonical` contra `orderMeta`
   (`canonical_mismatch` si difiere). Acepta PEM directo o PEM en base64 de una sola línea.
2. **Firma de actualizaciones (`UPDATE_SIGNING_KEY` → `UPDATE_PUBLIC_KEY` / `SILVER_UPDATE_PUBKEY`)**:
   `POST /admin/updates/sign` calcula SHA-256/tamaño del artefacto en `UPDATE_DIR/artifacts/`,
   genera `latest.json` y firma los bytes exactos en `latest.json.sig`. `updater.py` verifica
   firma P-256, hash y anti-downgrade antes de descargar o intercambiar ejecutables.

Las claves privadas viven solo en `/etc/goat7/micro.env` (`chmod 640`). Las **claves públicas** y
URLs se exportan automáticamente a `/etc/goat7/agent-keys.ps1` y `/etc/goat7/agent-keys.env` para
cargar en el PC Windows del agente.

### 4.15 Panel

- SPA sin build en `panel.html`; se sirve en `/app` y `/panel` (`/` redirige a `/app`).
- **Sesión solo en memoria JS**: no persiste `s5.panel.token` ni `s5.panel.adminToken` en
  `localStorage` (limpia cualquier valor heredado al arrancar).
- Login, 2FA, dashboard, órdenes, anuncios, cuentas bancarias, Binance, chats, equipo, KYC,
  suscripción, recon, admin, ajustes.
- Polling; no Socket.IO.
- Botones con feedback visible; los bancos muestran solo apps instaladas en el teléfono.
- Formulario de anuncio con monto total, rango, precio, margen, reprecio y “Publicar ahora”.

### 4.16 Agente

**Stack:** Python ≥ 3.11, PySide6, websockets, uiautomator2, adbutils, Playwright, keyring,
cryptography, pyotp, Pillow.

**Transporte, colas y sesión**

- `ws_client.py`: handshake, reconexión con backoff, ping/pong, cola de salida.
- `queue_worker.py`: `AgentQueueWorker` + `QueueHandlers` (opt-in `SILVER_ENABLE_QUEUE_CONSUMER=1`)
  para consumir `/api/v1/agent/chat/pending`, `/order-actions/pending` y `/ad-actions/pending`.
- `auth.py`: login, 2FA, tokens, refresh, OAuth desktop PKCE.
- `protocol.py`: nombres de eventos y constructores.
- `outbox.py`: `step.result` sin conexión se guarda y se reenvía.
- `state.py`: `installId` persistente y escritura JSON atómica.

**Android**

- `devices.py`: adb, BlueStacks, `android_id` como fingerprint, paquetes instalados.
- `driver.py`: uiautomator2 (taps, textos, EditText/hints, swipe, capturas).
- `executor.py`: primitivas, capturas gzip+base64, timings, scrub de secretos.
- `stepped.py`: login/confirm, guarda de no-reenvío, comprobante, 2FA, SMS, reintentos,
  verificación de `orderSignature` + `orderMeta`.
- `twofa_entry.py`, `order_signature.py` (ECDSA P-256, PEM o base64 PEM, cross-check `orderMeta`).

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
  recon, log, ciclo de vida opcional de `AgentQueueWorker`).
- `app.py`: bootstrap, logging rotativo, cierre ordenado.
- `support_link.py`, `amount.py`, `field_normalize.py`, `sent_guard.py`, `updater.py`.

**Guardas**

1. Secretos solo en keyring.
2. Guarda fsynced antes del tap.
3. `dryRun` corta antes de mutar.
4. `abortIfPresent` antes de la guarda.
5. `requireReceiptId` falla cerrado.
6. Orden firmada ECDSA P-256 + `orderMeta` si `SILVER_ORDER_ENFORCE=1`.
7. Updates firmados ECDSA P-256 + SHA-256 + anti-downgrade.
8. Sin teléfono/Chrome/credencial: falla cerrado.
9. Cola retenida no se ejecuta sin confirmación (persistida en SQLite tras reinicios).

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
| `NODE_ENV` | `development` | `production` activa `assertProductionConfig` (bloquea defaults inseguros) |
| `STRICT_PROD` | `0` | `1` fuerza validaciones de producción aunque `NODE_ENV` no sea `production` |
| `HOST` | `127.0.0.1` | interfaz de escucha HTTP/WS (siempre `127.0.0.1` detrás de Caddy) |
| `PORT` | `8787` | puerto HTTP/WS |
| `PANEL_URL` | `http://127.0.0.1:8787` | URL pública del panel (incluida en allowlist CORS y links de update) |
| `CORS_ORIGINS` | vacío | lista separada por comas de orígenes extra permitidos en CORS (nunca `*`) |
| `DB_PATH` | `./data/goat7.db` | SQLite |
| `ADMIN_TOKEN` | `dev-admin-token` | admin; obligatorio `>= 24` chars aleatorios en producción |
| `LOG_LEVEL` | `info` | log |
| `SEED_DEMO` | `0` | crea demo (prohibido en producción) |
| `DEV_2FA_CODE` | vacío | código fijo de demo (prohibido en producción) |
| `DEV_EMAIL_CODE` | vacío | código fijo de demo (prohibido en producción) |
| `ACCESS_TTL_MIN` | `60` | access token |
| `REFRESH_TTL_DAYS` | `30` | refresh token |
| `STEP_TIMEOUT_MS` | `120000` | timeout de step |
| `OFFLINE_THRESHOLD_MS` | `30000` | agente offline |
| `QUEUE_HOLD_TTL_MS` | `900000` | retención |
| `BUSY_RETRY_MS` | `5000` | reintento ocupado |
| `BUSY_RETRY_MAX` | `60` | máximo |
| `MIN_AGENT_VERSION` | vacío | gate de versión |
| `BINANCE_BASE_URL` | `https://api.binance.com` | API |
| `BINANCE_MASTER_KEY` | vacío | clave AES-256-GCM (32 bytes base64) |
| `BINANCE_POLL_MS` | `30000` | poller |
| `BINANCE_RECV_WINDOW` | `5000` | firma |
| `BINANCE_AGENT_SAPI` | `0` | `1` habilita anuncios directos sin puente |
| `SKIP_BALANCE_CHECK` | `0` | `1` omite la guarda de saldo en anuncios `SELL` (solo pruebas) |
| `EGRESS_IP` | vacío | IP de salida fija (ej. `129.80.85.177` en Oracle) |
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
| `BILLING_AUTO_APPROVE` | `0` | aprobar pagos (prohibido en producción) |
| `KYC_DIR` | `./data/kyc` | archivos |
| `KYC_MAX_BYTES` | `3000000` | límite |
| `RECON_DIR` | `./data/recon` | recon |
| `UPDATE_DIR` | `./data/updates` | updates |
| `UPDATE_SIGNING_KEY` | vacío | clave privada ECDSA P-256 (PEM o base64) para updates |
| `UPDATE_PUBLIC_KEY` | vacío | clave pública ECDSA P-256 (base64) de updates |
| `ORDER_SIGNING_KEY` | vacío | clave privada ECDSA P-256 (PEM o base64) para órdenes |
| `EMAIL_PROVIDER` | vacío | `resend` o `webhook` |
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
| `SILVER_WS_URL` | URL del WS (`ws://<IP>/device-agent` o `wss://<DOMINIO>/device-agent`) |
| `SILVER_PANEL_URL` | URL del panel para soporte/autorización |
| `SILVER_HOME` | carpeta de estado local y guarda de envíos |
| `SILVER_ADB` | ruta de `adb` |
| `SILVER_AGENT_VERSION` | versión anunciada |
| `SILVER_BUILD_SHA` | build anunciado |
| `SILVER_BUILT_AT` | fecha de build |
| `SILVER_AGENT_OS` | SO |
| `SILVER_ORDER_ENFORCE` | `1` exige orden firmada ECDSA P-256 + `orderMeta` |
| `SILVER_ORDER_PUBKEY` | clave pública P-256 de órdenes (PEM o base64 de una sola línea) |
| `SILVER_ORDER_MAX_AGE_S` | edad máxima de la firma (default `300` s) |
| `SILVER_RECON_*` | límites de recon |
| `SILVER_UPDATE_URL` | manifiesto (`<PANEL_URL>/updates/latest.json`) |
| `SILVER_UPDATE_PUBKEY` | clave pública P-256 de updates (PEM o base64) |
| `SILVER_UPDATE_INTERVAL_S` | intervalo de consulta (default `21600` s) |
| `SILVER_ENABLE_QUEUE_CONSUMER` | `1` activa `AgentQueueWorker` (chat/órdenes/anuncios) |
| `SILVER_QUEUE_POLL_S` | intervalo de polling de colas del agente (default `15` s) |

---

## 7. Estado actual del demo

Fecha de corte: **2026-12-01 21:05 UTC**.

### 7.1 Servicios

```text
Local       http://127.0.0.1:8787/panel  (también /app)
Usuario     demo@goat7.local / demo1234
2FA demo    000000
DB local    goat7/data/demo/goat7.db
Health      ok, migración 20, devicesOnline 0
Oracle      http://129.80.85.177/app  (health ok, migración 20)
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

Saldo al último chequeo (2026-12-01 21:05 UTC):

```text
Spot USDT     129.01175551
Funding USDT  0
```

Alcanza para publicar la venta de 10 USDT y dejar margen. La guarda de saldo se evalúa al publicar.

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
- El agente está detenido ahora (se cerró al terminar la sesión). Al arrancarlo usa
  `~\GOAT7-Clone`, el refresh token migrado y las credenciales BDV visibles en el llavero
  (`GOAT7-Credenciales-Device`). Anunciará 0 teléfonos hasta conectar el USB.
- Para la venta de mañana el teléfono no es obligatorio; para compras y automatización bancaria, sí.

### 7.7 Mensajes y chat

- 8 plantillas creadas y habilitadas.
- `CHAT_BRIDGE_URL`/`CHAT_BRIDGE_TOKEN` vacíos.
- `queue_worker.py` drena colas si `SILVER_ENABLE_QUEUE_CONSUMER=1`, pero todavía no tiene
  handlers concretos: falla cerrado y no envía chat ni pulsa Marcar pagado/Liberar.
- Resultado: los mensajes automáticos y las acciones manuales quedan en cola; se hacen a mano
  desde Binance.

### 7.8 KYC, billing y otros

- KYC: sin envíos.
- Stripe/Binance Pay: sin credenciales.
- Email/WhatsApp: sin proveedor; códigos solo por archivo de dev.
- Updates: sin claves configuradas.
- Plan: Básico (prueba).

### 7.9 Correcciones recientes (2026-12-01 — Endurecimiento + Oracle Free Tier)

- **Arranque fail-closed en producción** (`config.ts`, `index.ts`): rechaza boot en producción si
  falta `ADMIN_TOKEN` fuerte (`>=24` chars) o si quedan activos `DEV_2FA_CODE`, `DEV_EMAIL_CODE`,
  `SEED_DEMO=1` o `BILLING_AUTO_APPROVE=1`; `HOST` configurable (default `127.0.0.1`) y
  `adsService.stop()` en cierre ordenado.
- **CORS estricto sin comodín `*`** (`http-security.ts`): allowlist centralizada con soporte de
  `PUT`/`PATCH` y cabeceras `nosniff` + `no-referrer` aplicada a todos los routers HTTP.
- **Tokens del panel solo en memoria** (`panel.html`): eliminado el uso de `localStorage` para
  `s5.panel.token` y `s5.panel.adminToken`.
- **Estado de caída persistente** (migración **20**, tabla `business_offline_state`): un reinicio
  del micro durante una caída del agente mantiene `offline_since` y sigue exigiendo
  `queue.confirm_required`.
- **Guarda de saldo `SELL`** (`binance.ts`, `ads.ts`): verifica saldo disponible Spot + Funding
  antes de publicar anuncios de venta (`AD_INSUFFICIENT_BALANCE`).
- **Firmas ECDSA P-256 completas** (`signing-keys.ts`, `scripts/gen-signing-keys.ts`,
  `orchestrator.ts`, `order_signature.py`): dos pares P-256 independientes (órdenes y updates),
  cross-check de `orderMeta` en `verify_order`, soporte de PEM base64 de una sola línea y
  exportación automática de claves públicas en `/etc/goat7/agent-keys.ps1`.
- **Consumidor de colas en el agente** (`queue_worker.py`): infraestructura lista y probada
  (`SILVER_ENABLE_QUEUE_CONSUMER=1`) fallando cerrado hasta conectar handlers concretos.
- **Suite Oracle Cloud Free Tier** (`goat7/deploy/oracle/`): adaptada a la instancia real del
  operador (Ubuntu 24.04.4 LTS x86_64, 954 MiB RAM + 1.5 GiB swap/zram, Tailscale `ts-input`,
  puerto `25565`, `iptables` dinámico antes de `REJECT`, modo IP inicial sin HSTS y migración a
  dominio HTTPS con `switch-domain.sh` + actualización en 1 comando con `update-oracle.sh`).
- **Correcciones previas conservadas**: `adb` con `CREATE_NO_WINDOW`, refresh serializado,
  `publishNow`/`draft`, reprecio ignorando borradores, `priceCeiling`, llavero `GOAT7-*`.

---

## 8. Lo que falta

### 8.1 P0 — despliegue inicial y primera operación real

| # | Falta | Por qué | Próximo paso |
|---|---|---|---|
| 1 | ~~Abrir TCP 80/443 y ejecutar `setup-oracle.sh`~~ **hecho** | servidor, Caddy, backups y claves P-256 vivos en `129.80.85.177` (migración 20) | verificar tras reinicios y revisar `journalctl -u goat7` |
| 2 | Confirmar IP reservada + whitelist `129.80.85.177` en Binance | sin IP fija whitelisted Binance devuelve `-2015` | OCI Reserved Public IP + Binance API Key (lectura+Spot, sin retiros) |
| 3 | Copiar `/etc/goat7/agent-keys.ps1` al PC Windows y conectar teléfono | habilita `SILVER_ORDER_ENFORCE=1` y verificación de updates | `. .\agent-keys.ps1` → `python -m goat7_agent` + USB/ADB |
| 4 | ~~Saldo Spot ≥ 12 USDT~~ **hecho** (129.01175551) y publicar primer anuncio real | valida Agent SAPI de escritura + guarda de saldo | conectar la key en Oracle y `POST /api/v1/ads/:id/publish` |
| 5 | Contraparte real para venta de prueba | valida ciclo `TRADING → PAID → COMPLETED` | prueba real controlada con tercero |
| 6 | Asignar dominio + HTTPS antes de operar volumen real | cifra credenciales/sesiones y habilita `wss://` | registro `A` → `sudo /opt/goat7/deploy/oracle/switch-domain.sh <dominio>` |

### 8.2 P1 — para automatización completa y operación diaria

| # | Falta | Detalle |
|---|---|---|
| 7 | Handlers concretos de Playwright para `queue_worker.py` | el worker ya drena colas; falta conectar automatización Chrome sobre Binance web para enviar chat y pulsar «Marcar pagado» / «Liberar» sin intervención manual |
| 8 | Recetas de bancos adicionales (Mercantil, Banesco, Bancamiga, etc.) | solo BDV está validado; capturar con `recon.py` / `recon_web.py` (sin depender de la app original) y declarar en `rails.ts` |
| 9 | Límites de la integración | definir tope por orden, diario y semanal en `bank_limits` antes de activar `auto_pay=1` |
| 10 | Proveedor de email real | configurar `EMAIL_PROVIDER=resend` (o `webhook`) en `/etc/goat7/micro.env` para 2FA/recuperación fuera de `email-codes.log` |
| 11 | Empaquetado `.exe` firmado del agente | PyInstaller + firma con `POST /admin/updates/sign` usando el par P-256 ya provisionado |
| 12 | Billing real *(solo si se comercializa a terceros)* | configurar `STRIPE_SECRET_KEY`/`STRIPE_WEBHOOK_SECRET` o Binance Pay |
| 13 | Simulacro de restore de backup | probar `scripts/backup.ts --restore` sobre una copia fuera del servidor |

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

### 10.5 Despliegue en Oracle Cloud Free Tier (runbook completo)

#### Perfil diagnosticado de la instancia OCI del operador
- **SO / Kernel**: Ubuntu `24.04.4 LTS (Noble Numbat)`, `x86_64` (`VM.Standard.E2.1.Micro`, 2 vCPUs).
- **Memoria y disco**: `954 MiB` RAM + `1.5 GiB` swap ya configurados (`/swapfile` 1024M + `/dev/zram0` 477M), `39 GB` libres en `/`.
- **Red y convivencia**: IP pública `129.80.85.177`, **Tailscale** activo (`ts-input` en línea 1 de `iptables`), puerto `25565` activo, regla `REJECT` en la última línea de `INPUT`, sin `ufw`/`firewalld`.
- **Puertos libres**: `80`, `443`, `8787` disponibles.

#### Inventario de `goat7/deploy/oracle/`
| Archivo | Función |
|---|---|
| `setup-oracle.sh` | Instalador completo (modo IP sin dominio por defecto, o HTTPS con `DOMAIN=...`). Instala Node 22 LTS + Caddy, respeta swap/zram existente, inserta `TCP/80` y `TCP/443` dinámicamente **antes** de `REJECT` en `iptables` sin tocar Tailscale/`22`/`25565`, genera secretos y claves P-256, habilita `goat7.service` + `goat7-backup.timer` y valida `/health`. |
| `provision-keys.sh` | Genera/rota ambos pares independientes ECDSA P-256 (`ORDER_SIGNING_KEY` y `UPDATE_SIGNING_KEY`/`UPDATE_PUBLIC_KEY`) en `/etc/goat7/micro.env` y exporta **solo claves públicas** en `/etc/goat7/agent-keys.ps1` y `/etc/goat7/agent-keys.env`. |
| `switch-domain.sh` | Migra de modo IP (HTTP) a dominio propio con HTTPS automático + HSTS en Caddy, valida DNS `A`, actualiza `PANEL_URL`/`CORS_ORIGINS` y sincroniza `agent-keys.ps1` sin tocar DB ni secretos. |
| `update-oracle.sh` | Actualiza el servidor en 1 comando: dispara backup preventivo de SQLite, hace `git pull`, sincroniza `/opt/goat7/server`, corre `npm install --omit=dev` con `--max-old-space-size=256`, reinicia `goat7.service` y verifica `/health`. |
| `Caddyfile.ip` / `Caddyfile` | Proxy inverso en `:80` **sin HSTS** (modo IP) y proxy HTTPS automático con HSTS (modo dominio), ambos con WebSocket largo (`1h`) en `/device-agent*` hacia `127.0.0.1:8787`. |
| `goat7.service` | Unidad systemd endurecida (`ProtectSystem=strict`, `NoNewPrivileges=true`, `NODE_OPTIONS=--max-old-space-size=256`, `MemoryHigh=320M`, `MemoryMax=448M`). |
| `goat7-backup.service` / `.timer` | Backup diario consistente (`VACUUM INTO` + `integrity_check` + SHA-256, retiene 14 copias en `/var/backups/goat7`). |

#### Paso 1 — Reglas de red en Oracle Cloud Console
En **Networking → VCN → Subnet → Security Lists → Default Security List → Add Ingress Rules**:
- Abrir **TCP 80** desde `0.0.0.0/0` y **TCP 443** desde `0.0.0.0/0`.
- **No abrir el puerto `8787`** (escucha solo en `127.0.0.1:8787` detrás de Caddy).
- Verificar que `129.80.85.177` esté como **Reserved Public IP** para que nunca cambie en Binance.

#### Paso 2 — Instalación inicial (sin dominio, por IP)
```bash
git clone https://github.com/almagomen/goat7.git
cd goat7
sudo chmod +x goat7/deploy/oracle/*.sh
sudo ./goat7/deploy/oracle/setup-oracle.sh
```
Resultado:
- Panel web: `http://129.80.85.177/app` (primera cuenta en `http://129.80.85.177/register`).
- Health check: `curl -s http://129.80.85.177/health` (`"ok":true`, `"migration":20`).
- WebSocket del agente: `ws://129.80.85.177/device-agent`.
- Secretos privados en `/etc/goat7/micro.env` (respaldar offline `ADMIN_TOKEN`, `BINANCE_MASTER_KEY`, `ORDER_SIGNING_KEY` y `UPDATE_SIGNING_KEY`).
- Claves públicas del agente en `/etc/goat7/agent-keys.ps1` (copiar a Windows y ejecutar `. .\agent-keys.ps1` antes de `python -m goat7_agent`).

#### Paso 3 — Actualizaciones futuras, dominio HTTPS y rotación de claves
```bash
# Actualizar servidor tras cambios de código (con backup SQLite previo automático)
sudo /opt/goat7/deploy/oracle/update-oracle.sh ~/goat7

# Asignar dominio más adelante (apuntando registro DNS A -> 129.80.85.177)
sudo /opt/goat7/deploy/oracle/switch-domain.sh panel.tudominio.com

# Rotar ambos pares ECDSA P-256 (luego volver a copiar /etc/goat7/agent-keys.ps1 al agente)
sudo /opt/goat7/deploy/oracle/provision-keys.sh --rotate

# Backup manual y restore (deteniendo primero el servicio para restore)
sudo systemctl start goat7-backup.service
sudo systemctl stop goat7
sudo -u goat7 NODE_OPTIONS="--max-old-space-size=192" \
  node --experimental-strip-types /opt/goat7/server/scripts/backup.ts --restore /var/backups/goat7/goat7-<fecha>
sudo systemctl start goat7
```

---

## 11. Convenciones para LLMs y contribuyentes

### 11.1 Dónde tocar

| Querés cambiar | Archivo |
|---|---|
| orden, cola, firma de orden, steps | `goat7/server/src/orchestrator.ts`, `rails.ts` |
| seguridad HTTP, CORS, cabeceras | `goat7/server/src/http-security.ts`, `config.ts` |
| claves ECDSA P-256 (órdenes/updates) | `goat7/server/src/signing-keys.ts`, `scripts/gen-signing-keys.ts` |
| pago P2P | `p2p-payments.ts`, `p2p-http.ts` |
| anuncios y guarda de saldo SELL | `ads.ts`, `ads-http.ts`, `binance.ts` |
| Binance | `binance.ts`, `binance-http.ts` |
| chat/acciones | `chat.ts`, `order-actions.ts`, `chat-http.ts` |
| panel | `panel.html` |
| agente Android y firma de órdenes | `driver.py`, `executor.py`, `stepped.py`, `order_signature.py` |
| agente web | `browser_driver.py`, `web_runner.py` |
| consumidor HTTP de colas del agente | `queue_worker.py`, `ui.py`, `config.py` |
| recon (nuevos bancos) | `recon.py`, `recon_web.py`, `recon_rieles.py` |
| updates | `updates.ts`, `updater.py` |
| auth/2FA | `auth.ts`, `team.ts`, `totp.ts` |
| KYC/avisos | `account.ts`, `delivery.ts` |
| despliegue Oracle Free Tier | `goat7/deploy/oracle/*.sh`, `Caddyfile*`, `goat7*.service` |

### 11.2 Invariantes

- Un pago activo por cuenta.
- Idempotencia por `(account_id, order_number)` en órdenes y por clave en outbox/acciones.
- Guarda antes del tap; nunca al revés.
- `dryRun` no muta.
- Falla cerrado si falta dispositivo, credencial, comprobante, firma exigida o estado claro.
- No reintentar a ciegas un envío irreversible.
- No publicar un anuncio `SELL` sin saldo disponible (guarda activa `AD_INSUFFICIENT_BALANCE`).
- No usar CORS `*` ni guardar tokens del panel en `localStorage`.
- No borrar tokens de refresh si el guardado no coincide con el que falló.
- No tocar `SILVER_*`, `com.silver5.fakebank` ni `web.silver5.local`.
- No meter secretos ni claves privadas en el repo.

### 11.3 Pruebas

Verificación rápida obligatoria tras cualquier cambio:

```bash
npm --prefix goat7/server run typecheck
npx --yes tsx --test goat7/server/src/security.test.ts
python3 -m compileall -q goat7/agent/goat7_agent
python3 goat7/agent/scripts/security_test.py
bash -n goat7/deploy/oracle/*.sh
```

E2E disponibles (requieren servidor en `8799` y DB temporal):

```text
goat7/server/src/security.test.ts      (unitarias: prod config, CORS, saldo SELL, outage SQLite, P-256)
goat7/agent/scripts/security_test.py   (unitarias: base64 PEM, canonical_mismatch, queue_worker)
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

No correr E2E contra el servidor de producción ni contra el demo de `8787`. Usar `PORT=8799`,
`DB_PATH` temporal y `EMAIL_CODE_COOLDOWN_SEC=1`.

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
| 2026-11-30 | `BINANCE_AGENT_SAPI=1` | anuncios directos sin puente |
| 2026-12-01 | Anuncio en borrador + guarda de saldo `SELL` | no publicar sin inventario disponible |
| 2026-12-01 | Reprecio ignora borradores | evitar publish accidental |
| 2026-12-01 | `publishNow` default true en API | compatibilidad; el panel manda checkbox |
| 2026-12-01 | GOAT7 como nombre de producto | binario y vendor quedan como referencia |
| 2026-12-01 | Node `>= 22.18` LTS + límite heap 256 MB | compatibilidad y estabilidad en OCI Free Tier 1 GB RAM |
| 2026-12-01 | CORS allowlist + tokens solo en memoria | eliminar riesgo de fuga de sesión por XSS o orígenes ajenos |
| 2026-12-01 | Dos pares ECDSA P-256 separados (órdenes/updates) | contrato compartido servidor↔agente con rotación independiente |
| 2026-12-01 | Despliegue OCI IP-first (`Caddyfile.ip` sin HSTS) → `switch-domain.sh` | operar de inmediato en `129.80.85.177` y pasar a HTTPS en 1 comando |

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
- **Puente:** servicio externo o handler Playwright para chat y acciones de orden; opcional.
- **Retenido:** ejecución que no se corre hasta confirmación del operador.
- **DeviceBusy:** teléfono ocupado; se reencola sin quemar el pago.
- **Recon:** captura de pantallas/HTML propia del agente para crear recetas bancarias sin la app original.
- **KYC:** verificación de identidad por niveles.
- **Entitlement:** límite/capacidad habilitada por el plan.

---

## 13. Anexos de referencia (opcionales)

Toda la información necesaria para operar, desplegar y desarrollar está unificada en este archivo
(`GOAT7.md`). Los siguientes anexos se conservan solo como archivo histórico/referencia técnica:

- `SPEC.md` — contrato byte a byte recuperado del binario original.
- `SPEC-PANEL.md` y `goat7/docs/CAPTURA-PANEL-VENDOR.md` — captura histórica del panel del vendor.
- `goat7/docs/MANUAL.md` — manual de operación paso a paso para operador final.
- `goat7/tools/fakebank/README.md` — compilación del APK de banco de prueba.

---

**Fin del documento.** `GOAT7.md` es la única fuente de verdad del repositorio. Si algo acá no
coincide con el código, gana el código; corregí este archivo en el mismo cambio.
