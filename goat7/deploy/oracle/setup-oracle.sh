#!/usr/bin/env bash
# ==============================================================================
# GOAT7 — Instalador automatizado para Oracle Cloud Free Tier (Ubuntu 22/24)
# Soporta instancias AMD64 (VM.Standard.E2.1.Micro, 1 GB RAM) y ARM64 (A1.Flex).
#
# Modos de uso:
#   1) Sin dominio (por IP pública en HTTP, listo para migrar a dominio luego):
#        sudo ./setup-oracle.sh
#
#   2) Con dominio propio (HTTPS automático con Let's Encrypt):
#        sudo DOMAIN="panel.tudominio.com" ./setup-oracle.sh
#
#   Variables opcionales:
#     PUBLIC_IP="129.80.85.177"           # Fuerza IP pública si no se detecta sola
#     EXTRA_CORS_ORIGINS="http://100.x.y.z" # Orígenes extra permitidos en CORS
# ==============================================================================
set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "ERROR: Ejecutá este script como root (sudo $0)" >&2
  exit 1
fi

DOMAIN="${DOMAIN:-}"
MODE="ip"
if [[ -n "${DOMAIN}" && "${DOMAIN}" != ":80" ]]; then
  if [[ ! "${DOMAIN}" =~ ^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$ ]]; then
    echo "ERROR: DOMAIN inválido: '${DOMAIN}' (ejemplo: panel.tudominio.com)" >&2
    exit 1
  fi
  MODE="domain"
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../../.." && pwd)"
if [[ ! -f "${REPO_ROOT}/goat7/server/package.json" ]]; then
  echo "ERROR: No se encontró goat7/server/package.json en ${REPO_ROOT}" >&2
  exit 1
fi

APP_DIR="/opt/goat7"
DATA_DIR="/var/lib/goat7"
BACKUP_DIR="/var/backups/goat7"
ENV_DIR="/etc/goat7"
ENV_FILE="${ENV_DIR}/micro.env"
SERVICE_USER="goat7"

echo "==> [1/9] Verificando sistema, arquitectura, RAM y swap..."
ARCH="$(uname -m)"
MEM_MB="$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)"
SWAP_MB="$(awk '/SwapTotal/ {print int($2/1024)}' /proc/meminfo)"
echo "    Arquitectura: ${ARCH} | RAM: ${MEM_MB} MB | Swap total: ${SWAP_MB} MB | Modo: ${MODE}"

# Solo crea swap adicional si es una VM de <2 GB RAM y todavía tiene <1 GB de swap total.
# Si ya existe /swapfile o zram0 con >=1 GB (como en E2.1.Micro con swap+zram), se respeta intacto.
if [[ "${MEM_MB}" -lt 2048 ]] && [[ "${SWAP_MB}" -lt 1024 ]] && [[ ! -f /swapfile ]]; then
  echo "    Creando swap de 2 GB para instancia Free Tier..."
  fallocate -l 2G /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=2048
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  grep -q '/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
else
  echo "    Swap existente suficiente (${SWAP_MB} MB); se conserva sin cambios."
fi

echo "==> [2/9] Comprobando puertos 80, 443 y 8787..."
for port in 80 443 8787; do
  OCCUPIED="$(ss -tulpn 2>/dev/null | grep -E ":${port}[[:space:]]" | grep -vE 'caddy|node' || true)"
  if [[ -n "${OCCUPIED}" ]]; then
    echo "ERROR: El puerto ${port} ya está ocupado por otro servicio:" >&2
    echo "${OCCUPIED}" >&2
    exit 1
  fi
done
echo "    Puertos 80, 443 y 8787 disponibles."

echo "==> [3/9] Instalando dependencias base (Node 22 LTS + Caddy + rsync)..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq curl gnupg ca-certificates lsb-release debian-keyring debian-archive-keyring apt-transport-https rsync dnsutils

if ! command -v node >/dev/null 2>&1 || [[ "$(node -p 'parseInt(process.versions.node.split(".")[0], 10)')" -lt 22 ]]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y -qq nodejs
fi
echo "    Node instalado: $(node -v)"

if ! command -v caddy >/dev/null 2>&1; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg --yes
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
  apt-get update -qq
  apt-get install -y -qq caddy
fi
echo "    Caddy instalado: $(caddy version)"

echo "==> [4/9] Creando usuario del sistema y directorios persistentes..."
id -u "${SERVICE_USER}" >/dev/null 2>&1 || useradd --system --home "${DATA_DIR}" --shell /usr/sbin/nologin "${SERVICE_USER}"
mkdir -p "${APP_DIR}/server" "${APP_DIR}/deploy/oracle" "${DATA_DIR}/kyc" "${DATA_DIR}/recon" "${DATA_DIR}/updates" "${BACKUP_DIR}" "${ENV_DIR}"

