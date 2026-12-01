# Manual de operación — GOAT7

Este documento enseña a usar el panel, configurarlo y operarlo. Está escrito para alguien que
nunca vio la aplicación. Cada paso dice qué hacer, qué debería aparecer y qué hacer si no aparece.

La aplicación tiene tres piezas:

| Pieza | Qué es | Dónde vive |
|---|---|---|
| Panel | La pantalla web que usas tú | `http://127.0.0.1:8787/panel` |
| Micro | El servidor que guarda datos, órdenes y configuración | `goat7\server` |
| Agente | El programa que maneja teléfonos/emuladores para pagar en bancos | `goat7\agent` |

Para aprender y probar no necesitas Binance ni teléfono. El modo demo ya está instalado.

---

## 1. Abrir y cerrar el panel

### Abrir

1. Abre la carpeta `C:\Users\almag\Documents\bicicleta\Android\silver\goat7`.
2. Haz doble clic en **`ABRIR-PANEL.cmd`**.
3. Espera unos segundos. Se abre el navegador en el panel.
4. Si el navegador no se abre solo, entra manualmente a:

   ```text
   http://127.0.0.1:8787/panel
   ```

La primera vez puede tardar hasta 15 segundos. Las siguientes veces abre en 2 o 3 segundos porque el
servidor queda corriendo en segundo plano.

### Entrar

| Campo | Valor demo |
|---|---|
| Email | `demo@goat7.local` |
| Contraseña | `demo1234` |
| Código 2FA (si lo pide) | `000000` |

El código `000000` es solo para el modo demo. En producción no existe.

### Cerrar

Cerrar la pestaña del navegador **no apaga** el servidor. Para apagarlo:

1. Haz doble clic en **`DETENER-PANEL.cmd`**.
2. Espera el mensaje "Detenido el proceso...".
3. Presiona Enter para cerrar la ventana.

### Dónde quedan los datos del demo

```text
goat7\data\demo\
├── goat7.db          base de datos
├── panel.env           configuración editable
├── email-codes.log     códigos de email (solo demo)
├── kyc\                documentos KYC
├── recon\              capturas del agente
├── updates\            archivos del updater
├── panel.out.log       salida del servidor
└── panel.err.log       errores del servidor
```

Si borras la carpeta `data\demo` con el panel apagado, vuelves a empezar de cero. No lo hagas si ya
cargaste datos que quieres conservar.

### Configuración del demo

Abre `goat7\data\demo\panel.env` con Notepad. Ahí puedes pegar claves de Binance, email o Stripe.
Después de editarlo, cierra el panel con `DETENER-PANEL.cmd` y vuelve a abrirlo con
`ABRIR-PANEL.cmd`.

---

## 2. Mapa de la pantalla

A la izquierda está el menú. Arriba a la derecha está el botón **Avisos** con un número: son
notificaciones sin leer.

| Menú | Para qué sirve |
|---|---|
| **Inicio** | Resumen y lista de configuración pendiente |
| **Binance** | Conectar cuentas, ver permisos y la IP de salida |
| **Órdenes** | Órdenes P2P, estado de pago y botón para pagar |
| **Chats** | Conversaciones por orden y acciones (marcar pagada, liberar, cancelar) |
| **Anuncios** | Anuncios P2P, precios, pausas y mensajes automáticos |
| **Métricas** | Números de operación |
| **Pagos** | Integraciones banco–Binance, límites, pausas y reintentos |
| **Recon** | Capturas de pantalla y XML que manda el agente |
| **Suscripción** | Plan, créditos, facturas y cancelación |
| **Equipo** | Operadores, contraseña, 2FA, sesiones y auditoría |
| **Compliance** | Verificación KYC |
| **Mi cuenta** | Perfil, cambio de email y avisos |
| **Admin** | Consola separada con token para KYC, correos y auditoría global |
| **Ajustes** | Resumen de cuenta y atajos |

Cada pantalla tiene un botón **Actualizar** o similar. El panel no se actualiza solo: cuando cambias
algo en Binance o en el teléfono, pulsa Actualizar para verlo.

---

## 3. Primer recorrido guiado (20 minutos, sin claves)

Haz esto en orden. No necesitas Binance ni teléfono.

### Paso 1 — Revisar Inicio

1. Entra al panel.
2. Mira la tarjeta **Configuración**. Dice `0 de 4 listos`.
3. Los pasos son:

   - Cuenta de Binance
   - Bot de posicionamiento
   - Pagos automáticos (con 4 subpasos)
   - Mensajes automáticos

