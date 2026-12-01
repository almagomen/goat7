# Silver5-Payments — Functional Spec / Clone Blueprint

> **Nota GOAT7:** este documento describe el producto del vendor a partir del binario original.
> GOAT7 es la reimplementación limpia de esa arquitectura; los nombres `Silver5-Payments.exe`,
> `silver5ai.com` y `SILVER_*` se conservan como referencia histórica y compatibilidad de
> protocolo. El documento maestro del proyecto es `GOAT7.md`.

Derived from static analysis of `Silver5-Payments.exe` (PyInstaller onefile, Python 3.12,
SHA256 `BBD1EF528C3E82BACABCE772EC95B8FF1B1C0813155A56498DB0597FFA7069D9`).
All payload shapes below are taken from bytecode, not from guesses.

---

## 0. What it is

A desktop **payment executor**. The cloud ("micro") owns orders, queues, retries, and bank-specific
flow logic. The `.exe` owns the last mile: it drives a physical Android phone (uiautomator2/adb) or a
local Chrome (Playwright) through the bank app/site, resolves secrets locally, crosses the
irreversible confirm gate, and reports the result.

Split of responsibility:

| Layer | Owns |
|---|---|
| Cloud micro | orders, queue, scheduling, rail selection, step graph, retries, DTO validation, idempotency, 2FA policy |
| `.exe` | device discovery, UI primitives, login/confirm execution, local secret custody, receipt reading, duplicate-send guard, recon capture, updates |

The `.exe` is deliberately **dumb about banks**: it receives generic primitives and declarative
confirm/login specs. It never receives PINs, passwords, TOTP seeds, or session codes.

---

## 1. Build constants

From `_build_env.pyc`:

```
WS_URL             = wss://browser.silver5ai.com/device-agent
APP_VERSION        = v2026.11.26
PANEL_URL          = https://app.silver5ai.com
BUILD_TIMESTAMP    = 2026-11-27T00:52:19Z
BUILD_SHA          = 95c896cbbef0d9e01e3f8e8b7ac856142a70c068
ORDER_SIG_ENFORCE  = False          # phase 1b: log-only
ANIMACIONES_OFF    = True
ORDER_SIGNING_PUBLIC_KEY_PEM = <base64 of EC P-256 public key>
RELEASE_PUBKEY_PEM           = <base64 of updater EC P-256 public key>
```

Derived endpoints:

```
refresh_url = ws→http(WS_URL) + "/token/refresh"   → https://browser.silver5ai.com/device-agent/token/refresh
logout_url  = ...                    "/token/logout" → https://browser.silver5ai.com/device-agent/token/logout
panel_url   = host(WS_URL) with "browser"→"app"    → https://app.silver5ai.com
manifest    = https://descargas.silver5ai.com/desktop/latest.json (+ .sig)
```

Environment overrides exist for dev (`SILVER_WS_URL`, `SILVER_AGENT_TOKEN`, etc.); in a production
build the baked values win where it matters (order signing key, update key).

---

## 2. Identity and auth

### Install identity
`~/Silver5-Payments/install.json` → `{"installId": "<uuid4>"}` created on first run. Sent as
`x-agent-install-id` on every WS handshake.

### Token pair
- **access**: short-lived opaque, sent as `x-agent-token`.
- **refresh**: long-lived opaque, stored in OS keyring, rotated on every refresh.

Keyring entries:
```
Silver5-Refresh-Token            refresh token
Silver5-Agent-Token              legacy static token (dev/CLI)
Silver5-Lemon-TOTP               TOTP seed (legacy Lemon)
Silver5-Credenciales-Device      per-device credential slots
Silver5-Credenciales-Web:<ref>   per-account web credentials
```

### Login paths
1. **Password login** (`silver_api`):
   - `POST /api/v1/auth/login` `{email, password}` → `{requiresSMS2FA, pending2FAToken, hasTOTP}`
   - `POST /api/v1/auth/verify-2fa` `{pending2FAToken, totpCode?, smsCode?}` → `{token, user}`
   - `POST /api/v1/users/me/agent-tokens` `{code}` with `Bearer <session jwt>` → access+refresh pair
