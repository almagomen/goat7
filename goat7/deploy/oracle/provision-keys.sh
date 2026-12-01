#!/usr/bin/env bash
# ==============================================================================
# GOAT7 — Generación y sincronización de claves criptográficas ECDSA P-256
#
# Configura dos pares independientes ECDSA P-256 (SECP256R1) + SHA-256:
#   1) Firma de órdenes:  ORDER_SIGNING_KEY (privada en servidor) -> SILVER_ORDER_PUBKEY (agente)
#   2) Firma de updates:  UPDATE_SIGNING_KEY (privada en servidor) -> UPDATE_PUBLIC_KEY / SILVER_UPDATE_PUBKEY
#
# Uso:
#   sudo /opt/goat7/deploy/oracle/provision-keys.sh              # Crea claves faltantes y reinicia goat7
#   sudo /opt/goat7/deploy/oracle/provision-keys.sh --rotate     # Rota ambos pares de claves (exige actualizar agentes)
#   sudo /opt/goat7/deploy/oracle/provision-keys.sh --sync-public --no-restart
# ==============================================================================
set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "ERROR: Ejecutá este script como root (sudo $0)" >&2
  exit 1
fi

ROTATE="0"
SYNC_ONLY="0"
RESTART="1"

for arg in "$@"; do
  case "${arg}" in
    --rotate) ROTATE="1" ;;
    --sync-public) SYNC_ONLY="1" ;;
    --no-restart) RESTART="0" ;;
    -h|--help)
      echo "Uso: sudo $0 [--rotate] [--sync-public] [--no-restart]"
      exit 0
      ;;
    *)
      echo "ERROR: Argumento desconocido: ${arg}" >&2
      exit 1
      ;;
  esac
done

ENV_FILE="/etc/goat7/micro.env"
AGENT_PS1="/etc/goat7/agent-keys.ps1"
AGENT_ENV="/etc/goat7/agent-keys.env"
SERVICE_USER="goat7"

if [[ ! -f "${ENV_FILE}" ]]; then
  echo "ERROR: No existe ${ENV_FILE}. Ejecutá primero setup-oracle.sh." >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: Node.js no está instalado." >&2
  exit 1
fi

read_env_val() {
  local key="$1"
  awk -F= -v k="${key}" '$1==k {sub(/^[^=]*=/, ""); print; exit}' "${ENV_FILE}"
}

upsert_env_val() {
  local key="$1"
  local val="$2"
  local tmp
  tmp="$(mktemp)"
  awk -v k="${key}" -v v="${val}" '
    BEGIN { found=0 }
    index($0, k "=") == 1 { print k "=" v; found=1; next }
    { print }
    END { if (!found) print k "=" v }
  ' "${ENV_FILE}" > "${tmp}"
  mv "${tmp}" "${ENV_FILE}"
}

gen_p256_pair() {
  node -e '
    const crypto = require("node:crypto");
    const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", {
      namedCurve: "prime256v1",
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    console.log(Buffer.from(privateKey, "utf8").toString("base64"));
    console.log(Buffer.from(publicKey, "utf8").toString("base64"));
  '
}

derive_public_b64() {
  local priv_raw="$1"
  PRIV_RAW="${priv_raw}" node -e '
    const crypto = require("node:crypto");
    const raw = (process.env.PRIV_RAW || "").trim().replace(/\\n/g, "\n");
    const pem = raw.startsWith("-----BEGIN") ? raw : Buffer.from(raw, "base64").toString("utf8");
    const priv = crypto.createPrivateKey(pem);
    const pubPem = crypto.createPublicKey(priv).export({ type: "spki", format: "pem" });
    console.log(Buffer.from(pubPem, "utf8").toString("base64"));
  '
}

CUR_ORDER_PRIV="$(read_env_val ORDER_SIGNING_KEY)"
CUR_UPDATE_PRIV="$(read_env_val UPDATE_SIGNING_KEY)"
CHANGED="0"

