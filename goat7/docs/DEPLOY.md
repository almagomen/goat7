# Despliegue del micro

Runbook para dejar GOAT7 corriendo fuera de la máquina de desarrollo: servicio, TLS, datos
persistentes, backups, health, upgrade y restore. El binario del agente se despliega aparte; acá
se cubre el servidor.

---

## 1. Topología

```
Internet
  │  443/TLS
  ▼
Caddy / nginx  ──►  micro Node (127.0.0.1:8787)
  │                    │
  │                    ├─ SQLite  DB_PATH
  │                    ├─ KYC_DIR, RECON_DIR, UPDATE_DIR
  │                    └─ binance-master.key (junto a la DB)
  │
  └── /device-agent (WS, mismo puerto)
```

- El micro escucha en `127.0.0.1` y el proxy termina TLS. No expongas `8787` directo.
- El agente entra por `wss://<dominio>/device-agent`; el resto del panel es HTTPS normal.
- Un solo proceso por base SQLite. Si necesitás varias instancias, mové rate limiting y sesiones a
  un backend compartido antes.
- Disco persistente para `DB_PATH`, `KYC_DIR`, `RECON_DIR`, `UPDATE_DIR` y la clave maestra.

---

## 2. Variables de producción

Mínimo para arrancar:

```powershell
$env:PORT="8787"
$env:DB_PATH="D:\goat7\data\goat7.db"
$env:KYC_DIR="D:\goat7\data\kyc"
$env:RECON_DIR="D:\goat7\data\recon"
$env:UPDATE_DIR="D:\goat7\data\updates"
$env:ADMIN_TOKEN="<token largo y aleatorio>"
$env:LOG_LEVEL="info"
$env:PANEL_URL="https://panel.tudominio.com"
$env:BINANCE_MASTER_KEY="<base64 de 32 bytes>"
$env:SEED_DEMO="0"
$env:DEV_2FA_CODE=""
$env:DEV_EMAIL_CODE=""
```

Correo:

```powershell
$env:EMAIL_PROVIDER="resend"
$env:EMAIL_API_KEY="re_..."
$env:EMAIL_FROM="GOAT7 <avisos@tudominio.com>"
$env:EMAIL_CODE_COOLDOWN_SEC="30"
$env:EMAIL_CODE_TTL_MIN="10"
$env:EMAIL_CODE_FILE="D:\goat7\data\email-codes.log"
```

Cobros, si aplica:

```powershell
$env:STRIPE_SECRET_KEY="sk_live_..."
$env:STRIPE_WEBHOOK_SECRET="whsec_..."
$env:BILLING_AUTO_APPROVE="0"
```

Generar la clave maestra de Binance (una vez; si la perdés, las claves guardadas no se descifran):

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Reglas:

- `ADMIN_TOKEN` distinto por entorno y rotado si hubo fuga. No es la sesión del negocio.
- Nunca `SEED_DEMO=1` ni `DEV_2FA_CODE`/`DEV_EMAIL_CODE` en producción.
- `BILLING_AUTO_APPROVE=1` sólo en demo; en producción las facturas las confirma admin o el webhook.
- Guardá el `.env` o las variables del servicio con permisos del usuario que corre el proceso.

---

## 3. Servicio en Windows (NSSM)

```powershell
nssm install GOAT7Micro "C:\Program Files\nodejs\node.exe"
nssm set GOAT7Micro AppDirectory "C:\goat7\server"
nssm set GOAT7Micro AppParameters "--experimental-strip-types src/index.ts"
nssm set GOAT7Micro AppEnvironmentExtra "PORT=8787" "DB_PATH=D:\goat7\data\goat7.db" "KYC_DIR=D:\goat7\data\kyc" "RECON_DIR=D:\goat7\data\recon" "UPDATE_DIR=D:\goat7\data\updates" "ADMIN_TOKEN=<token>" "EMAIL_PROVIDER=resend" "EMAIL_API_KEY=<clave>" "EMAIL_FROM=GOAT7 <avisos@tudominio.com>" "PANEL_URL=https://panel.tudominio.com" "BINANCE_MASTER_KEY=<base64>" "BINANCE_AGENT_SAPI=1" "LOG_LEVEL=info"
nssm set GOAT7Micro AppStdout "D:\goat7\logs\micro.out.log"
nssm set GOAT7Micro AppStderr "D:\goat7\logs\micro.err.log"
nssm set GOAT7Micro AppRotateFiles 1
nssm set GOAT7Micro AppRotateOnline 1
nssm set GOAT7Micro AppRotateBytes 10485760
nssm set GOAT7Micro Start SERVICE_AUTO_START
nssm start GOAT7Micro
```

Sin NSSM, el Programador de tareas sirve con “Al iniciar el sistema”, cuenta de servicio y
reinicio ante fallo. El proceso debe arrancar con `AppDirectory` en `goat7\server`.

## 4. Servicio en Linux (systemd)

```ini
# /etc/systemd/system/goat7.service
[Unit]
Description=GOAT7 micro
After=network.target

[Service]
Type=simple
User=goat7
WorkingDirectory=/opt/goat7/server
EnvironmentFile=/etc/goat7/micro.env
ExecStart=/usr/bin/node --experimental-strip-types src/index.ts
Restart=always
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/var/lib/goat7 /var/log/goat7
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now goat7
sudo journalctl -u goat7 -f
```

---

## 5. Proxy TLS

Caddy:

```
panel.tudominio.com {
    encode gzip
    reverse_proxy 127.0.0.1:8787
}
```

nginx:

```nginx
server {
    listen 443 ssl http2;
    server_name panel.tudominio.com;
    client_max_body_size 6m;

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location /device-agent {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 3600s;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}
```