2. **Desktop OAuth** (RFC 8252 + PKCE):
   - loopback listener `http://127.0.0.1:<ephemeral>/callback?code&state`
   - verifier 32 random bytes, state 16 random bytes, 30 min timeout
   - `POST /api/v1/auth/desktop/token` `{code, verifier}` → same pair

### Desktop web authorization (recovered from HAR + JS chunk)

The exe opens `{PANEL_URL}/autorizar-app?challenge&state&puerto&equipo` (or `/register?...` for
«crear cuenta») in the system browser. The password/TOTP never pass through the exe.

- `GET /autorizar-app?...`: page. `challenge` is PKCE S256 (43 chars), `state` 22 chars,
  `puerto` loopback, `equipo` host name.
- `POST /api/v1/users/me/2fa/send-email-code` `Bearer <session>` → `{success:true}`; `429` carries
  `remainingSeconds`.
- `POST /api/v1/auth/desktop/authorize` `{challenge,twoFactorCode}` `Bearer <session>` → `{code}`;
  errors `INVALID_CHALLENGE`, `INVALID_2FA`, `RATE_LIMIT`.
- `DELETE /api/desktop-app/authorize-request` → `204`.
- Browser navigates to `http://127.0.0.1:<puerto>/callback?code&state`; the exe exchanges at
  `POST /api/v1/auth/desktop/token {code, verifier}`.

Registration contract (from HAR):

- `GET /register?challenge&state&puerto&equipo`
- `GET /api/auth/registration-state` → `{"state":"open"}`
- `GET /api/v1/legal/active`
- `POST /api/auth/register` with `firstName,lastName,email,password,country,phone,answers,locale,
  acceptedTerms,termsCtaText,dataProcessingAccepted,dataProcessingCtaText,cf-turnstile-response` → 202
- `GET /verificar-email?...`, `POST /api/auth/verify-registration {token}`,
  `POST /api/auth/callback/credentials`, `GET /api/auth/session`.

The loopback callback server enforces `Host: 127.0.0.1:<puerto>`; a wrong `state` gets `400` and the
server keeps waiting. Env overrides honored by the exe: `SILVER_WS_URL`, `SILVER_API_URL`,
`SILVER_PANEL_URL`, `SILVER_AGENT_ID`, `SILVER_AGENT_TOKEN`; a `.env` beside the exe is loaded, but
real environment variables win.

Refresh response shape: `{accessToken, accessExpiresAt, refreshToken, refreshExpiresAt}`.
Access is refreshed proactively when `accessExpiresAt - now <= 60 s`.

Handshake rejection handling (`ws_auth`):
- HTTP 401/403 on WS upgrade → session dead → force login gate.
- HTTP 401/403 on refresh → same, **except** if the body says rate limited.
- Network errors (`status=None`) → keep retrying, do not log out.

---

## 3. WS protocol

Transport: `websockets`, plain JSON frames `{"event": "<name>", "data": {...}}`.

Handshake headers:
```
x-agent-version:    v2026.11.26
x-agent-install-id: <uuid>
x-agent-build-sha:  95c896cb...
x-agent-built-at:   2026-11-27T00:52:19Z
x-agent-os:         win32|darwin|linux
x-agent-id:         <device/agent id>
x-agent-token:      <access token>
```
`open_timeout=15`. Connect uses `additional_headers` with fallback to `extra_headers` (websockets 12
vs 14).

### Inbound events (micro → exe)

