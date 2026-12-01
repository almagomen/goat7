import marshal, dis, sys, os, types, json

ROOT = r'Silver5-Payments.exe_extracted'
OUT = r'analysis_strings'
os.makedirs(OUT, exist_ok=True)

APP_MODULES = [
    'agent_core', 'agent_meta', 'agregar_cuenta', 'amount', 'animaciones',
    'browser_driver', 'browser_runtime', 'chrome_locator', 'collector',
    'desktop_auth', 'devices', 'device_names', 'device_view', 'env_config',
    'field_normalize', 'keep_awake', 'lanzadores_lentos', 'operator_prompt',
    'order_signature', 'payment_2fa', 'perfil', 'queue_confirm', 'queue_view',
    'recon_rieles', 'recon_web', 'secrets_schema', 'sent_guard', 'silver_api',
    'step_executor', 'step_outbox', 'support_link', 'tls_certs', 'token_store',
    'twofa', 'twofa_entry', 'updater', 'ws_auth', 'driver',
]

def load_code(path):
    data = open(path, 'rb').read()
    # pyc header is 16 bytes for 3.7+
    for skip in (16, 12, 0):
        try:
            return marshal.loads(data[skip:])
        except Exception:
            continue
    raise ValueError('cannot load ' + path)

def walk(code, path, depth=0, acc=None):
    if acc is None:
        acc = {'strings': [], 'names': [], 'codes': []}
    acc['codes'].append((path, code.co_name, code.co_firstlineno, code.co_argcount, code.co_varnames))
    for c in code.co_consts:
        if isinstance(c, str):
            acc['strings'].append(c)
        elif isinstance(c, types.CodeType):
            walk(c, path + '.' + c.co_name, depth + 1, acc)
        elif isinstance(c, (bytes, bytearray)):
            acc['strings'].append('BYTES:' + c[:120].hex())
        elif isinstance(c, (int, float, complex, bool, type(None))):
            pass
        elif isinstance(c, tuple):
            for x in c:
                if isinstance(x, str):
                    acc['strings'].append(x)
    acc['names'].extend(code.co_names)
    return acc

def main():
    summary = {}
    for name in APP_MODULES:
        candidates = [
            os.path.join(ROOT, name + '.pyc'),
            os.path.join(ROOT, 'PYZ.pyz_extracted', name + '.pyc'),
        ]
        path = next((p for p in candidates if os.path.exists(p)), None)
        if not path:
            print('MISSING', name)
            continue
        try:
            code = load_code(path)
        except Exception as e:
            print('FAIL', name, e)
            continue
        acc = walk(code, name)
        seen = set()
        strings = []
        for s in acc['strings']:
            if s not in seen:
                seen.add(s)
                strings.append(s)
        names = list(dict.fromkeys(acc['names']))
        summary[name] = {
            'path': path,
            'size': os.path.getsize(path),
            'functions': [(p, n, ln, ac, list(v)) for (p, n, ln, ac, v) in acc['codes']],
            'strings': strings,
            'names': names,
        }
        with open(os.path.join(OUT, name + '.txt'), 'w', encoding='utf-8') as f:
            f.write('=== FUNCTIONS ===\n')
            for p, n, ln, ac, v in acc['codes']:
                f.write(f'{p}  line={ln} args={ac} vars={v}\n')
            f.write('\n=== NAMES ===\n')
            for n in names:
                f.write(n + '\n')
            f.write('\n=== STRINGS ===\n')
            for s in strings:
                f.write(repr(s) + '\n')
    with open(os.path.join(OUT, '_summary.json'), 'w', encoding='utf-8') as f:
        json.dump(summary, f, indent=1, ensure_ascii=False)
    for name, s in summary.items():
        print(f'{name:22} size={s["size"]:7} funcs={len(s["functions"]):3} strings={len(s["strings"]):5}')

if __name__ == '__main__':
    main()
