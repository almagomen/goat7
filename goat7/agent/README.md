# GOAT7 · agente de escritorio (clon)

Última milla del sistema: descubre teléfonos por adb, resuelve secretos **en esta máquina**, ejecuta
los `step.execute` que manda el micro (login / confirm / primitivas), maneja el carril web con Chrome
y graba recon de bancos nuevos. No decide bancos ni montos: eso viene declarado por el servidor.

`SPEC.md` (raíz del workspace) es la fuente de verdad del contrato recuperado del `.exe` original.
Este árbol es la implementación clon; el binario original no se toca.

---

## Arranque

Requisitos: Python 3.11+, Google Chrome instalado, `adb` en el PATH (o `SILVER_ADB`), y el micro clon
corriendo (Node 24).

```powershell
cd goat7\agent
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
python -m goat7_agent
```

Con el paquete instalado (`pip install -e .`) queda el comando `goat7-agent`.

Micro de prueba:

```powershell
cd goat7\server
npm install
$env:SEED_DEMO="1"
npm start
# demo@goat7.local / demo1234
```

Por defecto el agente apunta a `ws://127.0.0.1:8787/device-agent`. El panel se deriva del WS
(`browser.` → `app.`), o se fija con `SILVER_PANEL_URL`.

---

## Variables de entorno

| Variable | Default | Para qué |
|---|---|---|
| `SILVER_HOME` | `~/GOAT7-Clone` | Estado local: `install.json`, logs, perfiles Chrome, recon, guarda de envíos |
| `SILVER_WS_URL` | `ws://127.0.0.1:8787/device-agent` | Endpoint del micro |
| `SILVER_PANEL_URL` | derivada del WS | Panel para login, OAuth y soporte |
| `SILVER_AGENT_VERSION` | `v0.1.0-clone` | `x-agent-version` |
| `SILVER_BUILD_SHA` | `dev` | `x-agent-build-sha` |
| `SILVER_BUILT_AT` | fijo | `x-agent-built-at` |
| `SILVER_AGENT_OS` | `win32` | `x-agent-os` |
| `SILVER_ADB` / `ADB` | autodetecta | Ruta al binario de adb |
| `SILVER_ORDER_PUBKEY` | vacío | Clave pública PEM para firmar órdenes |
| `SILVER_ORDER_ENFORCE` | `0` | `1` rechaza confirm sin firma válida |
| `SILVER_UPDATE_URL` | panel + `/updates/latest.json` | Manifiesto firmado de updates |
| `SILVER_UPDATE_PUBKEY` | vacío | PEM/base64 de la clave pública del updater; sin ella no se consulta |
| `SILVER_UPDATE_INTERVAL_S` | `21600` | Cada cuánto se consulta el updater |

`--ws-url`, `--panel-url`, `--home` y `--verbose` pisan lo anterior al arrancar.

---

## Mapa de módulos

**Transporte y sesión**

- `ws_client.py` — handshake con headers `x-agent-*`, reconexión con backoff, ping/pong, cola de
  salida y despacho de eventos al handler.
- `auth.py` — login por clave, 2FA, tokens de agente, refresh, OAuth desktop RFC 8252 + PKCE S256
  con callback loopback.
- `protocol.py` — nombres de eventos y constructores de payload. Un solo lugar para el contrato.
- `outbox.py` — `step.result` sin conexión se guarda y se reenvía al reconectar.
- `state.py` — `installId` persistente y escritura JSON atómica.

**Ejecución Android**

- `devices.py` — `DeviceScanner`: adb, BlueStacks, `android_id` como fingerprint, paquetes de banco
  instalados, `recon_target()` para elegir en qué teléfono grabar.
- `driver.py` — `DeviceDriver` sobre uiautomator2: taps, textos, EditText/hints, swipe, capturas,
  paquete/actividad actual.
- `executor.py` — motor de primitivas, capturas gzip+base64, timings, `match_notice`,
  `capture_failure_shot`, scrubbing de secretos.
- `stepped.py` — `SteppedRunner`: login y confirm completos, guarda de no-reenvío, lectores de
  comprobante, 2FA, SMS, reintentos y orden firmada.
- `twofa_entry.py` — helpers de selectores y entrada de códigos (TOTP, casillas, campo).
- `order_signature.py` — ECDSA P-256/SHA-256 sobre la cadena canónica de la orden.

**Ejecución web**

- `chrome_locator.py` — encuentra Chrome en Windows/macOS/Linux.
- `browser_driver.py` — Playwright sync + perfil persistente por cuenta, prefs sin autofill.
- `browser_runtime.py` — un hilo fijo por `accountRef` (lane `acc:<ref>`), `WebRunnerThread`,
  `BrowserRuntime`, limpieza de Chrome colgado.