| event | data | handling |
|---|---|---|
| `step.execute` | `{executionId, stepId, special?, args?, expected?, primitives?, dryRun?, deviceFingerprint?, captureXml?, collectTimings?, timeoutMs?}` | run on the phone/account, emit `step.result` |
| `queue.status` | `{pending, active, waiting?}` | render queue panel |
| `queue.confirm_required` | `{items:[...], offlineThresholdMs?}` | operator confirm dialog after long disconnect |
| `credentials.needed` | `{secrets:[{ref, kind, label, maxLength?, accountRef?}]}` | render credential slots |
| `accounts.available` | `{accounts, veBanks, railFields, railFieldsByProvider, paymentTwoFactor, bankPackages}` | enable test payments |
| `message.rejected` | `{event, errors, code?}` | route by `event`, downgrade announce if capabilities rejected |
| `execution.finished` | `{status, failureCode?, reference?, currency?, amount?, deviceFingerprint?}` | failure banner + support link |
| `payment.2fa.code` | `{status, remainingSeconds?}` | update code dialog text |
| `payment.2fa.thresholds` | `{...}` | profile view |
| `profile` | `{...}` | profile view |
| `bank-account.banks` | `{banks:[...]}` | add-account form |
| `bank-account.created` | `{accountRef, created, bankLabel?}` | close form, re-render |
| `bank-account.moved` | `{accountRef, providerCode?, bankLabel?, deviceFingerprint, moved}` | close move form |

### Outbound events (exe → micro)

| event | data |
|---|---|
| `step.result` | `{executionId, stepId, ok, reads?, failedIndex?, error?, xml?, captures?, timings?, terminalStatus?, failureReason?, providerPaymentId?}` |
| `queue.confirm` | `{execute:[executionId...], discard:[executionId...]}` |
| `payment.initiate` | `{accountRef, amount, executionRail, dryRun, twoFactorCode?}` |
| `profile.get` | `{}` |
| `payment.2fa.thresholds.set` | `{currency, amount, code?}` (shape inferred from UI; verify) |
| `payment.2fa.request` | `{}` |
| `bank-account.banks` | `{}` |
| `bank-account.move` | `{accountRef, deviceFingerprint}` |
| `bank-account.create` | `{providerCode, deviceFingerprint, label?}` |
| `devices.announce` | `{devices:[{fingerprint, online, packages, serial?, label?, alias?, deviceType?}], capabilities?}` |
| `credentials.loaded` | `{accountRefs:[...]}` |
| `recon.capture` | `{bankSlug, sessionId, paymentIndex, rail?, appVersion, channel?, startUrl?, captures?, done}` |
| `recon.screenshot` | `{bankSlug, sessionId, paymentIndex, seq, jpgB64}` |

`devices.announce` is a **full replacement** of the device set.

Capabilities (only sent if non-empty):
```
payment_2fa
browser
web_session_code
web_select_contains
web_security_questions
```
Downgrade ladder on `message.rejected` for `devices.announce`:
1. drop `payment_2fa`
2. drop the whole `capabilities` field

---

## 4. Payment lifecycle

```
operator → payment.initiate {accountRef, amount, executionRail, dryRun, twoFactorCode?}
micro    → step.execute (login)      → exe → step.result
micro    → step.execute (primitives) → exe → step.result   (repeated)
micro    → step.execute (confirm)    → exe → step.result   (irreversible)
micro    → execution.finished {status: completed|failed, ...}
```

`amount` is a canonical dot-decimal string (`"1000.50"`), no thousands separators. UI formats with
dots for thousands and comma for decimals (`"1.000,50"`).

`executionRail` is an opaque code chosen by the micro (`PAGO_MOVIL_VE`, `TRANSFER_INTRABANK_VE`,
`TRANSFER_INTERBANK_VE`, `TRANSFER_AR`, `TRANSFER_LEMON_AR`, `BREB_KEYS_CO`, …).

2FA gate before sending (`payment_2fa`):
- no rule (`paymentTwoFactor == None`) → old micro → never send `twoFactorCode`.
- `manualPaymentsEnabled == False` → hide/deny manual payments.
- `thresholds[currency]` missing → **require code** (fail closed).
- `amount >= threshold` → require code.
- `method`: `"totp"` or `"email"`.
- If the dialog is cancelled → do not send.
- `payment.2fa.request {}` asks the micro to send an email code.
- `payment.2fa.code {status, remainingSeconds}` updates the dialog.

