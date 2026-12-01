# Despliegue de GOAT7 en Oracle Cloud Free Tier (OCI)

Guía paso a paso para ejecutar **GOAT7** en una instancia **Always Free** de Oracle Cloud (Ubuntu 22.04/24.04, `VM.Standard.E2.1.Micro` AMD64 1 GB RAM o `VM.Standard.A1.Flex` ARM64), empezando **sin dominio (por IP pública)** y migrando después a **dominio + HTTPS** con un solo comando.

---

## 1. Abrir puertos en Oracle Cloud Console (VCN)

En la consola web de Oracle Cloud:
1. Ir a **Networking → Virtual Cloud Networks → tu VCN → Subnet → Security Lists → Default Security List → Add Ingress Rules**.
2. Agregar dos reglas de entrada:
   - **TCP 80** desde `0.0.0.0/0` (acceso HTTP inicial por IP y validación Let's Encrypt cuando asignes dominio).
   - **TCP 443** desde `0.0.0.0/0` (HTTPS y `wss://` cuando asignes dominio).
3. **No abrir el puerto 8787**: GOAT7 escucha solo en `127.0.0.1:8787` detrás de Caddy.
4. *(Opcional recomendado para Binance)*: verificar que tu IP pública sea **Reserved Public IP** para que nunca cambie al reiniciar la VM.

---

## 2. Instalar y arrancar GOAT7 sin dominio (por IP pública)

Conectado por SSH a tu instancia Ubuntu:

```bash
git clone https://github.com/almagomen/goat7.git
cd goat7
sudo chmod +x goat7/deploy/oracle/setup-oracle.sh goat7/deploy/oracle/switch-domain.sh
sudo ./goat7/deploy/oracle/setup-oracle.sh
```

Qué hace el script de forma segura sobre tu instancia:
- Detecta tu RAM y swap actual (si ya tenés `/swapfile` + `zram0` con >=1 GB, lo conserva intacto).
- Comprueba que los puertos `80`, `443` y `8787` estén libres antes de tocar nada.
- Instala **Node.js 22 LTS** y **Caddy**.
- Configura `goat7.service` con límite conservador de memoria (`--max-old-space-size=256`, `MemoryMax=448M`) apto para instancias de 1 GB RAM.
- Genera secretos fuertes (`ADMIN_TOKEN` y `BINANCE_MASTER_KEY`) y **dos pares independientes de claves ECDSA P-256** (`ORDER_SIGNING_KEY` para firma de órdenes y `UPDATE_SIGNING_KEY` para firma de actualizaciones) en `/etc/goat7/micro.env` con `NODE_ENV=production`.
- Exporta **solo las claves públicas** en `/etc/goat7/agent-keys.ps1` y `/etc/goat7/agent-keys.env` para copiar directamente al PC Windows del agente.
- Detecta automáticamente tu IP pública (y tu IP de Tailscale si existe) para configurar `CORS_ORIGINS` sin comodines `*`.
- Configura Caddy en modo `:80` **sin HSTS** (para que funcione limpio por IP sin bloquear navegadores).
- Inserta las reglas `TCP/80` y `TCP/443` en `iptables` justo **antes** de la regla `REJECT` de Oracle, respetando Tailscale (`ts-input`), SSH (`22`) y cualquier otro puerto existente (como `25565`).
- Activa el respaldo diario consistente de SQLite (`goat7-backup.timer`).

---

## 3. Verificación y primer acceso

```bash
# Estado de servicios
sudo systemctl status goat7 caddy --no-pager

# Health check local y público
curl -s http://127.0.0.1:8787/health
curl -s http://<TU_IP_PUBLICA>/health
```

- **Panel web**: `http://<TU_IP_PUBLICA>/app`
- **Crear primera cuenta**: `http://<TU_IP_PUBLICA>/register`
- **Conectar el agente de escritorio (Windows) con verificación de firmas activa**:
  Copiá `/etc/goat7/agent-keys.ps1` desde tu instancia Oracle a tu PC Windows (solo contiene claves **públicas** y URLs, ningún secreto privado) y ejecutá:
  ```powershell
  . .\agent-keys.ps1
  python -m goat7_agent
  ```
  Ese archivo configura automáticamente `SILVER_PANEL_URL`, `SILVER_WS_URL`, `SILVER_ORDER_PUBKEY`, `SILVER_ORDER_ENFORCE="1"` y `SILVER_UPDATE_PUBKEY`.
- **Whitelist en Binance**: agregá tu IP pública (también guardada en `/etc/goat7/micro.env` como `EGRESS_IP`).
- **Respaldo de secretos**: guardá una copia offline de `/etc/goat7/micro.env` (`ADMIN_TOKEN`, `BINANCE_MASTER_KEY`, `ORDER_SIGNING_KEY` y `UPDATE_SIGNING_KEY`).

---

## 4. Asignar dominio y activar HTTPS más adelante (1 comando)

Cuando tengas un dominio (por ejemplo `panel.tudominio.com`):
1. Creá un registro DNS **`A`** apuntando `panel.tudominio.com` → `<TU_IP_PUBLICA>`.
2. Ejecutá en tu instancia Oracle:
   ```bash
   sudo /opt/goat7/deploy/oracle/switch-domain.sh panel.tudominio.com
   ```

Esto actualiza `PANEL_URL`, `CORS_ORIGINS` y `/etc/goat7/agent-keys.ps1` (sin tocar la base de datos ni los secretos), cambia Caddy a HTTPS automático con Let's Encrypt + HSTS y reinicia los servicios.

---

## 5. Actualizaciones, rotación de claves y backups

```bash
# Actualizar servidor en 1 comando (incluye backup previo automático de SQLite)
sudo /opt/goat7/deploy/oracle/update-oracle.sh ~/goat7

# Backup manual inmediato
sudo systemctl start goat7-backup.service
ls -la /var/backups/goat7

# Provisionar claves faltantes o rotar ambos pares ECDSA P-256
sudo /opt/goat7/deploy/oracle/provision-keys.sh
sudo /opt/goat7/deploy/oracle/provision-keys.sh --rotate
```