echo "==> [5/9] Copiando servidor GOAT7 y scripts de operación a ${APP_DIR}..."
rsync -a --delete --exclude node_modules --exclude data "${REPO_ROOT}/goat7/server/" "${APP_DIR}/server/"
rsync -a --delete "${REPO_ROOT}/goat7/deploy/oracle/" "${APP_DIR}/deploy/oracle/"
chmod +x "${APP_DIR}/deploy/oracle/"*.sh

cd "${APP_DIR}/server"
NODE_OPTIONS="--max-old-space-size=256" npm ci --omit=dev 2>/dev/null || NODE_OPTIONS="--max-old-space-size=256" npm install --omit=dev

chown -R "${SERVICE_USER}:${SERVICE_USER}" "${APP_DIR}/server" "${DATA_DIR}" "${BACKUP_DIR}"
chmod 750 "${DATA_DIR}" "${BACKUP_DIR}"

echo "==> [6/9] Generando configuración y claves de firma en ${ENV_FILE}..."
PUBLIC_IP="${PUBLIC_IP:-$(curl -fsS --max-time 5 https://api.ipify.org 2>/dev/null || curl -fsS --max-time 3 -H 'Authorization: Bearer Oracle' http://169.254.169.254/opc/v2/vnics/ 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+' | head -n 1 || true)}"

TAILSCALE_IP=""
if command -v tailscale >/dev/null 2>&1; then
  TAILSCALE_IP="$(tailscale ip -4 2>/dev/null | head -n 1 || true)"
fi

if [[ "${MODE}" == "domain" ]]; then
  SCHEME="https"
  WS_SCHEME="wss"
  HOST_PUBLIC="${DOMAIN}"
  PANEL_URL_VAL="https://${DOMAIN}"
else
  SCHEME="http"
  WS_SCHEME="ws"
  HOST_PUBLIC="${PUBLIC_IP:-127.0.0.1}"
  PANEL_URL_VAL="http://${HOST_PUBLIC}"
fi

CORS_LIST="${PANEL_URL_VAL}"
if [[ -n "${TAILSCALE_IP}" ]]; then
  CORS_LIST="${CORS_LIST},http://${TAILSCALE_IP}"
fi
if [[ -n "${EXTRA_CORS_ORIGINS:-}" ]]; then
  CORS_LIST="${CORS_LIST},${EXTRA_CORS_ORIGINS}"
fi

if [[ ! -f "${ENV_FILE}" ]]; then
  ADMIN_TOKEN_GEN="$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")"
  BINANCE_KEY_GEN="$(node -e "console.log(require('crypto').randomBytes(32).toString('base64'))")"
  cat > "${ENV_FILE}" <<EOF
NODE_ENV=production
HOST=127.0.0.1
PORT=8787
PANEL_URL=${PANEL_URL_VAL}
CORS_ORIGINS=${CORS_LIST}
DB_PATH=${DATA_DIR}/goat7.db
KYC_DIR=${DATA_DIR}/kyc
RECON_DIR=${DATA_DIR}/recon
UPDATE_DIR=${DATA_DIR}/updates
EMAIL_CODE_FILE=${DATA_DIR}/email-codes.log
BACKUP_DIR=${BACKUP_DIR}
ADMIN_TOKEN=${ADMIN_TOKEN_GEN}
BINANCE_MASTER_KEY=${BINANCE_KEY_GEN}
BINANCE_AGENT_SAPI=1
EGRESS_IP=${PUBLIC_IP}
LOG_LEVEL=info
SEED_DEMO=0
BILLING_AUTO_APPROVE=0
DEV_2FA_CODE=
DEV_EMAIL_CODE=
EOF
  chown root:"${SERVICE_USER}" "${ENV_FILE}"
  chmod 640 "${ENV_FILE}"
  echo "    Secretos generados en ${ENV_FILE} (respaldá ADMIN_TOKEN y BINANCE_MASTER_KEY fuera del servidor)."
else
  echo "    ${ENV_FILE} ya existe; se conserva intacto."
fi

# Provisiona claves ECDSA P-256 para firma de órdenes (ORDER_SIGNING_KEY) y updates (UPDATE_SIGNING_KEY)
# y exporta solo las claves públicas en /etc/goat7/agent-keys.ps1 y /etc/goat7/agent-keys.env.
"${APP_DIR}/deploy/oracle/provision-keys.sh" --no-restart