Rejection codes (`payment.initiate`):
```
TWO_FACTOR_REQUIRED     → ask code again
UPDATE_REQUIRED         → ask code again
INVALID_2FA             → ask code again
RATE_LIMIT              → do not re-ask immediately
TWO_FACTOR_UNAVAILABLE  → do not re-ask
DISABLED                → payments disabled
```

Order signature (phase 1b, log-only):
```
canonical = "v1|externalId|amount|currency|destinationAccount|destinationBankCode|executionRail|signedAt"
verify    = ECDSA P-256 / SHA-256 over UTF-8, base64 signature
max age   = micro-provided; future skew tolerance 60 s
reasons   = valid | no_envelope | no_public_key | missing_signature | bad_signed_at |
            stale | future | bad_signature | verify_error
```

---

## 5. Step contract (STEPPED rail)

`step.execute` dispatch:
- `special == "login"` → `_run_login`
- `special == "confirm"` → `_run_confirm`
- otherwise → `execute_step(driver, primitives, capture_xml=..., collect_timings=...)`

Concurrency:
- one lane per phone fingerprint (`SteppedRunner` cached per device)
- one lane per web account (`acc:<accountRef>`)
- a busy lane rejects the step with `DeviceBusy` (does not queue in the exe)
- `step.execute` for a new step of the same execution discards the previous outbox entry

`step.result` terminal semantics:
- `ok: true` → step done
- `ok: false` + `failedIndex` + `error` → primitive failure; micro decides recovery
- `confirm` with `terminalStatus: "failed"` and `failureReason != "already_sent"` → treated as failure
  for the timeline
- `terminalStatus: "completed"` → success
- `already_sent` is a **success-ish duplicate block**: `ok:true, terminalStatus:"failed",
  failureReason:"already_sent"`; UI does not paint it as failure

Outbox (`step_outbox`): last result per execution, replayed on reconnect.
```
REENVIO_S   = 60     # results sent this close to a disconnect are re-sent
VIDA_S      = 300    # entry lifetime
MAX_REENVIOS= 2
```

### 5.1 Captured real recipe (BDV)

`ws-tap` capture: `C:\capturas\pago-movil-bancamiga.jsonl` (269 frames, 5 payments, account
`467`, package `com.bancodevenezuela.bdvdigital`). Per-execution recipes in
`C:\capturas\pago-movil-bancamiga-steps\`.

Observed sequence, verbatim:

```
open_app        start_app(pkg) + tap_desc("Inicio\nTab 1 of 6", 3, optional)
probe_login     exists_desc("Ver/Esconder Saldo", 12) -> sessionLive
login           only if !sessionLive; typed_fields:
                  pre: tap "Iniciar sesión" -> tap "Ingresa con tu contraseña"
                  formMarker/submit "Aceptar", field index 0 = bdv_pass,
                  homeMarker "Inicio\nTab 1 of 6"
                retried once with identical args after a failed attempt
start_transfer  tap tab, wait menu marker, tap "Cuentas de terceros" |
                "Cuentas otros bancos" | "PagomóvilBDV"
debit_probe     exists_desc("Buscar beneficiarios", 10) -> formBody
                exists_desc("Cuenta a debitar:", 3) -> debitEmpty
pick_debit      only if debitEmpty: tap "Cuenta a debitar:", tap_xpath 0102****
...rail-specific field/amount steps, description always "pago"...
proceed         exists_desc("Confirmar Operación", 20) + value_after checks
confirm         tap "Confirmar", static_credential bdv_pass,
                at2fa/confirm2fa "Aceptar", successText "Comprobante de operación",
                receiptIdDescPrefix "Operación:", requireReceiptId false