if [[ "${SYNC_ONLY}" != "1" ]]; then
  if [[ "${ROTATE}" == "1" || -z "${CUR_ORDER_PRIV}" || -z "${CUR_UPDATE_PRIV}" ]]; then
    BACKUP_ENV="${ENV_FILE}.bak-keys-$(date +%Y%m%d-%H%M%S)"
    cp -a "${ENV_FILE}" "${BACKUP_ENV}"
    chmod 640 "${BACKUP_ENV}"
    echo "==> Respaldo creado en ${BACKUP_ENV}"
  fi

  if [[ "${ROTATE}" == "1" || -z "${CUR_ORDER_PRIV}" ]]; then
    mapfile -t ORDER_PAIR < <(gen_p256_pair)
    CUR_ORDER_PRIV="${ORDER_PAIR[0]}"
    upsert_env_val "ORDER_SIGNING_KEY" "${CUR_ORDER_PRIV}"
    CHANGED="1"
    echo "==> Generado par ECDSA P-256 para firma de órdenes (ORDER_SIGNING_KEY)."
  else
    echo "==> ORDER_SIGNING_KEY ya presente; se conserva."
  fi

  if [[ "${ROTATE}" == "1" || -z "${CUR_UPDATE_PRIV}" ]]; then
    mapfile -t UPDATE_PAIR < <(gen_p256_pair)
    CUR_UPDATE_PRIV="${UPDATE_PAIR[0]}"
    upsert_env_val "UPDATE_SIGNING_KEY" "${CUR_UPDATE_PRIV}"
    upsert_env_val "UPDATE_PUBLIC_KEY" "${UPDATE_PAIR[1]}"
    CHANGED="1"
    echo "==> Generado par ECDSA P-256 para firma de updates (UPDATE_SIGNING_KEY)."
  else
    echo "==> UPDATE_SIGNING_KEY ya presente; se conserva."
  fi
fi

ORDER_PUB_B64=""
if [[ -n "${CUR_ORDER_PRIV}" ]]; then
  ORDER_PUB_B64="$(derive_public_b64 "${CUR_ORDER_PRIV}")"
fi

UPDATE_PUB_B64=""
if [[ -n "${CUR_UPDATE_PRIV}" ]]; then
  UPDATE_PUB_B64="$(derive_public_b64 "${CUR_UPDATE_PRIV}")"
  if [[ -z "$(read_env_val UPDATE_PUBLIC_KEY)" ]]; then
    upsert_env_val "UPDATE_PUBLIC_KEY" "${UPDATE_PUB_B64}"
    CHANGED="1"
  fi
fi

chown root:"${SERVICE_USER}" "${ENV_FILE}"
chmod 640 "${ENV_FILE}"

PANEL_URL="$(read_env_val PANEL_URL)"
PANEL_URL="${PANEL_URL:-http://127.0.0.1}"
WS_URL="${PANEL_URL/https:\/\//wss://}"
WS_URL="${WS_URL/http:\/\//ws://}"
WS_URL="${WS_URL%/}/device-agent"

# Archivos SOLO CON CLAVES PÚBLICAS para copiar al agente de escritorio (Windows/Linux)
cat > "${AGENT_PS1}" <<EOF
# GOAT7 — Variables públicas para el agente de escritorio (Windows PowerShell)
# Este archivo NO contiene claves privadas; podés copiarlo a tu PC y ejecutar:
#   . .\agent-keys.ps1
#   python -m goat7_agent
\$env:SILVER_PANEL_URL = "${PANEL_URL}"
\$env:SILVER_WS_URL = "${WS_URL}"
\$env:SILVER_ORDER_PUBKEY = "${ORDER_PUB_B64}"
\$env:SILVER_ORDER_ENFORCE = "1"
\$env:SILVER_UPDATE_PUBKEY = "${UPDATE_PUB_B64}"
EOF

cat > "${AGENT_ENV}" <<EOF
# GOAT7 — Variables públicas para el agente de escritorio (formato .env)
SILVER_PANEL_URL=${PANEL_URL}
SILVER_WS_URL=${WS_URL}
SILVER_ORDER_PUBKEY=${ORDER_PUB_B64}
SILVER_ORDER_ENFORCE=1
SILVER_UPDATE_PUBKEY=${UPDATE_PUB_B64}
EOF

chmod 644 "${AGENT_PS1}" "${AGENT_ENV}"
echo "==> Claves públicas exportadas en ${AGENT_PS1} y ${AGENT_ENV}"

if [[ "${RESTART}" == "1" && "${CHANGED}" == "1" ]] && systemctl is-active --quiet goat7.service; then
  systemctl restart goat7.service
  echo "==> goat7.service reiniciado con las claves activas."
fi