echo "==> [7/9] Instalando servicios systemd (micro + backup diario)..."
install -m 644 "${APP_DIR}/deploy/oracle/goat7.service" /etc/systemd/system/goat7.service
install -m 644 "${APP_DIR}/deploy/oracle/goat7-backup.service" /etc/systemd/system/goat7-backup.service
install -m 644 "${APP_DIR}/deploy/oracle/goat7-backup.timer" /etc/systemd/system/goat7-backup.timer

systemctl daemon-reload
systemctl enable --now goat7.service
systemctl restart goat7.service
systemctl enable --now goat7-backup.timer

echo "==> [8/9] Configurando Caddy (modo: ${MODE})..."
if [[ "${MODE}" == "domain" ]]; then
  sed "s|__DOMAIN__|${DOMAIN}|g" "${APP_DIR}/deploy/oracle/Caddyfile" > /etc/caddy/Caddyfile
else
  cp "${APP_DIR}/deploy/oracle/Caddyfile.ip" /etc/caddy/Caddyfile
fi
caddy validate --config /etc/caddy/Caddyfile
systemctl enable --now caddy
systemctl reload caddy

echo "==> [9/9] Abriendo puertos 80/443 en iptables (respetando Tailscale y reglas existentes)..."
# Inserta las reglas de 80/443 justo ANTES del REJECT final de OCI, sin tocar ts-input, SSH ni otros puertos.
if command -v iptables >/dev/null 2>&1; then
  insert_before_reject() {
    local port="$1"
    if iptables -C INPUT -p tcp --dport "${port}" -j ACCEPT 2>/dev/null || \
       iptables -C INPUT -p tcp -m state --state NEW --dport "${port}" -j ACCEPT 2>/dev/null; then
      echo "    Regla iptables TCP/${port} ya presente."
      return 0
    fi
    local reject_line
    reject_line="$(iptables -L INPUT -n --line-numbers | awk '$2=="REJECT" {print $1; exit}')"
    if [[ -n "${reject_line}" ]]; then
      iptables -I INPUT "${reject_line}" -m state --state NEW -p tcp --dport "${port}" -j ACCEPT
      echo "    Regla iptables TCP/${port} insertada en línea ${reject_line} (antes de REJECT)."
    else
      iptables -A INPUT -m state --state NEW -p tcp --dport "${port}" -j ACCEPT
      echo "    Regla iptables TCP/${port} añadida al final de INPUT."
    fi
  }

  insert_before_reject 80
  insert_before_reject 443

  if command -v netfilter-persistent >/dev/null 2>&1; then
    netfilter-persistent save >/dev/null 2>&1 || true
    echo "    Reglas persistidas con netfilter-persistent."
  elif [[ -d /etc/iptables ]]; then
    iptables-save > /etc/iptables/rules.v4
    echo "    Reglas guardadas en /etc/iptables/rules.v4."
  else
    echo "    AVISO: instalá iptables-persistent si querés conservar las reglas tras reiniciar la VM."
  fi
fi

echo "==> Verificando arranque local..."
HEALTH_OK="0"
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if curl -fsS http://127.0.0.1:8787/health | grep -q '"ok":true'; then
    HEALTH_OK="1"
    break
  fi
  sleep 1
done

if [[ "${HEALTH_OK}" != "1" ]]; then
  echo "ERROR: goat7 no respondió /health en 10s. Revisá: sudo journalctl -u goat7 -n 50 --no-pager" >&2
  exit 1
fi

echo "    Micro OK: $(curl -fsS http://127.0.0.1:8787/health)"

echo ""
echo "=============================================================================="
echo " GOAT7 desplegado en Oracle Cloud Free Tier (modo: ${MODE})"
echo "=============================================================================="
echo " Panel web:     ${PANEL_URL_VAL}/app"
echo " Crear cuenta:  ${PANEL_URL_VAL}/register"
echo " Health check:  ${PANEL_URL_VAL}/health"
echo " WebSocket:     ${WS_SCHEME}://${HOST_PUBLIC}/device-agent"
if [[ -n "${TAILSCALE_IP}" ]]; then
  echo " Tailscale:     http://${TAILSCALE_IP}/app"
fi
echo " IP pública:    ${PUBLIC_IP:-desconocida}  <-- agregá esta IP a la whitelist de Binance"
echo " Logs en vivo:  sudo journalctl -u goat7 -f"
echo " Configuración: ${ENV_FILE}"
echo " Claves agente: /etc/goat7/agent-keys.ps1  <-- solo claves públicas (copiar al PC Windows)"
if [[ "${MODE}" == "ip" ]]; then
  echo ""
  echo " Cuando asignes tu dominio más adelante (apuntando registro A -> ${PUBLIC_IP:-TU_IP}):"
  echo "   sudo /opt/goat7/deploy/oracle/switch-domain.sh panel.tudominio.com"
fi
echo "=============================================================================="