receipt         only after completed and not dry-run: screenshot_b64 + Back/Inicio
```

Amounts travel in minor units (`10.00 -> "1000"`). PAGO_MOVIL indexes: 0 document digits,
1 phone, 2 amount, 3 description. Intrabank: 0 account, 1 amount, 2 description. Interbank:
bank prefix `"0134 - "`, document type `V`, indexes 0 account, 1 holder, 2 document,
3 amount, 4 description. `railFieldsByProvider.BANCO_DE_VENEZUELA_VE.TRANSFER_INTRABANK_VE`
replaces the generic fields with a single `destinationAccount` matching `0102\d{16}`.

---

## 6. Primitive engine (`step_executor`)

Each primitive: `{op, args?, readKey?, optional?}`.

Return:
```
{ok: true,  reads: {readKey: value, ...}}
{ok: false, failedIndex: i, error: {type, message}, reads, xml}
```
Optional primitives that fail are skipped (logged), not terminal.
If `collectTimings`: `timings: [{op, ms, ok}]`.
If `captureXml`: `captures: [{index, op, fmt, dataB64}]`, gzip+base64, capped (`CAPTURE_MAX_ITEMS`),
with `dropped` count. XML is scrubbed of credential fields before encoding.

Android driver ops (`DRIVER_OPS`):
```
tap back exists get_text stop_app tap_desc tap_text start_app tap_xpath type_text
wait_gone wait_text tap_center exists_desc tap_id_text get_edittext screen_texts
tap_edittext tap_fraction wait_package scroll_to_end set_clipboard type_edittext
count_edittext scroll_to_desc scroll_to_text tap_child_desc tap_corner_fab
current_package tap_center_text get_edittext_hint exists_desc_prefix type_edittext_hint
select_spinner_option tap_topleft_clickable hide_keyboard_if_shown tap_topright_clickable
```
Mutating ops get captured (subset of the above plus web ops `fill`, `goto`, `click`, `press_sequentially`).

Web driver ops (`browser_driver`):
```
fill goto click exists get_text wait_gone is_visible screen_texts trace_screen
wait_visible select_option screenshot_b64 press_sequentially
```
Selectors: `resource-id`, `text`, `content-desc`, `xpath`; web adds `label_contains`, iframe scope.
Never coordinates except explicit `tap_fraction` / `tap_center` helpers.

---

## 7. Confirm contract (irreversible)

`args` fields (all declared by the micro):

| field | meaning |
|---|---|
| `sendGesture` | `swipe` (default, `swipeButton`/`swipeTrack`) or `tap` (`sendButton` = selector or candidate list) |
| `sendTimeout` | seconds to wait for the send button before touching |
| `sendSettle` | pause between button appearing and touch |
| `sendRetapIfStill` | re-taps if button still on screen (idempotent buttons only) |
| `postSendTapIfPresent` / `postSendTimeout` | selector tapped after send if present (default 3 s) |
| `onSendTimeoutTap` | best-effort tap if the send button never appeared (escape SMS wait screen) |
| `otpFromConsent` | `{smsField, digits, field, submit, dismiss?}` — read SMS code from consent dialog, close it, type into field, submit |
| `successTimeout` | receipt wait (default 30 s) |
| `dismissWhileWaiting` | selector dismissed periodically while waiting |
| `successText` | string or list; success if any appears |
| `successMarker` | alternative marker |
| `failureText` | string or list; explicit failure |
| `receiptButton`, `receiptMarker` | receipt screen probe |
| `receiptIdField` | resource-id containing the operation number (Banesco) |
| `receiptIdDescPrefix` | prefix inside content-desc (BDV `Operación: …`) |
| `receiptIdLabel` | label in screen texts (default `COELSA ID`) |
| `requireReceiptId` | success requires the operation number |
| `abortIfPresent` | `[{selector, reason}]` — abort **before** the sent guard if any is present |
| `twoFa` | `none` / `totp_keypad` / `totp_field` / `otp_boxes` / `static_credential` / `operator` |
| `at2fa` | probe selector for 2FA |
| `keyTemplate` | keypad template (`key-{d}` for Lemon) |
| `twoFaField`, `confirm2fa` | input selector and submit |
| `twoFaSecret` | logical secret ref resolved locally |

Order of operations:
1. `dryRun` → return `{ok:true, failureReason:"dry_run (stepped)"}` before touching anything.
2. `executionId` already in `sent_guard` → `{ok:true, terminalStatus:"failed",
   failureReason:"already_sent"}`.
3. `abortIfPresent` probes → fail with the declared `reason`.
4. Resolve send button (`sendTimeout`, `sendSettle`, `onSendTimeoutTap`).
5. `otpFromConsent` path: read SMS code, dismiss dialog, type code, tap `submit` (no "Permitir" tap).
   Fallback: tap `sendButton`.
6. **Before the irreversible tap/swipe**: `sent_guard.mark(executionId)` (JSONL append + flush + fsync).
7. Send gesture. Then `postSendTapIfPresent`, `sendRetapIfStill`.
8. Wait for `successText` / `successMarker` / `failureText`, dismissing `dismissWhileWaiting`.
9. Conditional 2FA (`_run_2fa_tras_envio`).
10. Read receipt id (`_leer_id_comprobante`), optionally re-read (`_releer_id_comprobante`).
11. Return:
```
{ok: true,  terminalStatus: "completed", providerPaymentId?, captures?}
{ok: false, terminalStatus: "failed", failureReason: <reason>, ...}
```
`requireReceiptId` without an id → `no_receipt` ("verificar en el banco, NO reintentar a ciegas").

Sent guard:
```
path      = ~/Silver5-Recon/.sent-confirms.jsonl
row       = {"executionId": "...", "ts": 1699999999.0}
MAX_ENTRIES = 5000 (atomic compaction by temp file + os.replace)
```

---

## 8. Login contract

`args.method`:
- `pin_keypad` (Lemon): PIN from local config/keyring, typed via keypad template `key-{d}`,
  tolerates the auto-submit stale key.
- `typed_fields` (Bancamiga): `fields:[{selector, secret, frame?}]`; optional `open` spec; submit;
  optional `deviceAuth` TOTP (`otp_boxes` or field + submit); wait `homeMarker`.
- `none` (Banesco): no login.

Secrets are resolved **before** touching the UI. `ConfigError` aborts cleanly if one is missing.
Login failure returns a `login_failed` style error with the screen XML for the micro.

Web login (`WebSteppedRunner._run_login`):
- open URL, wait for form, fill each field with `web:<accountRef>` secret, submit, wait home.
- `method.activeSession {marker, accept}`: previous session still open → tap accept, fail with
  `bank_session_closed` so the micro restarts login.
- `method.securityQuestions {marker, slots, submit, pairs}`: answer with optional keyring pairs;
  failure codes `bank_security_questions`, `bank_security_answers_rejected`.
- `session_code` is held in memory per account; never persisted, never sent to the micro.

---

## 9. Web channel

- Channel name `BROWSER`.
- One fixed thread per account, owning its Playwright and Chrome.
- Persistent profile: `~/Silver5-Payments/browser-profiles/<accountRef>`.
- `launch_persistent_context(channel="chrome", headless=False)`.
- Prefs disable password manager and autofill.
- Steps for the same account are serialized; different accounts run in parallel.
- Lane key: `acc:<accountRef>`.
- Browser closed mid-work → `TargetClosedError`; next job relaunches.
- Missing Chrome/launch failure → `BrowserUnavailable`; payment fails closed.

---

## 10. Credentials custody

`secrets_schema` maps a logical `ref` to keyring storage only. The micro decides ref, kind, label,
maxLength, and widget type. The exe never knows which bank a ref belongs to.

Spec fields: `{ref, kind, label, maxLength?, accountRef?}`.
Kinds drive the UI widget (text, password, PIN, TOTP seed, QR).
Per-device slots are keyed by fingerprint; web slots by `web:<accountRef>`.
`merge_credential_specs(locales, del_micro)` dedupes by `(fingerprint, ref)`, micro wins, phones
first, account-only specs last.

`credentials.loaded {accountRefs}` tells the micro which accounts have local secrets ready.

Scrubbing:
- XML: `EditText` nodes have `text` and `content-desc` blanked.
- HTML: input values blanked.
- Registered runtime secrets (typed PIN, TOTP, SMS code) are redacted from any capture.
- Logs never contain secrets.

---

## 11. Devices

Discovery:
- `adb connect 127.0.0.1:<port>` across BlueStacks ports and `bluestacks.conf`, plus existing
  `adb devices`.
- liveness = a real `adb shell echo ok`, not just a listed serial.
- fingerprint = `settings get secure android_id`; empty → device is **not announced**.
- packages = `pm list packages` ∩ (`BANK_PACKAGES` ∪ micro-supplied packages).
- label = `ro.product.model` or serial.
- type = `EMULATOR` / `PHYSICAL` from `getprop` heuristics (`ro.kernel.qemu`, `ro.hardware`,
  `ro.product.manufacturer`, `ro.build.fingerprint`, serial).

Known bank packages:
```
com.bancamiga                              Bancamiga
com.applemoncash                           Lemon
bancaribe.miconexion                       Bancaribe
com.mercadopago.wallet                     Mercado Pago
com.bancodevenezuela.bdvdigital            BDV
com.mercantilbanco.mercantilmovil          Mercantil
com.banesco.samfbancamovilunificada        Banesco
```

Watchdog:
- `ScanGate`: one scan in flight, requests collapse but the last state is always re-scanned.
- `AdbWatch`: compares raw `adb devices` output between ticks; change → rescan + re-announce.
- Step error `ConnectError`, or `AdbShellError` containing `not found`/`offline` → immediate rescan.

---

## 12. Recon

Two producers:

**Android** (`ReconCaptureWorker`): dumps UI XML per screen while the operator performs a payment
manually. Dedupe by SHA-256, label by focused activity, scrub EditTexts, record app version.

**Web** (`recon_web`): Playwright with an injected JS binding `__silverRecon` that records
actions/navigations, cleans HTML, scrubs inputs, hashes screens ignoring clocks, batches by
bytes/items.

Upload:
```
recon.capture {bankSlug, sessionId, paymentIndex, rail?, appVersion, channel?, startUrl?, captures?, done}
recon.screenshot {bankSlug, sessionId, paymentIndex, seq, jpgB64}
```
`_send_recon_batch` refuses to claim success without a live socket: if there is no WS, the screens
stay local and the UI says so.

Rail catalog (`recon_rieles`) is country/rail metadata; the micro validates the rail against a closed
enum and only whitelisted rails are accepted.

---

## 13. Queue confirm

Trigger: `queue.confirm_required` after a disconnect longer than `offlineThresholdMs` (default 30 s).
Reason: during the outage the operator may have paid manually; replaying the queue would double-pay.

Behavior:
- `items` is the complete held list (empty = none left).
- Dialog opens automatically once per reconnection (`_confirm_prompted`), later only updates; the
  panel offers reopening.
- Operator selects which to execute; unchecked are discarded.
- Reply: `queue.confirm {execute:[...], discard:[...]}`.
- No answer → items expire server-side; **never executed without confirmation**.

---

## 14. Updater

Manifest: `https://descargas.silver5ai.com/desktop/latest.json` + detached `.sig`.
Verification: ECDSA P-256/SHA-256 with the baked `RELEASE_PUBKEY_PEM`; SHA-256 of the artifact must
match.
Anti-downgrade: `released_at` must be newer than `BUILD_TIMESTAMP`; `min_built_at` forces update.
Install: Windows `.bat` swap + relaunch marker; macOS `.sh`; dev/sandbox builds no-op.