- `web_runner.py` — `WebSteppedRunner`: login web, preguntas de seguridad, `session_code` y confirm
  web con guarda, comprobante y códigos de fallo.

**Credenciales**

- `keyring_store.py` — wrapper mínimo del keyring del SO.
- `secrets_store.py` — slots por fingerprint o por cuenta web.
- `secrets_schema.py` — registro de `ref` → tipo/etiqueta, specs por paquete, migración y adopción
  de credenciales de la máquina.
- `credentials.needed` puede traer secretos de cuentas Android (`bdv_pass`, `bdv_user`) con su
  `deviceFingerprint`; la UI los guarda con ese fingerprint y avisa `credentials.loaded`.
- `accounts.available` manda `rails` como códigos (`["PAGO_MOVIL_VE", …]`), igual que el vendor;
  los campos de cada riel salen de `railFields`/`railFieldsByProvider`.

**Recon**

- `recon.py` — sesión/carpeta, `ReconCaptureWorker` (teléfono), `ReconWebWorker`, envío por tandas.
- `recon_web.py` — captura de HTML por frame, acciones sin valores, perfil temporal, `batches`.
- `recon_js.py` — JS exacto del original para enganchar acciones e iframes.
- `recon_rieles.py` — catálogo país/riel, `slug_banco`, `rail_para_micro`.

**UI y soporte**

- `ui.py` — cockpit Qt: conexión, dispositivos, cuentas, credenciales, pago de prueba, umbrales,
  recon y log. Los workers hablan por callbacks y la UI los convierte en señales.
- `app.py` — bootstrap: logging rotativo, DPI, `QApplication`, cierre ordenado.
- `support_link.py` — banner de pago fallido y link de reporte al panel.
- `amount.py`, `field_normalize.py` — normalización de montos y textos de campo.
- `sent_guard.py` — registro en disco de envíos irreversibles (`SILVER_HOME/.sent-confirms.jsonl`).
- `updater.py` — manifiesto firmado, hash del artefacto, anti-downgrade y script de intercambio.

---

## Flujo de un pago

1. El micro manda `payment.initiate` (monto, riel, destino, `dryRun`, 2FA si aplica).
2. El servidor arma los steps y manda `step.execute`. El agente resuelve el teléfono por
   `deviceFingerprint` o por el elegido en la UI.
3. `login` y `confirm` corren en el runner del teléfono o de la cuenta web.
4. Antes del toque irreversible: `abortIfPresent`, después la guarda fsynced, después el tap.
5. El agente lee el comprobante y manda `step.result`; el micro cierra con `execution.finished`.

`dryRun` corta el confirm antes de cualquier mutación. `requireReceiptId` sin número de operación
termina en `no_receipt`: no se reintenta a ciegas.

Si el chequeo de uiautomator2 no consigue el carril del teléfono en
`STEP_ESPERA_CHEQUEO_S`, el agente responde `DeviceBusy`; el micro reencola el step con espera en
vez de dar el pago por fallado.

Si un step Android falla con un error de teléfono (`DeviceNotFound`, «offline», «not found»), la UI
dispara un rescaneo inmediato de dispositivos y reanuncia; no espera los 20 s del timer.

## 2FA

- Teléfono: login (`deviceAuth`) y confirm (`twoFa`) resuelven TOTP o código de sesión localmente.
- Pago con método `email`: el botón «Pedir código» del panel manda `payment.2fa.request`; el micro
  emite el código y el operador lo escribe en el campo 2FA.
- Web: el micro manda un step `special: "session_code"`; el agente pide el código al operador y lo
  guarda en memoria del runner de esa cuenta. El confirm web sólo acepta `none` o `session_code`.
- Si falta el código, falla cerrado con `bank_2fa_not_completed`.
- Un `message.rejected` con `UPDATE_REQUIRED` muestra el aviso y dispara el chequeo de actualización.

## Credenciales

Servicios del keyring:

```
GOAT7-Refresh-Token
GOAT7-Agent-Token
GOAT7-Credenciales-Device
GOAT7-Credenciales-Web:<accountRef>
```

Los slots por teléfono se guardan bajo el fingerprint; los de la máquina bajo `machine` y se pueden
adoptar a un teléfono desde la pestaña **Credenciales**. Los valores nunca salen en logs, capturas ni
`step.result`.

## Recon

- **Teléfono**: `ReconCaptureWorker` hace polling de la pantalla, deduplica por hash, guarda XML
  local y JPEG por captura; corta por tope de pantallas o timeout.
- **Navegador**: `ReconWebWorker` corre en el hilo del Chrome del recon, captura HTML por frame y la
  acción que lo disparó (nunca el valor tipeado), y borra el perfil al terminar.
