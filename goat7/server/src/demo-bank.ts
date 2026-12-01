/**
 * Banco web de mentira para el riel `DEMO_WEBBANK`.
 *
 * Una sola pagina con cuatro pantallas (login, inicio, pago, exito). Sin red: el estado vive en el
 * DOM y el comprobante se genera al enviar. Existe para ejercitar el carril web real del agente
 * (Playwright + Chrome + perfil por cuenta) sin depender de un banco de verdad.
 */
export const DEMO_BANK_HTML = `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>FakeBank Web</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center;
    background: #0f1b2d; color: #16202e;
    font: 16px/1.45 "Segoe UI", system-ui, sans-serif;
  }
  main {
    width: min(420px, calc(100vw - 32px)); background: #f7f9fc;
    border-radius: 14px; padding: 28px; box-shadow: 0 24px 60px rgba(0,0,0,.35);
  }
  h1 { margin: 0 0 20px; font-size: 24px; color: #123a63; }
  label { display: block; margin: 0 0 14px; font-size: 13px; color: #4a5a70; }
  input {
    display: block; width: 100%; margin-top: 6px; padding: 11px 12px;
    border: 1px solid #c6d2e0; border-radius: 8px; font-size: 16px; background: #fff;
  }
  input:focus { outline: 2px solid #2d6cdf; border-color: transparent; }
  button {
    width: 100%; margin-top: 8px; padding: 12px; border: 0; border-radius: 8px;
    background: #1f5fbf; color: #fff; font-size: 16px; font-weight: 600; cursor: pointer;
  }
  button:hover { background: #174a96; }
  .error { color: #a11d1d; font-size: 13px; margin: 0 0 12px; }
  .hint { color: #6b7a8f; font-size: 13px; margin-top: 18px; }
  #opValue { font-size: 20px; font-weight: 700; color: #123a63; letter-spacing: .04em; }
</style>
</head>
<body>
<main>
  <section id="loginScreen">
    <h1 id="loginTitle">FakeBank</h1>
    <label>Usuario <input id="user" autocomplete="off"></label>
    <label>Clave <input id="pass" type="password" autocomplete="off"></label>
    <p id="loginError" class="error" hidden>Usuario o clave incorrectos.</p>
    <button id="loginBtn">Entrar</button>
    <p class="hint">demo / demo1234</p>
  </section>

  <section id="homeScreen" hidden>
    <h1 id="homeTitle">FakeBank · Inicio</h1>
    <p>Sesion iniciada como <strong>demo</strong>.</p>
    <button id="payBtn">Pagar</button>
  </section>

  <section id="payScreen" hidden>
    <h1>Pago</h1>
    <label>Monto <input id="amount" inputmode="decimal" autocomplete="off"></label>
    <label>Cuenta destino <input id="dest" inputmode="numeric" autocomplete="off"></label>
    <label>Clave de operaciones <input id="sessionCode" type="password" autocomplete="off"></label>
    <p id="payError" class="error" hidden>Complete monto, cuenta y clave.</p>
    <button id="sendBtn">Enviar</button>
  </section>

  <section id="okScreen" hidden>
    <h1 id="okTitle">Operación exitosa</h1>
    <p>Nro de operación</p>
    <p id="opValue">—</p>
  </section>
</main>
<script>
(function () {
  var screens = ["loginScreen", "homeScreen", "payScreen", "okScreen"];
  function byId(id) { return document.getElementById(id); }
  function show(id) {
    screens.forEach(function (name) { byId(name).hidden = name !== id; });
  }
  byId("loginBtn").addEventListener("click", function () {
    var ok = byId("user").value.trim() === "demo" && byId("pass").value === "demo1234";
    byId("loginError").hidden = ok;
    if (ok) show("homeScreen");
  });
  byId("payBtn").addEventListener("click", function () {
    show("payScreen");
  });
  byId("sendBtn").addEventListener("click", function () {
    var amount = byId("amount").value.trim();
    var dest = byId("dest").value.trim();
    var code = byId("sessionCode").value.trim();
    if (!amount || !dest || !code) {
      byId("payError").hidden = false;
      return;
    }
    var digits = "";
    for (var i = 0; i < 8; i += 1) digits += String(Math.floor(Math.random() * 10));
    byId("opValue").textContent = "OP-" + digits;
    show("okScreen");
  });
})();
</script>
</body>
</html>
`;
