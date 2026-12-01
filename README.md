# GOAT7

Infraestructura propia para operar P2P crypto/fiat: panel web, servidor de órdenes y pagos
(Node ≥ 22.18 + TypeScript + SQLite), agente de escritorio Android/Chrome (Python + PySide6 +
Playwright) y despliegue automatizado para Oracle Cloud Free Tier.

> **Toda la documentación está centralizada en un único archivo: [`GOAT7.md`](GOAT7.md).**
>
> Si sos un desarrollador o un LLM retomando el proyecto, leé únicamente **[`GOAT7.md`](GOAT7.md)**:
> contiene la arquitectura, mapa de módulos, superficie HTTP/WS, variables de entorno, firmas
> ECDSA P-256, runbook completo de despliegue en Oracle Cloud Free Tier (modo IP → dominio HTTPS),
> pruebas obligatorias y roadmap.

## Estructura principal

```text
GOAT7.md              DOCUMENTO MAESTRO ÚNICO (fuente de verdad del repositorio)
.env.example          Plantilla de variables de entorno (sin secretos)
goat7/
  server/             Micro Node ≥ 22.18 + TypeScript + SQLite + ws + zod + panel.html
  agent/              Agente Python ≥ 3.11 + PySide6 + adb/uiautomator2 + Playwright
  deploy/oracle/      Instalador OCI, migración a dominio HTTPS, claves P-256, systemd, backups
  tools/              Scripts Windows y banco Android de prueba (fakebank)
SPEC.md               Anexo histórico: contrato recuperado del binario original
SPEC-PANEL.md         Anexo histórico: captura del panel del vendor
```
