import marshal, types, sys

path = sys.argv[1]
data = open(path, 'rb').read()
for skip in (16, 12, 0):
    try:
        code = marshal.loads(data[skip:])
        break
    except Exception:
        code = None
if code is None:
    raise SystemExit('no load')
print('names:', code.co_names)
for c in code.co_consts:
    if isinstance(c, types.CodeType):
        print('CODE', c.co_name)
    else:
        print(repr(c))
