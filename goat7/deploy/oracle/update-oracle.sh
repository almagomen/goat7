#!/usr/bin/env bash
# ==============================================================================
# GOAT7 — Actualización segura del servidor en Oracle Cloud Free Tier
#
# Hace backup previo de SQLite, sincroniza el código nuevo del repositorio hacia
# /opt/goat7/server (sin tocar /var/lib/goat7 ni /etc/goat7), instala dependencias
# con límite conservador de RAM, reinicia goat7.service y verifica /health.
#
# Uso:
#   sudo /opt/goat7/deploy/oracle/update-oracle.sh /ruta/a/tu/repo/goat7
#   # O desde la carpeta del repo clonado:
#   cd ~/goat7 && sudo ./goat7/deploy/oracle/update-oracle.sh
# ==============================================================================
set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "ERROR: Ejecutá este script como root (sudo $0 [ruta_repo])" >&2
  exit 1
fi

REPO_DIR="${1:-$(pwd)}"
if [[ ! -f "${REPO_DIR}/goat7/server/package.json" ]]; then
  SCRIPT_REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
  if [[ -f "${SCRIPT_REPO}/goat7/server/package.json" ]]; then
    REPO_DIR="${SCRIPT_REPO}"
  else
    echo "ERROR: No se encontró goat7/server/package.json en '${REPO_DIR}'." >&2
    echo "       Pasá la ruta del repo: sudo $0 ~/goat7" >&2
    exit 1
  fi
fi

APP_DIR="/opt/goat7"
SERVICE_USER="goat7"

echo "==> [1/6] Ejecutando backup preventivo de SQLite..."
if systemctl list-unit-files | grep -q '^goat7-backup.service'; then
  systemctl start goat7-backup.service || echo "    AVISO: backup previo falló (continuando con cuidado)."
fi

echo "==> [2/6] Actualizando código desde ${REPO_DIR}..."
if [[ -d "${REPO_DIR}/.git" ]] && command -v git >/dev/null 2>&1; then
  REPO_OWNER="$(stat -c '%U' "${REPO_DIR}")"
  if [[ "${REPO_OWNER}" != "root" ]]; then
    su -s /bin/bash "${REPO_OWNER}" -c "git -C '${REPO_DIR}' pull --ff-only" || echo "    AVISO: git pull omitido (cambios locales o rama sin upstream)."
  else
    git -C "${REPO_DIR}" pull --ff-only || echo "    AVISO: git pull omitido."
  fi
fi

echo "==> [3/6] Sincronizando servidor y scripts a ${APP_DIR}..."
rsync -a --delete --exclude node_modules --exclude data "${REPO_DIR}/goat7/server/" "${APP_DIR}/server/"
rsync -a --delete "${REPO_DIR}/goat7/deploy/oracle/" "${APP_DIR}/deploy/oracle/"
chmod +x "${APP_DIR}/deploy/oracle/"*.sh

echo "==> [4/6] Instalando dependencias de producción (bajo consumo de RAM)..."
cd "${APP_DIR}/server"
NODE_OPTIONS="--max-old-space-size=256" npm ci --omit=dev 2>/dev/null || NODE_OPTIONS="--max-old-space-size=256" npm install --omit=dev
chown -R "${SERVICE_USER}:${SERVICE_USER}" "${APP_DIR}/server"

echo "==> [5/6] Recargando unidades systemd y reiniciando goat7..."
install -m 644 "${APP_DIR}/deploy/oracle/goat7.service" /etc/systemd/system/goat7.service
install -m 644 "${APP_DIR}/deploy/oracle/goat7-backup.service" /etc/systemd/system/goat7-backup.service
install -m 644 "${APP_DIR}/deploy/oracle/goat7-backup.timer" /etc/systemd/system/goat7-backup.timer
systemctl daemon-reload
systemctl restart goat7.service

echo "==> [6/6] Verificando /health..."
HEALTH_OK="0"
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if curl -fsS http://127.0.0.1:8787/health | grep -q '"ok":true'; then
    HEALTH_OK="1"
    break
  fi
  sleep 1
done

if [[ "${HEALTH_OK}" != "1" ]]; then
  echo "ERROR: goat7 no respondió /health tras actualizar. Revisá: sudo journalctl -u goat7 -n 50 --no-pager" >&2
  exit 1
fi

echo "OK: $(curl -fsS http://127.0.0.1:8787/health)"