4. Más abajo están las tarjetas de Completadas, Canceladas y Volumen. En demo están en cero.
5. El botón **Conectar Binance** lleva a la pantalla de cuentas.

Todavía no conectes nada. El orden correcto se explica en la sección 4.

### Paso 2 — Completar el perfil

1. Menú **Mi cuenta**.
2. En **Datos personales** escribe nombre, apellido, teléfono, país (`VE`) y zona horaria
   (`America/Caracas`).
3. Si eres Dueño, también puedes cambiar el nombre del negocio.
4. Pulsa **Guardar perfil**.
5. Debe aparecer un aviso verde: "Perfil actualizado".

### Paso 3 — Cambiar la contraseña (opcional en demo)

1. Menú **Equipo**.
2. Busca el panel de contraseña.
3. Escribe la contraseña actual (`demo1234`) y la nueva dos veces.
4. Guarda.

Si cambias la contraseña, anótala. El manual ya no sirve con `demo1234`.

### Paso 4 — Activar 2FA (opcional, necesita teléfono)

1. Menú **Equipo**.
2. Pulsa **Configurar 2FA**.
3. Aparece un secreto y un código `otpauth://`.
4. Instala Google Authenticator o Authy en tu teléfono.
5. Agrega la cuenta escaneando el código o escribiendo el secreto.
6. Escribe el código de 6 dígitos que muestra la app.
7. Pulsa confirmar.
8. **Guarda los 10 códigos de recuperación** que aparecen una sola vez.

Sin esos códigos, si pierdes el teléfono, pierdes el acceso. Guárdalos fuera del computador.

### Paso 5 — Enviar un KYC de prueba

1. Menú **Compliance**.
2. El plan demo permite el nivel 1 (Identidad).
3. Llena:

   - Nivel: 1 — Identidad
   - Nombre legal
   - Tipo de documento: Cédula
   - Número de documento
   - Documento escaneado: una foto o PDF de menos de 3 MB
   - País: `VE`
   - Teléfono

4. Pulsa **Enviar KYC**.
5. El estado queda **pendiente**.

Para aprobarlo necesitas la consola Admin (paso 6).

### Paso 6 — Entrar a la consola Admin

1. Menú **Admin**.
2. Escribe el token:

   ```text
   dev-admin-token
   ```

3. Pulsa **Entrar**.
4. Verás tres pestañas: **KYC**, **Outbox** y **Auditoría**.
5. En KYC aparece tu envío pendiente.
6. Abre el documento con el botón de descarga.
7. Escribe una nota, por ejemplo "documento legible".
8. Pulsa **Aprobar**.
9. Vuelve a **Compliance** y actualiza: el nivel 1 debe decir **aprobado**.

El token de Admin es distinto de la contraseña. En producción se cambia con `ADMIN_TOKEN`.

### Paso 7 — Revisar la suscripción

1. Menú **Suscripción**.
2. Verás el plan actual, los días restantes, los créditos y los límites.
3. En **Planes** están Básico y Pro. El cobro se hace con créditos de operación.
4. En **Facturas** aparece el historial.
5. No pulses cancelar todavía si quieres seguir probando.

### Paso 8 — Hacer un backup

1. Cierra el panel con `DETENER-PANEL.cmd`.
2. Haz doble clic en **`BACKUP-PANEL.cmd`**.
3. Espera. Debe decir algo como:

   ```text
   backup: ...\goat7\backups\demo\goat7-2026-...
   db: ... KiB sha256=...
   filas: businesses=1 users=1 orders=0
   master key: no presente
   ```

