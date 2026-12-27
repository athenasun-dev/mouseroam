#!/bin/sh
# SPDX-License-Identifier: MPL-2.0
set -eu
cd "$(dirname "$0")"
# MOUSEROAM_ICON=fallback forces the public artwork even in a private checkout.
python3 - <<'PY'
from pathlib import Path
from struct import pack
from subprocess import check_call, check_output, DEVNULL
import fcntl
import json

folder = Path('target/icon')
iconset = folder / 'MouseRoam.iconset'
iconset.mkdir(parents=True, exist_ok=True)
# The macOS and Windows build scripts may invoke this generator concurrently.
lock = (folder.parent / '.desktop-icon.lock').open('a')
fcntl.flock(lock, fcntl.LOCK_EX)
source = check_output(['swift', 'native/macos/AppIcon.swift', '--source', folder], text=True).rstrip('\n')
def resize(size, path):
    check_call(['sips', '-z', str(size), str(size), source, '--out', path], stdout=DEVNULL)
for size in [16, 32, 128, 256, 512]:
    resize(size, iconset / f'icon_{size}x{size}.png')
    resize(size * 2, iconset / f'icon_{size}x{size}@2x.png')
check_call(['iconutil', '-c', 'icns', iconset, '-o', folder / 'MouseRoam.icns'])
for size in [20, 24, 40, 48, 64, 96]:
    resize(size, folder / f'mo-{size}.png')

fields = json.loads(check_output(['node', 'version.mjs', '--json']))
product, base, revision = fields['version'], fields['base'], fields['revision']
major, minor, patch = map(int,base.split('.'))
hi,lo = major*65536+minor, patch*65536+revision
def align(data):
    return data + bytes((-len(data)) % 4)
def resource(kind, identifier, data):
    header = pack('<IIHHHHIHHII', len(data), 32, 0xffff, kind, 0xffff, identifier, 0, 0x30, 0, 0, 0)
    return header + align(data)
sizes = [16,20,24,32,40,48,64,96,128,256]
ico = group = pack('<HHH', 0, 1, len(sizes))
images = b''
res = resource(0, 0, b'')
for index, size in enumerate(sizes, 1):
    path = folder / f'MouseRoam.iconset/icon_{size}x{size}.png' if size in [16,32,128,256] else folder / f'mo-{size}.png'
    png = path.read_bytes()
    entry = pack('<BBBBHHI', size % 256, size % 256, 0, 0, 1, 32, len(png))
    ico += entry + pack('<I', 6 + 16 * len(sizes) + len(images))
    group += entry + pack('<H', index)
    images += png
    res += resource(3, index, png)
(folder / 'MouseRoam.ico').write_bytes(ico + images)
res += resource(14, 1, group)

# Win32 VERSIONINFO for the Explorer Details tab. All nested records are DWORD-aligned.
def wide(s):
    return (s + chr(0)).encode('utf-16le')
def block(key, value=b'', children=(), text=True):
    data = align(pack('<HHH', 0, len(value)//2 if text else len(value), int(text)) + wide(key))
    data += value
    for child in children:
        data = align(data) + child
    return pack('<H', len(data)) + data[2:]
for name, desc in [('MouseRoam','MouseRoam'), ('MouseRoamPet','MouseRoam Desktop Pet'),
                   ('MouseRoamSession','MouseRoam Session'), ('WinInput','MouseRoam Input'), ('PairStore','MouseRoam Pairing')]:
    fields = dict(ProductName='MouseRoam', FileDescription=desc, InternalName=name,
                  OriginalFilename=name+'.exe', ProductVersion=product, FileVersion=base+'.'+str(revision))
    strings = block('040904B0', children=[block(k,wide(v)) for k,v in fields.items()])
    translation = block('Translation',pack('<HH',0x409,1200),text=False)
    fixed = pack('<13I',0xfeef04bd,0x10000,hi,lo,hi,lo,0x3f,2 if product != base else 0,0x40004,1,0,0,0)
    version = block('VS_VERSION_INFO',fixed,[block('StringFileInfo',children=[strings]),
                    block('VarFileInfo',children=[translation])],False)
    (folder / (name+'.res')).write_bytes(res + resource(16,1,version))
PY