- Carpetas: `~/GOAT7-Clone/recon/<slug>-<sessionId[:8]>/p<n>/`.
- Subida: `recon.capture` por tandas (web parte por tamaño) y `recon.screenshot` aparte. El riel sólo
  viaja si el micro lo conoce.

## Guardas que no se tocan

1. Secretos sólo en el keyring local.
2. Guarda de envío escrita y fsynced **antes** del tap; sobrevive crashes.
3. `dryRun` corta antes de mutar.
4. `abortIfPresent` se evalúa antes de la guarda.
5. `requireReceiptId` falla cerrado.
6. Orden firmada se verifica antes del confirm cuando `SILVER_ORDER_ENFORCE=1`.
7. Updates firmados: sin firma válida, hash/tamaño correcto y versión no downgrade no se instala.
8. Sin teléfono, Chrome o credencial: falla cerrado, no adivina.
9. La cola retenida tras una caída no se ejecuta sin confirmación del operador.

---

## Pruebas

Compilación de todo el paquete:

```powershell
python -m compileall -q goat7\agent\goat7_agent
```

Integración real agente ↔ micro clon, sin teléfono (driver falso que muestra «Enviar» y
«Operación exitosa»):

```powershell
# micro con SEED_DEMO=1 en 8799 y RECON_DIR temporal
$env:SILVER_HOME="C:\...\it-home"
$env:SILVER_WS_URL="ws://127.0.0.1:8799/device-agent"
$env:SILVER_PANEL_URL="http://127.0.0.1:8799"
$env:IT_RECON_DIR="C:\...\it-recon"
python goat7\agent\scripts\integration_test.py
```

Cubre: login, tokens, handshake, whitelist estricta, announce, alta de cuenta, pago dry-run, pago
real con guarda, y `recon.capture` + `recon.screenshot`.

Carril web real (Playwright sobre el Chrome instalado, perfil por cuenta y `/demo/bank`):

```powershell
# micro con SEED_DEMO=1 en 8799; el test crea la cuenta BROWSER y carga web_user/web_pass
python goat7\agent\scripts\web_test.py
```

Cubre: alta de cuenta web, `accounts.available` con `channel:"BROWSER"`, `credentials.needed` con
`accountRef`, login web, primitivas, `session_code` pedido al operador, confirm, comprobante `OP-…`,
limpieza del perfil y guarda de no-reenvío.

Updater firmado (contra el micro con `UPDATE_SIGNING_KEY` y `UPDATE_DIR`):

```powershell
$env:SILVER_UPDATE_PUBKEY=(Get-Content .\claves\updater-public.b64 -Raw)
python goat7\agent\scripts\updater_test.py
```

Cubre: manifiesto servido y firmado, descarga con SHA-256, firma alterada, hash distinto,
anti-downgrade, `min_built_at` y el texto del script de intercambio.

Camino Android real, sin FakeDriver (emulador + uiautomator2 + APK de banco de prueba):

```powershell
# compila e instala el APK en emulator-5554
.\goat7\tools\fakebank\build.ps1 -Install
# micro con SEED_DEMO=1 en 8799
python goat7\agent\scripts\emulator_test.py
```

Cubre login tipado con secretos del llavero, navegación por primitivas, confirm con TOTP, lectura
del comprobante `OP-12345678` y guarda de no-reenvío. El serial se puede cambiar con
`SILVER_TEST_SERIAL`. El APK (`goat7/tools/fakebank`) es un banco de mentira: login, pago, 2FA y
recibo, sin red.

Caída y confirmación de cola (el pago retenido espera al operador):

```powershell
# micro con OFFLINE_THRESHOLD_MS=500 QUEUE_HOLD_TTL_MS=60000 QUEUE_SWEEP_MS=500
python goat7\agent\scripts\outage_test.py
```

Expiración sin confirmación (nunca se ejecuta):

```powershell
# micro con OFFLINE_THRESHOLD_MS=300 QUEUE_HOLD_TTL_MS=1200 QUEUE_SWEEP_MS=200
python goat7\agent\scripts\expiry_test.py
```

Ventana Qt real, sin pantalla y sin micro:

```powershell
python tools\_test_ui_smoke.py
```

## Límites conocidos

- El micro clon usa un flujo genérico de login/confirm; los flujos reales de cada banco hay que
  escribirlos como steps del servidor, no en el agente.
- El recon web necesita Chrome instalado; el de teléfono necesita adb y un aparato conectado.
- El updater clon usa claves propias y, en un build de desarrollo (`sys.frozen == False`), sólo
  descarga y verifica: el intercambio se prueba en un ejecutable empaquetado.
