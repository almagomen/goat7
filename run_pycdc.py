import subprocess, os

ROOT = r'Silver5-Payments.exe_extracted'
OUT = r'analysis_decomp'
EXE = r'tools\pycdc\build\pycdc.exe'
os.makedirs(OUT, exist_ok=True)

MODULES = ['agent_core', 'agent_meta', 'agregar_cuenta', 'amount', 'animaciones',
           'browser_driver', 'browser_runtime', 'chrome_locator', 'collector',
           'desktop_auth', 'devices', 'device_names', 'device_view', 'env_config',
           'field_normalize', 'keep_awake', 'lanzadores_lentos', 'operator_prompt',
           'order_signature', 'payment_2fa', 'perfil', 'queue_confirm', 'queue_view',
           'recon_rieles', 'recon_web', 'secrets_schema', 'sent_guard', 'silver_api',
           'step_executor', 'step_outbox', 'support_link', 'tls_certs', 'token_store',
           'twofa', 'twofa_entry', 'updater', 'ws_auth', 'driver', 'app_qt']

for m in MODULES:
    p = os.path.join(ROOT, m + '.pyc')
    if not os.path.exists(p):
        p = os.path.join(ROOT, 'PYZ.pyz_extracted', m + '.pyc')
    r = subprocess.run([EXE, p], capture_output=True)
    with open(os.path.join(OUT, m + '.py'), 'wb') as f:
        f.write(r.stdout)
    with open(os.path.join(OUT, m + '.err'), 'wb') as f:
        f.write(r.stderr)
    print(f'{m:20} out={len(r.stdout):7} err={len(r.stderr):5}')