4. Abre `goat7\backups\demo\` y confirma que existe la carpeta con `manifest.json`.
5. Vuelve a abrir con `ABRIR-PANEL.cmd`.

Ese backup contiene la base, los KYC, el recon y el updater. Si más adelante conectas Binance,
también incluye `binance-master.key`.

---

## 4. Conectar Binance (cuando tengas claves)

Esto ya es operación real. Hazlo solo cuando tengas una cuenta de Binance con permiso P2P.

### 4.1 Preparar la clave maestra

La clave maestra cifra las API keys dentro del servidor. Se genera una sola vez.

1. Abre PowerShell.
2. Ejecuta:

   ```powershell
   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
   ```

3. Copia el resultado, por ejemplo `kK9...=`.
4. Abre `goat7\data\demo\panel.env` con Notepad.
5. Pega:

   ```text
   BINANCE_MASTER_KEY=kK9...=
   ```

6. Guarda el archivo.
7. Reinicia el panel con `DETENER-PANEL.cmd` y `ABRIR-PANEL.cmd`.

Si pierdes esa clave, las API keys guardadas no se pueden descifrar y hay que volver a conectarlas.
El backup la incluye automáticamente.

### 4.2 Ver la IP de salida

1. Menú **Binance**.
2. En **IP de egreso** aparece la IP que Binance verá.
3. Pulsa **Copiar**.

Si dice "no configurada", el servidor no pudo detectarla. En ese caso agrega en `panel.env`:

```text
EGRESS_IP=203.0.113.10
```

Reinicia y vuelve a mirar. Esa IP debe ser fija. Si tu internet cambia de IP, la clave de Binance
dejará de funcionar.

### 4.3 Crear la API key en Binance

1. Entra a Binance con la cuenta de comercio P2P.
2. Perfil → **API Management** → **Create API**.
3. Nombre: `GOAT7`.
4. Verifica con 2FA.
5. Permisos:

   - **Enable Reading**: sí
   - **Enable Spot & Margin Trading**: no hace falta para P2P
   - **Enable Withdrawals**: **no**
   - **Permitir acceso P2P / merchant**: sí, si tu cuenta lo muestra

6. Restringe la IP: pega la IP de egreso del panel.
7. Guarda.
8. Copia la **API Key** y el **Secret**. El secret se muestra una sola vez.

### 4.4 Conectar en el panel

1. Menú **Binance**.
2. Llena **Conectar cuenta**:

   - Nombre: por ejemplo `Principal`
   - Usuario de Binance: opcional
   - Moneda: `USDT`
   - Exchange: `BINANCE`
   - API Key
   - API Secret

3. Pulsa **Conectar**.
4. La cuenta aparece en **Tus cuentas**.
5. Entra a la cuenta y revisa los chips:

   - **IP**: debe decir Sí
   - **Trading**: puede decir Sí o No; para P2P no es obligatorio
   - **Retiros**: debe decir **No**

6. Pulsa **Actualizar ahora**. Debe aparecer "último poll" con fecha y sin error.
7. Pulsa **Refrescar permisos**.
8. Vuelve a **Inicio**: el paso **Cuenta de Binance** debe estar en hecho.

### 4.5 Si falla

| Mensaje | Qué significa | Qué hacer |
|---|---|---|
| `BINANCE_AUTH` | Clave o secret incorrectos | Copiar de nuevo, sin espacios |
| IP no permitida | La IP del servidor no coincide | Revisar `EGRESS_IP` y la restricción en Binance |
| `canWithdraw` | La clave permite retiros | Crear otra clave sin retiros |
| Sin órdenes | La cuenta no tiene P2P o el poll falló | Revisar permisos P2P y volver a pollear |

Nunca actives retiros en la API key. El panel no los necesita.

---

## 5. Órdenes

### Ver órdenes

1. Menú **Órdenes**.
2. Elige la cuenta en el selector.
3. La tabla muestra:

   - Orden
   - Tipo (BUY/SELL)
   - Monto
   - Precio
   - Método de pago
   - Contraparte
   - Estado de pago
   - Estado de la orden

4. Pulsa **Actualizar ahora** en la cuenta para forzar una lectura nueva.

### Estados de pago

| Estado | Significado |
|---|---|
| `pending` | Todavía no se inició el pago |
| `paying` | El agente está pagando |
| `paid` | Pago confirmado |
| `failed` | Falló; revisa el error |
| `needs_details` | Faltan datos de la cuenta destino |

### Pagar una orden a mano

1. En la fila de la orden, pulsa **Pagar**.
2. Elige la integración (banco + método).
3. Completa los campos que pida el riel:

   - Teléfono
   - Cédula/RIF
   - Banco
   - Monto
   - Concepto/referencia

4. Pulsa **Iniciar pago**.
5. La orden pasa a **paying**.
6. El agente ejecuta los pasos en el teléfono.
7. Cuando termina, sube el comprobante y la orden pasa a **paid**.

No pagues dos veces la misma orden. El panel bloquea el segundo intento, pero revisa antes.

---

## 6. Chats

1. Menú **Chats**.
2. Elige la cuenta.
3. A la izquierda están las conversaciones; a la derecha los mensajes.
4. Escribe abajo y pulsa **Enviar**.

El mensaje se guarda en la cola. Para que salga hacia Binance hace falta una de estas dos cosas:

- un **puente** configurado con `CHAT_BRIDGE_URL`, o
- un **agente** que consuma la cola de chat.

Sin puente ni agente, el mensaje queda en estado pendiente. Es correcto: el micro no inventa una
API de chat que Binance no publica.

### Acciones de orden desde el chat

Según el tipo y estado aparecen botones:

| Botón | Cuándo aparece | Qué hace |
|---|---|---|
| **Marcar pagada** | Orden BUY en TRADING | Encola `mark-as-paid` |
| **Liberar activos** | Orden SELL en TRADING | Encola `release-asset` |
| **Cancelar orden** | Orden en TRADING | Encola `cancel` |

Esas acciones también necesitan puente o agente para llegar a Binance. En **Pagos → Acciones de
orden** puedes ver la cola, reintentar o marcarlas completadas.

---

## 7. Anuncios

1. Menú **Anuncios**.
2. Elige la cuenta.
3. Pulsa **Sincronizar** para traer los anuncios que ya existen en Binance.

### Crear un anuncio

Llena **Crear anuncio**:

| Campo | Qué poner |
|---|---|
| Tipo | **Venta** si vendes USDT; **Compra** si compras |
| Par | `USDT` / `VES` |
| Precio | Precio por USDT |
| Métodos de pago | Nombres separados por coma, ej. `Pago móvil, BDV` |
| Mínimo | Monto mínimo en VES |
| Máximo | Monto máximo en VES |
| Margen % | Solo si activas auto precio |
| Piso / techo | Límites del precio automático |
| Auto precio | Reprecio con la referencia |

Pulsa **Crear anuncio**.

El anuncio queda local y se encola la acción `publish`. El estado pasa a **pending** hasta que el
transporte lo publique:

- puente (`CHAT_BRIDGE_URL`), o
- Agent SAPI directo (`BINANCE_AGENT_SAPI=1`), o
- agente que recoja la cola.

Con Agent SAPI, los métodos de pago deben existir en Binance con el mismo nombre. Si no coinciden,
la acción falla y muestra los nombres disponibles.

### Precio y pausa

- En la tabla, cambia el precio y pulsa **Guardar**. Encola `update_price`.
- **Pausar** encola `updateStatus 3`.
- **Activar** encola `updateStatus 1`.
- **Acciones de anuncios** muestra la cola, intentos y error. Puedes **Reintentar** o **Completar**.

### Referencias de precio

1. Pulsa **Recalcular desde órdenes** para calcular con órdenes completadas.
2. O carga un precio manual y pulsa **Guardar referencia**.

El auto precio usa esa referencia más el margen, respetando piso y techo.

### Mensajes automáticos

1. Baja hasta **Mensajes automáticos**.
2. Hay un evento por cada plantilla (orden nueva, pago enviado, etc.).
3. Marca **Activo**.
4. Edita el texto.
5. Variables disponibles:

   ```text
   {orderNumber} {counterparty} {cryptoAmount} {asset} {fiatAmount} {fiat} {price}
   ```

6. Pulsa **Guardar**.

Cuando el plan incluye mensajes automáticos, el micro los encola al cambiar el estado de una orden.

### Activar Agent SAPI directo

1. Abre `goat7\data\demo\panel.env`.
2. Agrega:

   ```text
   BINANCE_AGENT_SAPI=1
   ```

3. Reinicia el panel.
4. La cuenta debe tener permiso de merchant P2P.
5. Crea un anuncio pequeño y mira **Acciones de anuncios**.

Si el anuncio pasa a `active` con `advNo` y `last_synced_at`, el modo directo funciona.

---

## 8. Pagos automáticos

Esta pantalla conecta un método de pago de Binance con una cuenta bancaria y un riel.

### Requisito previo

Las **cuentas bancarias** no se crean en el panel. Las registra el agente cuando vincula un
dispositivo y detecta las apps de banco. Hasta que eso no ocurra, la pantalla dice:

> Todavía no hay cuentas bancarias. El agente las registra al vincular un dispositivo.

### Crear una integración

1. Menú **Pagos**.
2. En **Vincular método** elige:

   - Cuenta Binance
   - Cuenta bancaria
   - Riel (por ejemplo Pago Móvil)
   - Método de pago (debe coincidir con el nombre de Binance)
   - Límite diario
   - Límite semanal
   - Límite por orden
   - Auto pago: No al principio

3. Pulsa **Vincular método**.

### Probar

1. Haz un pago manual desde **Órdenes**.
2. Revisa que la orden pase a `paying`.
3. Revisa el teléfono: el agente debe abrir el banco y ejecutar.
4. Si funciona, activa **Auto pago** en la tabla de integraciones.
5. Baja los límites antes de activarlo. Empieza con montos pequeños.

### Pausas

1. En **Pausas**, elige integración o "todas".
2. Escribe el motivo.
3. Fecha/hora hasta cuándo.
4. Pulsa **Pausar**.

Para reanudar, pulsa **Levantar** en la fila de la pausa.

### Retenidos

Si un pago queda retenido por falta de confirmación, aparece en **Retenidos**. Revisa el motivo y
el tiempo. Cuando vence, el barrido lo libera o lo falla según corresponda.

---

## 9. Recon

1. Menú **Recon**.
2. Aparecen las sesiones que manda el agente: banco, riel, pagos y capturas.
3. Pulsa **Abrir**.
4. Verás:

   - Pasos XML de cada pago.
   - Capturas de pantalla.
   - Versión de la app.

Esto sirve para crear recetas de bancos nuevos. Cuando un banco cambia sus pantallas, corres una
sesión de recon y ajustas los selectores del agente.

Hoy solo Banco de Venezuela (BDV) tiene receta completa. Los demás bancos usan un flujo genérico de
login + confirmación hasta que captures sus pantallas.

---

## 10. Suscripción y créditos

1. Menú **Suscripción**.
2. La tarjeta superior muestra:

   - Plan
   - Estado (`trial`, `active`, `expired`, `cancelled`)
   - Días restantes
   - Créditos
   - Vencimiento
   - Cuentas Binance usadas / límite
   - Anuncios usados / límite

3. **Planes** muestra Básico y Pro. Pulsa el botón del plan para iniciar el checkout.
4. Si el pago es manual, aparecen instrucciones y un botón **Ya pagué / actualizar**.
5. Si Stripe está configurado, aparece **Abrir pasarela**.
6. **Cancelar al vencimiento** mantiene el acceso hasta la fecha de fin.
7. **Reactivar suscripción** deshace la cancelación.
8. **Facturas** lista los movimientos.
9. **Créditos** muestra el libro: altas, consumos y ajustes.

Los créditos se consumen por operación. Si el saldo llega a cero, el panel avisa y las operaciones
que cuestan créditos se bloquean.

---

## 11. Equipo y seguridad

### Operadores

1. Menú **Equipo**.
2. Si eres Dueño o Admin, verás **Operadores**.
3. Pulsa **Crear operador**.
4. Llena email, nombre y rol:

   - `owner`: todo, incluido facturación y equipo
   - `admin`: operación y configuración, sin cambiar de dueño
   - `operator`: órdenes, chats y pagos

5. El sistema genera una contraseña temporal.
6. Cópiala y entrégala. El operador debe cambiarla al entrar.

### Sesiones

1. En **Sesiones** ves los accesos activos.
2. Pulsa **Revocar** para cerrar una sesión.
3. Al cambiar contraseña o resetear, se revocan todas.

### Auditoría

1. En **Auditoría** están los últimos eventos del negocio.
2. Cada línea tiene fecha, actor, acción y detalle.

### 2FA

Ya se explicó en el recorrido. Si pierdes el teléfono:

1. Usa uno de los 10 códigos de recuperación.
2. Si no los tienes, pide a un Admin que desactive el 2FA desde la consola Admin.
3. Si nadie puede entrar, hay que restaurar la base o editar la DB con el servicio detenido.

---

## 12. Compliance (KYC)

1. Menú **Compliance**.
2. El plan define cuántos niveles puedes enviar:

   - Nivel 1: identidad
   - Nivel 2: domicilio
   - Nivel 3: origen de fondos

3. Llena el formulario y adjunta el documento.
4. El archivo se guarda en `KYC_DIR` con permisos restringidos.
5. La base guarda el SHA-256 del archivo.
6. Un Admin revisa en **Admin → KYC**.
7. Si se rechaza, puedes volver a enviar el mismo nivel con la corrección.

Formatos permitidos: JPG, PNG, WEBP o PDF. Tamaño máximo: 3 MB.

---

## 13. Consola Admin

Es una consola separada del negocio. Se entra con `ADMIN_TOKEN`, no con la contraseña del usuario.

### KYC

- Lista envíos pendientes.
- Descarga el documento.
- Escribe notas.
- Aprueba o rechaza.

### Outbox

- Lista correos/avisos en cola.
- Muestra estado, intentos y último error.
- **Procesar cola** intenta entregar ahora.

Si un correo queda en `failed`, revisa `EMAIL_PROVIDER`, `EMAIL_API_KEY` y `EMAIL_FROM`.

### Auditoría

- Eventos globales de todos los negocios.
- Útil para investigar un pago o un acceso.

### Seguridad

- En producción, restringe `/admin/*` por IP en el proxy.
- Cambia `ADMIN_TOKEN` por un valor largo y aleatorio.
- No compartas el token por chat ni lo guardes en el repositorio.

---

## 14. Mi cuenta y avisos

1. Menú **Mi cuenta**.
2. **Datos personales**: perfil y negocio.
3. **Cambiar email**: pide la contraseña actual. El cambio es inmediato.
4. **Avisos**: lista de notificaciones.
5. **Preferencias**: elige qué avisos quieres por email o WhatsApp.

El botón **Avisos** de arriba a la derecha muestra el número sin leer.

---

## 15. Configuración real (fuera del demo)

El demo usa `data\demo`. Producción usa otra base y otras claves. No mezcles las dos.

### Opción A — archivo `.env`

1. Entra a `goat7\server`.
2. Copia `.env.example` como `.env`.
3. Edita `.env` con Notepad.
4. Arranca con:

   ```powershell
   cd C:\Users\almag\Documents\bicicleta\Android\silver\goat7\server
   npm run start:env
   ```

El archivo `.env` no se sube a ningún lado. Si lo pierdes, vuelve a crear las claves.

### Variables mínimas de producción

```text
PORT=8787
PANEL_URL=https://panel.tudominio.com
DB_PATH=D:\goat7\data\goat7.db
KYC_DIR=D:\goat7\data\kyc
RECON_DIR=D:\goat7\data\recon
UPDATE_DIR=D:\goat7\data\updates
ADMIN_TOKEN=<token largo>
BINANCE_MASTER_KEY=<base64 de 32 bytes>
SEED_DEMO=0
BILLING_AUTO_APPROVE=0
```

Variables que deben quedar vacías en producción:

```text
DEV_2FA_CODE=
DEV_EMAIL_CODE=
```

### Email real (Resend)

1. Crea cuenta en Resend.
2. Verifica el dominio con los registros SPF/DKIM.
3. Configura:

   ```text
   EMAIL_PROVIDER=resend
   EMAIL_API_KEY=re_...
   EMAIL_FROM=GOAT7 <avisos@tudominio.com>
   ```

4. Reinicia.
5. Prueba **¿Olvidaste tu contraseña?** con un correo real.
6. Revisa **Admin → Outbox**.

Con proveedor configurado, el código ya no se escribe en `email-codes.log`.

### Stripe

1. Crea cuenta Stripe.
2. Copia la clave secreta de test: `sk_test_...`.
3. Configura:

   ```text
   STRIPE_SECRET_KEY=sk_test_...
   STRIPE_WEBHOOK_SECRET=whsec_...
   ```

4. Para probar en local:

   ```powershell
   stripe listen --forward-to http://127.0.0.1:8787/api/v1/billing/webhook/stripe
   ```

5. Copia el `whsec_...` que imprime el CLI.
6. Haz un checkout con la tarjeta `4242 4242 4242 4242`.
7. Verifica factura `paid`, plan activo y créditos.
8. Para producción, usa claves `sk_live_...`, el endpoint
   `https://panel.tudominio.com/api/v1/billing/webhook/stripe` y los eventos:

   - `checkout.session.completed`
   - `checkout.session.async_payment_succeeded`

### Binance

Ya explicado en la sección 4. Para anuncios directos agrega:

```text
BINANCE_AGENT_SAPI=1
```

Chat y acciones de orden siguen necesitando puente o agente. Agent SAPI no expone esas escrituras.

### Puente del vendor

Si tienes el puente que habla el contrato del vendor:

```text
CHAT_BRIDGE_URL=http://127.0.0.1:9000
CHAT_BRIDGE_TOKEN=<token>
```

El puente tiene prioridad sobre Agent SAPI para anuncios y es el único camino completo para chat,
`mark-as-paid`, `release-asset` y `cancel` sin agente.

---

## 16. Agente y teléfono

El agente es lo que realmente abre el banco y paga. Requisitos:

- Python 3.11+
- Google Chrome
- `adb` en el PATH
- Un teléfono Android o emulador con depuración USB
- El micro corriendo

### Instalar

```powershell
cd C:\Users\almag\Documents\bicicleta\Android\silver\goat7\agent
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
python -m goat7_agent
```

El agente apunta a `ws://127.0.0.1:8787/device-agent`. Si usas otro puerto:

```powershell
$env:SILVER_WS_URL="ws://127.0.0.1:8799/device-agent"
python -m goat7_agent
```

### Vincular el teléfono

1. Activa **Opciones de desarrollador** y **Depuración USB**.
2. Conecta el teléfono.
3. Ejecuta:

   ```powershell
   adb devices
   ```

4. Debe aparecer el serial como `device`.
5. Abre el agente.
6. El agente detecta el teléfono y lo registra en el micro.
7. En el panel, el dispositivo aparece en la configuración.

### Cuentas bancarias

1. En el agente, abre la sección de bancos.
2. Ejecuta el reconocimiento del banco.
3. El agente registra la cuenta con su `accountRef` y sus rieles.
4. Vuelve al panel → **Pagos**: ya puedes vincular el método.

### Recon de un banco nuevo

1. En el agente, inicia una sesión de recon.
2. Haz el login y un pago de prueba en el teléfono.
3. El agente sube XML y capturas.
4. En el panel → **Recon**, abre la sesión.
5. Con esos pasos se escribe la receta del banco.

---

## 17. Operación diaria

### Al empezar el día

1. Abre el panel.
2. Revisa **Avisos**.
3. Revisa **Inicio**: configuración y números.
4. Revisa **Binance**: cuentas activas, último poll, errores.
5. Revisa **Pagos**: integraciones activas, pausas y retenidos.
6. Revisa **Órdenes**: pagos `failed` o `needs_details`.

### Durante el día

1. Atiende **Chats**.
2. Verifica que los pagos pasen de `paying` a `paid`.
3. Si una orden falla, revisa el error y reintenta.
4. No actives auto pago con montos altos sin haber probado.

### Al cerrar

1. Revisa que no queden pagos `paying` viejos.
2. Revisa **Acciones de orden** y **Acciones de anuncios**.
3. Haz backup si cambiaste configuración o cargaste documentos.
4. Cierra el panel con `DETENER-PANEL.cmd` si no lo necesitas.

### Una vez por semana

1. Backup completo.
2. Revisa **Auditoría**.
3. Revisa **Suscripción**: créditos y vencimiento.
4. Revisa sesiones activas y revoca las que no reconozcas.
5. Prueba un pago pequeño de punta a punta.

---

## 18. Backup y restauración

### Backup

1. Panel detenido (recomendado).
2. Doble clic en `BACKUP-PANEL.cmd`.
3. Verifica en `backups\demo\` que exista la carpeta nueva.
4. Abre `manifest.json` y confirma `integrity_check: ok` (el script ya lo valida).
5. Copia la carpeta a otro disco o a la nube.

El backup incluye:

- Base de datos (`VACUUM INTO`)
- `binance-master.key` si existe
- KYC
- Recon
- Updates

### Restaurar

1. Detén el panel.
2. Abre PowerShell en `goat7\server`.
3. Ejecuta, cambiando la ruta por la carpeta real:

   ```powershell
   $env:DB_PATH="C:\Users\almag\Documents\bicicleta\Android\silver\goat7\data\demo\goat7.db"
   $env:KYC_DIR="C:\Users\almag\Documents\bicicleta\Android\silver\goat7\data\demo\kyc"
   $env:RECON_DIR="C:\Users\almag\Documents\bicicleta\Android\silver\goat7\data\demo\recon"
   $env:UPDATE_DIR="C:\Users\almag\Documents\bicicleta\Android\silver\goat7\data\demo\updates"
   npm run restore -- "C:\Users\almag\Documents\bicicleta\Android\silver\goat7\backups\demo\goat7-2026-11-30_20-00-00" --force
   ```

4. El restore renombra la base anterior y copia la del backup.
5. Abre el panel y verifica datos.

Si el backup trae `binance-master.key`, se restaura junto a la base. Sin esa clave, las API keys no
se descifran.

---

## 19. Problemas comunes

| Síntoma | Causa probable | Solución |
|---|---|---|
| El navegador dice "no se puede acceder" | El micro no está corriendo | `ABRIR-PANEL.cmd` |
| `EADDRINUSE` en el log | Ya hay otro proceso en el puerto | `DETENER-PANEL.cmd` o cambiar `PORT` |
| El panel abre pero no carga datos | Token vencido | Cerrar sesión y entrar de nuevo |
| "ruta admin inexistente" | URL equivocada | Usar el menú Admin del panel |
| No llegan correos | Proveedor mal configurado | Revisar Outbox y `EMAIL_*` |
| Binance dice IP no permitida | IP de salida cambió | Actualizar `EGRESS_IP` y la clave |
| Anuncio queda en `pending` | No hay puente ni Agent SAPI | Configurar uno de los dos |
| Acción de anuncio `failed` | Método de pago no coincide | Revisar nombres en Binance |
| Pago queda en `paying` | El agente no ejecutó | Revisar teléfono, agente y logs |
| No aparecen cuentas bancarias | El agente no vinculó el dispositivo | Revisar `adb devices` y el agente |
| KYC no aparece en Admin | Estado distinto de pending | Filtrar o revisar Compliance |
| 2FA no acepta el código | Reloj del teléfono desviado | Sincronizar hora o usar recuperación |

Los logs están en:

```text
goat7\data\demo\panel.out.log
goat7\data\demo\panel.err.log
```

---

## 20. Glosario

| Término | Significado |
|---|---|
| **Micro** | El servidor Node que guarda todo |
| **Agente** | El programa que maneja el teléfono |
| **Riel** | La forma concreta de pago de un banco (Pago Móvil, transferencia) |
| **Integración** | Vínculo entre método de Binance, cuenta bancaria y riel |
| **advNo** | Número de anuncio de Binance P2P |
| **Poll** | Lectura periódica de órdenes desde Binance |
| **Outbox** | Cola de correos/avisos por enviar |
| **Recon** | Captura de pantallas y XML para crear recetas de bancos |
| **KYC** | Verificación de identidad |
| **Entitlement** | Límite o permiso que da el plan |
| **Agent SAPI** | API de Binance para que un agente publique anuncios P2P |
| **Puente** | Servicio externo que habla el contrato de chat/órdenes del vendor |

---

## 21. Estado actual y pendientes

### Ya funciona

- Login, sesiones, 2FA, recuperación de contraseña.
- Panel completo con todas las secciones.
- Conexión Binance, permisos, poll de órdenes.
- Anuncios: listar, publicar, precio, pausa y reanudar con Agent SAPI.
- Cola de acciones de anuncios y de órdenes.
- Pagos automáticos con integraciones, límites y pausas.
- Chats: lectura, envío a cola, acciones.
- Suscripción, créditos, facturas.
- Equipo, roles, auditoría, sesiones.
- KYC con adjuntos y revisión admin.
- Backup y restore validados.
- Demo con un clic y configuración por archivo.

### Pendiente de tu lado

- Claves reales de Binance con permiso P2P/merchant.
- Cuenta de Resend y dominio verificado.
- Cuenta de Stripe y webhook.
- Teléfono o emulador con la app del banco.
- Capturas de recon de bancos distintos de BDV.
- Fondos pequeños para una orden real.
- Claves del updater si vas a publicar actualizaciones.

### Pendiente de código

- El agente Python todavía no consume las colas de chat, órdenes y anuncios desde el micro.
  Mientras tanto, esas colas necesitan el puente o un worker nuevo.
- Las recetas de bancos distintos de BDV son genéricas.
- El updater no se probó con un swap real.

Cuando quieras cerrar esa parte, hacen falta capturas reales de Binance y de cada banco. Sin capturas
no se pueden escribir selectores que funcionen.

---

## 22. Atajos de archivos

| Archivo | Qué es |
|---|---|
| `ABRIR-PANEL.cmd` | Arranca el demo y abre el navegador |
| `DETENER-PANEL.cmd` | Apaga el demo |
| `BACKUP-PANEL.cmd` | Backup del demo |
| `data\demo\panel.env` | Configuración del demo |
| `data\demo\goat7.db` | Base de datos del demo |
| `backups\demo\` | Backups del demo |
| `server\.env.example` | Plantilla de configuración real |
| `docs\DEPLOY.md` | Runbook de producción |
| `server\README.md` | Contrato HTTP y variables |
