# FakeBank · banco de prueba para el camino Android

APK de mentira (`com.silver5.fakebank`) para ejercitar el agente real (uiautomator2 + adb) sin
depender de una app bancaria. No usa red: todo el estado vive en la actividad.

Pantallas: login → home → pago → confirmación → OTP → éxito.

## Compilar e instalar

Requiere Android SDK (`aapt2`, `d8`, `zipalign`, `apksigner`, `adb`) y JDK 17+. El script busca el
SDK en `%LOCALAPPDATA%\Android\Sdk` o en `ANDROID_HOME`.

```powershell
cd silver5\tools\fakebank
.\build.ps1            # compila y firma
.\build.ps1 -Install   # además instala en el emulador/dispositivo conectado
```

El APK queda en `build\fakebank.apk`. La keystore de debug se genera sola en `build\debug.keystore`.

Instalar a mano:

```powershell
adb -s emulator-5554 install -r build\fakebank.apk
adb -s emulator-5554 shell am start -W -n com.silver5.fakebank/.MainActivity
```

## Credenciales

Usuario `demo`, clave `demo1234`. El OTP es cualquier código de 6 dígitos: la app no valida TOTP, sólo
longitud. El comprobante siempre es `OP-12345678`.

## Resource ids

Los ids se declaran en `res\values\ids.xml` y el agente los usa con el nombre completo
(`com.silver5.fakebank:id/<nombre>`), porque uiautomator2 3.x no resuelve ids cortos.

| Pantalla | Id | Uso |
|---|---|---|
| login | `user`, `pass`, `loginBtn` | login tipado con secretos del llavero |
| home | `homeTitle`, `payBtn` | marcador de sesión y entrada a pago |
| pago | `amount`, `dest`, `sendBtn` | monto y cuenta destino |
| OTP | `otp`, `otpBtn` | campo y confirmación 2FA |
| éxito | `okTitle`, `opLabel`, `opValue` | texto de éxito y comprobante |

Los `EditText` llevan `hint` (`Usuario`, `Clave`, `Monto`, `Cuenta destino`, `Código`), que el driver
usa como fallback cuando no hay id.

## Riel del micro

`DEMO_FAKEBANK` en `silver5/server/src/rails.ts` construye tres steps:

1. `login` con `typed_fields` (`stub_user`, `stub_pass`) y `homeMarker` en `homeTitle`.
2. `login` con primitivas: tap `payBtn`, `type_edittext_hint` en `Monto` y `Cuenta destino`.
3. `confirm`: tap `sendBtn`, `totp_field` sobre `otp`, tap `otpBtn`, éxito en `Operación exitosa` y
   comprobante tras la etiqueta `Nro de operación`.

Prueba de punta a punta (micro en 8799 con `SEED_DEMO=1`, emulador desbloqueado):

```powershell
python silver5\agent\scripts\emulator_test.py
```
