import marshal, dis, sys, os, types, io

def load_code(path):
    data = open(path, 'rb').read()
    for skip in (16, 12, 0):
        try:
            return marshal.loads(data[skip:])
        except Exception:
            pass
    raise ValueError(path)

def iter_codes(code, prefix=''):
    yield prefix + code.co_name, code
    for c in code.co_consts:
        if isinstance(c, types.CodeType):
            yield from iter_codes(c, prefix + code.co_name + '.')

path = sys.argv[1]
pat = sys.argv[2] if len(sys.argv) > 2 else None
out_path = sys.argv[3] if len(sys.argv) > 3 else None

buf = io.StringIO()
old = sys.stdout
sys.stdout = buf
try:
    code = load_code(path)
    if pat:
        for q, c in iter_codes(code):
            if pat.lower() in q.lower():
                print('=' * 70)
                print('QUALNAME', q, 'line', c.co_firstlineno, 'args', c.co_argcount)
                print('consts:', [x for x in c.co_consts if not isinstance(x, types.CodeType)])
                dis.dis(c)
    else:
        for q, c in iter_codes(code):
            print(f'{q:70} line={c.co_firstlineno:5} args={c.co_argcount} names={len(c.co_names)} consts={len(c.co_consts)}')
finally:
    sys.stdout = old

text = buf.getvalue()
if out_path:
    with open(out_path, 'w', encoding='utf-8') as f:
        f.write(text)
    print('wrote', out_path, len(text))
else:
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    print(text)
