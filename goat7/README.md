# GOAT7 · workspace

Esta carpeta contiene las tres piezas de GOAT7 y el arnés de pruebas. El documento maestro del
proyecto está en **[../GOAT7.md](../GOAT7.md)**; los contratos del vendor están en
**[../SPEC.md](../SPEC.md)** y **[../SPEC-PANEL.md](../SPEC-PANEL.md)**.

```text
server/   micro Node 24 + TypeScript + SQLite + ws + zod
agent/    agente Python 3.11 + PySide6 + adb/uiautomator2 + Playwright
docs/     MANUAL.md, DEPLOY.md, CAPTURA-PANEL-VENDOR.md
tools/    arranque del panel, banco falso, arnés del vendor
data/     estado local (no se versiona)
```

## Arranque

Doble clic en **`ABRIR-PANEL.cmd`**. Arranca el demo en `http://127.0.0.1:8787/panel` con
`demo@goat7.local` / `demo1234` y datos en `data\demo`.

Manual:

```powershell
# micro
cd server
npm install
$env:SEED_DEMO="1"
npm start

# agente, en otra terminal
cd agent
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
python -m goat7_agent
```

El agente apunta a `ws://127.0.0.1:8787/device-agent` y deriva el panel del WS. Se puede fijar con
`SILVER_WS_URL` / `SILVER_PANEL_URL`.

## Pruebas

| Prueba | Qué cubre |
|---|---|
| `server\scripts\smoke-ws.ts` | login, tokens, WS, whitelist, alta de cuenta, pago dry-run, guarda de crédito |
| `server\scripts\busy-retry.ts` | `DeviceBusy` reencolado y reintentado sin quemar el pago |
| `server\scripts\email-2fa.ts` | 2FA de pago por email: emisión, uso único y reuso rechazado |
| `server\scripts\support.ts` | página de soporte, alta de ticket, vínculo con la orden y cierre admin |
| `server\scripts\version-gate.ts` | `MIN_AGENT_VERSION`: agente viejo rechazado con `UPDATE_REQUIRED` |
| `server\scripts\ws-tap.ts` | captura frames del micro original por WS plano, sin tocar TLS |
| `server\scripts\desktop-flow.ts` | login web, código de email, authorize PKCE, canje, registro |
| `agent\scripts\integration_test.py` | agente real contra micro, driver falso, pago real, recon |
| `agent\scripts\web_test.py` | carril web real: Playwright + Chrome + perfil por cuenta + clave de sesión |
| `agent\scripts\emulator_test.py` | agente real + uiautomator2 + emulador, login/pago/2FA/comprobante |
| `agent\scripts\updater_test.py` | manifiesto firmado, hash, anti-downgrade y descarga |
| `agent\scripts\outage_test.py` | caída, cola retenida, confirmación del operador, drenaje |
| `agent\scripts\expiry_test.py` | retenido sin confirmar vence y nunca se ejecuta |
| `tools\fakebank\build.ps1` | compila e instala el APK de banco de prueba en el emulador |
| `tools\original-vs-clone.ps1` | `.exe` original contra el micro clon, login web y WS |

Los detalles de entorno de cada una están en `server/README.md` y `agent/README.md`.

## Probar el `.exe` original

El binario no se toca: se le pasan las URLs del clon por entorno y se tapa el updater con un proxy
muerto. El arnés respalda el refresh token del Credential Manager, arranca la app, completa el login
web con Playwright y restaura el token al final.

```powershell
# micro en 8799 con EMAIL_CODE_COOLDOWN_SEC=1
.\tools\original-vs-clone.ps1 -Port 8799 `
  -CodeFile .\server\data\email-codes.log
```

## Guardas

1. Secretos sólo en el keyring del sistema.
2. Guarda de envío fsynced antes del tap irreversible.
3. `dryRun` corta antes de mutar.
4. 2FA por umbral falla cerrado.
5. Cola retenida tras una caída no se ejecuta sin confirmación; vence sola.
6. Orden firmada opcional (`SILVER_ORDER_ENFORCE=1`).
7. Updates firmados con ECDSA P-256 y hash del artefacto; sin firma válida no se instala.
8. Sin teléfono, Chrome o credencial: falla cerrado.

## Límites

- El micro original del vendedor no está disponible; este clon es la referencia ejecutable.
- Los flujos bancarios reales hay que declararlos como steps del servidor.
- El updater clon usa claves propias; al probar el `.exe` original hay que tapar
  `descargas.silver5ai.com` (el arnés lo hace con un proxy muerto).
- El código de email 2FA se escribe en texto plano en `EMAIL_CODE_FILE`; es una comodidad de dev.
