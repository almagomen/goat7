# Despliegue en Oracle Cloud Free Tier

Esta guía fue unificada dentro del documento maestro **[`../../GOAT7.md`](../../GOAT7.md)**
(sección **10.5 — Despliegue en Oracle Cloud Free Tier**).

Scripts en `goat7/deploy/oracle/`:
- `setup-oracle.sh` — instalación inicial (modo IP por defecto, o con `DOMAIN=...`)
- `provision-keys.sh` — generación/rotación de claves ECDSA P-256 y exportación pública para Windows
- `switch-domain.sh` — migración de IP HTTP a dominio con HTTPS automático + HSTS
- `update-oracle.sh` — actualización del servidor en 1 comando con backup SQLite previo
