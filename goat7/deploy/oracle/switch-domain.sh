#!/usr/bin/env bash
# ==============================================================================
# GOAT7 — Migración de modo IP (HTTP) a Dominio propio (HTTPS automático)
#
# Uso (una vez que el registro DNS A apunte a tu IP pública de Oracle):
#   sudo /opt/goat7/deploy/oracle/switch-domain.sh panel.tudominio.com
#
# Opcional:
#   sudo /opt/goat7/deploy/oracle/switch-domain.sh panel.tudominio.com --force
#     (salta la verificación DNS si usás proxy externo o propagación en curso)
# ==============================================================================
set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "ERROR: Ejecutá este script como root (sudo $0 <dominio>)" >&2
  exit 1
fi

DOMAIN="${1:-}"
FORCE="${2:-}"

if [[ -z "${DOMAIN}" ]]; then
  echo "Uso: sudo $0 panel.tudominio.com [--force]" >&2
  exit 1
fi

if [[ ! "${DOMAIN}" =~ ^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$ ]]; then
  echo "ERROR: Dominio inválido: '${DOMAIN}'" >&2
  exit 1
fi

ENV_FILE="/etc/goat7/micro.env"
TEMPLATE="/opt/goat7/deploy/oracle/Caddyfile"
SERVICE_USER="goat7"

if [[ ! -f "${ENV_FILE}" ]]; then
  echo "ERROR: No existe ${ENV_FILE}. Ejecutá primero setup-oracle.sh." >&2
  exit 1
fi

if [[ ! -f "${TEMPLATE}" ]]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  TEMPLATE="${SCRIPT_DIR}/Caddyfile"
fi

if [[ ! -f "${TEMPLATE}" ]]; then
  echo "ERROR: No se encontró la plantilla Caddyfile en ${TEMPLATE}" >&2
  exit 1
fi

PUBLIC_IP="$(curl -fsS --max-time 5 https://api.ipify.org 2>/dev/null || true)"
if [[ "${FORCE}" != "--force" ]] && [[ -n "${PUBLIC_IP}" ]]; then
  RESOLVED_IPS="$(getent ahostsv4 "${DOMAIN}" 2>/dev/null | awk '{print $1}' | sort -u || true)"
  if ! echo "${RESOLVED_IPS}" | grep -qx "${PUBLIC_IP}"; then
    echo "ERROR: El dominio '${DOMAIN}' todavía no apunta a esta instancia (${PUBLIC_IP})." >&2
    echo "       Resuelto actualmente: ${RESOLVED_IPS:-ninguna IP}" >&2
    echo "       Creá el registro DNS A -> ${PUBLIC_IP} y esperá unos minutos, o pasá --force." >&2
    exit 1
  fi
  echo "==> DNS verificado: ${DOMAIN} -> ${PUBLIC_IP}"
fi

echo "==> Respaldando ${ENV_FILE} y actualizando PANEL_URL y CORS_ORIGINS..."
BACKUP_ENV="${ENV_FILE}.bak-$(date +%Y%m%d-%H%M%S)"
cp -a "${ENV_FILE}" "${BACKUP_ENV}"
chmod 640 "${BACKUP_ENV}"

NEW_ORIGIN="https://${DOMAIN}"
TAILSCALE_IP=""
if command -v tailscale >/dev/null 2>&1; then
  TAILSCALE_IP="$(tailscale ip -4 2>/dev/null | head -n 1 || true)"
fi

NEW_CORS="${NEW_ORIGIN}"
if [[ -n "${TAILSCALE_IP}" ]]; then
  NEW_CORS="${NEW_CORS},http://${TAILSCALE_IP}"
fi

# Actualiza solo PANEL_URL y CORS_ORIGINS conservando intactos los secretos y la DB
TMP_ENV="$(mktemp)"
awk -v panel="${NEW_ORIGIN}" -v cors="${NEW_CORS}" '
  BEGIN { has_panel=0; has_cors=0 }
  /^PANEL_URL=/ { print "PANEL_URL=" panel; has_panel=1; next }
  /^CORS_ORIGINS=/ { print "CORS_ORIGINS=" cors; has_cors=1; next }
  { print }
  END {
    if (!has_panel) print "PANEL_URL=" panel
    if (!has_cors) print "CORS_ORIGINS=" cors
  }
' "${ENV_FILE}" > "${TMP_ENV}"

mv "${TMP_ENV}" "${ENV_FILE}"
chown root:"${SERVICE_USER}" "${ENV_FILE}"
chmod 640 "${ENV_FILE}"

if [[ -x /opt/goat7/deploy/oracle/provision-keys.sh ]]; then
  /opt/goat7/deploy/oracle/provision-keys.sh --sync-public --no-restart
fi

echo "==> Activando Caddyfile con HTTPS automático + HSTS para ${DOMAIN}..."
sed "s|__DOMAIN__|${DOMAIN}|g" "${TEMPLATE}" > /etc/caddy/Caddyfile
caddy validate --config /etc/caddy/Caddyfile
systemctl reload caddy
systemctl restart goat7.service

echo "==> Verificando servicio..."
sleep 2
curl -fsS http://127.0.0.1:8787/health >/dev/null

echo ""
echo "=============================================================================="
echo " Migración a HTTPS completada"
echo "=============================================================================="
echo " Panel web:    https://${DOMAIN}/app"
echo " Health check: https://${DOMAIN}/health"
echo " WebSocket:    wss://${DOMAIN}/device-agent"
echo " Backup env:   ${BACKUP_ENV}"
echo ""
echo " Recordá actualizar en el agente de escritorio:"
echo "   \$env:SILVER_WS_URL=\"wss://${DOMAIN}/device-agent\""
echo "   \$env:SILVER_PANEL_URL=\"https://${DOMAIN}\""
echo "=============================================================================="
