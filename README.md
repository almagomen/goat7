# GOAT7

Infraestructura propia para operar P2P crypto/fiat: panel web, servidor de órdenes y pagos,
agente Android/Chrome y conectores Binance. Es una reimplementación limpia de la arquitectura
observada en el ejecutor `Silver5-Payments.exe`; el binario original no se modifica ni se
redistribuye.

El documento maestro es **[GOAT7.md](GOAT7.md)**. Ahí están los hallazgos del vendor, lo
implementado, el estado real del demo, lo que falta y las reglas para trabajar con otros LLMs.

## Estado

- Servidor y panel funcionando en local (`http://127.0.0.1:8787/panel`).
- Binance conectado por Agent SAPI (lectura + spot, sin retiros).
- Cuenta bancaria BDV y credenciales en el agente.
- Un anuncio de venta de 10 USDT en estado **draft**, sin publicar.
- Bloqueo actual: saldo Spot insuficiente y teléfono desconectado.
- El puente de chat/acciones del vendor no está disponible; esas acciones quedan en cola.

## Estructura

```text
GOAT7.md              documento maestro (hallazgos, arquitectura, estado, roadmap)
SPEC.md               contrato recuperado del binario original (vendor)
SPEC-PANEL.md         captura del panel del vendor
goat7/
  README.md           arranque y pruebas del workspace
  server/             micro Node 24 + TypeScript + SQLite + ws + zod
  agent/              agente Python 3.11 + PySide6 + adb/uiautomator2 + Playwright
  docs/               MANUAL.md, DEPLOY.md, CAPTURA-PANEL-VENDOR.md
  tools/              arnés del vendor, banco falso, scripts de panel
analysis helpers      dis_tool.py, dump_app_strings.py, recon1.py, run_pycdc.py
```

Los artefactos pesados o sensibles (binario original, decompilado, HARs, base de datos,
`node_modules`, `.venv`, backups) quedan fuera del repositorio por `.gitignore`.

## Arranque rápido

Doble clic en `goat7\ABRIR-PANEL.cmd`. Abre el demo en
`http://127.0.0.1:8787/panel`.

```text
usuario: demo@goat7.local
clave:   demo1234
2FA:     000000
```

Arranque manual:

```powershell
cd goat7\server
npm install
$env:SEED_DEMO="1"
npm start

# en otra terminal
cd goat7\agent
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
python -m goat7_agent
```

El agente usa `SILVER_WS_URL` y `SILVER_PANEL_URL` por compatibilidad de protocolo. El servidor
usa las variables documentadas en [GOAT7.md](GOAT7.md) y en `goat7\server\.env.example`.

## Verificación rápida

```powershell
cd goat7\server
npm run typecheck

cd ..\agent
python -m compileall -q goat7_agent

# servidor arriba en 8787
Invoke-RestMethod http://127.0.0.1:8787/health
```

## Nombres que se conservan por compatibilidad

- `Silver5-Payments.exe`: artefacto del vendor analizado; no se toca.
- `SILVER_*`: variables de entorno del protocolo del agente.
- `com.silver5.fakebank`: APK de prueba ya compilado.
- `web.silver5.local`: host del riel web de prueba.

El producto y la infraestructura nueva se llaman **GOAT7**.