`X-Forwarded-For` alimenta el rate limiting por IP y las sesiones. Si el proxy no lo manda, todo
cae en una sola IP.

Restringí `/admin/*` a tu IP o a una red VPN en el proxy; el token no reemplaza el control de red.

---

## 6. Health y watchdog

```powershell
Invoke-RestMethod https://panel.tudominio.com/health
```

Respuesta sana: `200` con `ok=true`, `db="ok"` y `migration` igual a la última migración del
código. Si la DB falla, responde `503`. Monitoreá:

- proceso vivo y `/health` cada 60 s;
- `devicesOnline` para detectar agentes caídos;
- errores en el log (`[email-code]`, `[notify]`, `[binance]`);
- espacio en disco de `DB_PATH` y `RECON_DIR`.

El health no expone secretos ni datos de negocio; se puede dejar público detrás del proxy.

---

## 7. Backup

El script copia la DB con `VACUUM INTO` (consistente con el micro escribiendo), la clave maestra y
los directorios de datos, verifica `integrity_check`, escribe `manifest.json` con SHA-256 y poda
los respaldos viejos.

```powershell
cd C:\goat7\server
$env:DB_PATH="D:\goat7\data\goat7.db"
$env:KYC_DIR="D:\goat7\data\kyc"
$env:RECON_DIR="D:\goat7\data\recon"
$env:UPDATE_DIR="D:\goat7\data\updates"
$env:BACKUP_DIR="E:\backups\goat7"
node --experimental-strip-types scripts\backup.ts --keep 14
```

Programar a diario con el Programador de tareas (cuenta con lectura a los datos) y copiar
`E:\backups\goat7` fuera de la máquina. Un respaldo que vive en el mismo disco no es respaldo.

Verificación semanal:

```powershell
Get-Content E:\backups\goat7\<fecha>\manifest.json
```

Debe traer `db.sha256`, filas y directorios con tamaño. El script ya corta si `integrity_check`
falla.

## 8. Restore

1. Detené el servicio (`nssm stop GOAT7Micro` o `systemctl stop goat7`).
2. Confirmá el respaldo: `manifest.json` presente y `db.sha256` legible.
3. Restaurá:

```powershell
cd C:\goat7\server
$env:DB_PATH="D:\goat7\data\goat7.db"
$env:KYC_DIR="D:\goat7\data\kyc"
$env:RECON_DIR="D:\goat7\data\recon"
$env:UPDATE_DIR="D:\goat7\data\updates"
node --experimental-strip-types scripts\backup.ts --restore E:\backups\goat7\goat7-2026-11-30_03-00-00
```

4. El restore renombra la DB actual a `goat7.db.pre-restore-<fecha>` y borra `-wal`/`-shm`
   viejos. Si la DB estaba en uso y pasaste `--force`, puede quedar inconsistente: no lo hagas con
   el servicio arriba.
5. Arrancá el servicio y verificá `/health`, login y una cuenta con adjunto KYC.
6. Si algo falla, volvé atrás renombrando el `.pre-restore-*` a `goat7.db` con el servicio
   detenido.

---

## 9. Upgrade

1. Backup manual (`npm run backup`).
2. Detené el servicio.
3. Reemplazá el código (`git pull` o copia) y corré `npm ci --omit=dev` en `goat7\server`.
4. Arrancá: las migraciones corren solas al abrir la DB.
5. Verificá `/health` (`migration` nuevo), login, panel y una operación de lectura.
6. Si falla, detené, restaurá el backup y volvé al código anterior.

Las migraciones son aditivas; no hay rollback automático de esquema. El restore del backup es el
rollback.

---

## 10. Checklist de seguridad

- [ ] TLS con certificado válido y HSTS en el proxy.
- [ ] `8787` cerrado en el firewall; sólo 443/80.
- [ ] `ADMIN_TOKEN` fuerte, distinto de demo, guardado como secreto.
- [ ] `/admin/*` restringido por IP/VPN en el proxy.
- [ ] `SEED_DEMO=0`, `DEV_2FA_CODE` y `DEV_EMAIL_CODE` vacíos.
- [ ] `EMAIL_PROVIDER` real; los códigos de email no se escriben en `EMAIL_CODE_FILE` cuando hay proveedor.
- [ ] `BINANCE_MASTER_KEY` respaldada aparte; sin ella las claves Binance no se recuperan.
- [ ] `KYC_DIR` y la DB con permisos del usuario del servicio, no del grupo `Users`.
- [ ] Backups diarios fuera de la máquina y restore probado.
- [ ] Rotación de logs activa.
- [ ] Stripe webhook con `STRIPE_WEBHOOK_SECRET`; sin secreto no se aceptan eventos.
- [ ] Una sola instancia del micro por DB (rate limiting y sesiones son por proceso).

---

## 11. Problemas comunes

| Síntoma | Causa probable | Fix |
|---|---|---|
| `/health` 503 `db=error` | DB bloqueada, corrupta o sin permisos | revisar log, `integrity_check`, restaurar backup |
| Agente no conecta | proxy sin upgrade WS o ruta mal | `location /device-agent` con `Upgrade`/`Connection` |
| Todos los límites pegan juntos | proxy sin `X-Forwarded-For` | agregar header en el proxy |
| Códigos no llegan | `EMAIL_PROVIDER` vacío o clave inválida | probar `sendEmailNow`, revisar log de entrega |
| Facturas quedan pendientes | falta confirmar admin o webhook | `POST /admin/invoices/confirm` o revisar Stripe |
| KYC da 500 al guardar | `KYC_DIR` sin permisos o disco lleno | crear directorio y dar escritura al servicio |
| Restore falla con “DB en uso” | micro corriendo | detener el servicio; `--force` sólo como último recurso |