---

## 15. Local state map

```
~/Silver5-Payments/
  install.json                       install UUID
  logs/agent.log                     main log
  logs/login.log                     auth log
  browser-profiles/<accountRef>/     Chrome profile per web account

~/Silver5-Recon/
  .sent-confirms.jsonl               irreversible-send guard
  <session>/                          Android recon dumps + manifest.json + zip
```

Keyring:
```
Silver5-Refresh-Token
Silver5-Agent-Token
Silver5-Lemon-TOTP
Silver5-Credenciales-Device
Silver5-Credenciales-Web:<accountRef>
```

---

## 16. Security gates (what a clone must preserve)

1. **Secrets never leave the host.** PIN/password/TOTP seed/session code are resolved locally and
   never appear in `step.result`, logs, captures, or recon.
2. **Irreversible-send guard is written before the tap**, fsynced, and survives crashes.
3. **Dry-run short-circuits before any mutation.**
4. **`abortIfPresent` is checked before the send guard.**
5. **`requireReceiptId` fails closed**: no operation number → `no_receipt`, no blind retry.
6. **Order signature** over a byte-exact canonical string, verified before the confirm gate when
   enforcement is on. Public key is baked, not env-swappable in prod.
7. **Update signature** with a separate baked key; no unsigned or downgrade installs.
8. **Fail closed on missing browser/device/credential**; never guess.
9. **Queue never executes without explicit operator confirmation after an outage.**
10. **Capability negotiation is additive and downgrade-safe**; an old micro never gets an unknown
    field it would reject wholesale.

