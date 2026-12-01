import struct, re, math, collections

p = r'Silver5-Payments.exe'
b = open(p, 'rb').read()
print('size', len(b))
tail = b[-256:]
print('tail ascii:', repr(tail[-160:]))
markers = [b'MEI\x0c\x0b\x0a\x0b\x0e', b'PYINSTALLER', b'pyinstaller', b'python3', b'python311',
           b'node.exe', b'BUN', b'deno', b'tauri', b'BSJB', b'.NET', b'mscoree', b'Nullsoft',
           b'NSIS', b'Inno Setup', b'electron', b'Electron', b'asar', b'7z\xbc\xaf\x27\x1c',
           b'PK\x03\x04', b'Rar!', b'WEBVIEW2', b'WebView2']
for m in markers:
    idx = b.find(m)
    print(m[:20], '->', hex(idx) if idx >= 0 else 'none', 'count', b.count(m))

def ent(x):
    if not x:
        return 0
    c = collections.Counter(x)
    n = len(x)
    return -sum(v / n * math.log2(v / n) for v in c.values())

print('--- overlay entropy ---')
for off in [0x5EE00, 0x60000, 0x100000, 0x1000000, 0x4000000, 0x8000000, len(b) - 0x1000000]:
    print(hex(off), 'entropy %.2f' % ent(b[off:off + 65536]), b[off:off + 16].hex())

print('--- embedded PE scan (first 64MB) ---')
hits = 0
for m in re.finditer(rb'MZ', b[:0x4000000]):
    o = m.start()
    if o == 0:
        continue
    try:
        pe = int.from_bytes(b[o + 0x3c:o + 0x40], 'little')
        if 0 < pe < 0x1000 and b[o + pe:o + pe + 4] == b'PE\0\0':
            print('embedded PE at', hex(o), 'machine', hex(int.from_bytes(b[o + pe + 4:o + pe + 6], 'little')))
            hits += 1
            if hits > 30:
                print('...truncated')
                break
    except Exception:
        pass
print('hits', hits)