---

## 17. Clone blueprint

### 17.1 Server (micro)

Minimum viable service:
- Auth: password + 2FA + desktop PKCE + device token issue/refresh/rotate/logout.
- Device registry keyed by `android_id`; stores packages, type, label, online, capabilities.
- Account registry: `accountRef`, `providerCode`, `bankLabel`, `channel`, `rails`, `deviceFingerprint`.
- Order queue with per-account/per-device serialization, retries, idempotency keys.
- Step graph per rail: `login` → primitives → `confirm` → `receipt`.
- DTO validation with strict whitelists (unknown fields reject the whole message).
- Order signing service (ECDSA P-256), canonical string identical to the client.
- Update manifest signer.
- Recon ingestion.

### 17.2 Client

Modules and responsibilities:

```
agent_ws          connect, handshake, backoff, 401 handling, event dispatch, outbox replay
auth              password/2FA, desktop PKCE, token pair, keyring
device_registry   adb discovery, fingerprint, packages, type, announce, watchdogs
stepped_runner    per-device lane, driver cache, login/confirm, 2FA, receipt, sent guard
web_runner        per-account thread, Playwright, web login/confirm, operator prompt
step_executor     primitive whitelist, reads, captures, timings, scrubbing
drivers           Android uiautomator2 driver, Playwright driver
secrets           ref→keyring slots, per-device and per-account isolation
recon             Android XML capture, web action capture, batching, upload
queue_confirm     operator confirmation dialog after outage
ui                Qt cockpit: queue, accounts, credentials, payments, recon, profile, logs
updater           signed manifest, artifact check, swap, relaunch
support           failure banner + panel report URL
```

### 17.3 Minimal event loop

```
connect
  announce devices
  flush outbox
loop:
  on step.execute:
    pick lane (deviceFingerprint or current phone; acc:<ref> for web)
    if busy: step.result {ok:false, error:{type:"DeviceBusy"}}
    run special or primitives
    persist result to outbox
    send step.result
    remove outbox entry on next step of same execution
  on queue.confirm_required:
    show dialog, reply queue.confirm
  on execution.finished:
    if failed and failureCode != already_sent: red banner + report link
```

### 17.4 Data contracts to freeze first

1. `step.execute` / `step.result` (including optional fields and strict-whitelist behavior).
2. `confirm.args` (the full table above).
3. `login.args` per method kind.
4. `devices.announce` + capabilities downgrade ladder.
5. `credentials.needed` spec shape.
6. `payment.initiate` + 2FA rejection codes.
7. `execution.finished` status/failure codes.
8. Recon batch shape.

---

## 18. Known gaps / next probes

- Exact `payment.2fa.thresholds.set` payload (UI method not yet disassembled).
- Exact `queue.status.waiting` item fields beyond `destinationHolder`, `destinationAccount`,
  `currency`, `amount`, `reference`.
- `recon.capture` full optional field set per channel.
- `bank-account.banks` catalog item fields (`providerCode`, `name`, `appPackage`, `installedOn`).
- Whether `step.result.captures` uses `{index, op, fmt, data}` or `{seq, op, fmt, b64}` exactly
  (transport helper `_encode_capture` needs a final read).
- Server-side retry/timeout policy is not in the binary; must be inferred from client tolerances
  (`STEP_ESPERA_CHEQUEO_S=30`, `U2_LENTO_S=5`, confirm `successTimeout=30`, outbox `60/300/2`).
