# SPDX-License-Identifier: MPL-2.0
"""Offline verification of a pair of local app ZIPs. Does not extract or run their contents."""
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import plistlib
import re
import stat
import struct
import subprocess
import sys
import unicodedata
import zipfile

HERE = Path(__file__).resolve().parent

# Recheck these against the upstream distributions before changing an input.
# Node 24.23.0: https://nodejs.org/dist/v24.23.0/SHASUMS256.txt
# Microsoft.Web.WebView2 1.0.3537.50, from the corresponding NuGet archive.
RUNTIME = {
    'node': '894ae01870116658d6b7e55b0af48100b27f2929cd42a9da3b75be23efa7197e',
    'node.exe': '1a86b01b32f129527aaf4226c334a8f75a0d318fd021c9f05112f3b8bac08c25',
    'Node-LICENSE.txt': '0d3371e921ea91519c5fb046f169eb2fb3ac3a9cee53d06a7e87604425dc491b',
    'WebView2Loader.dll': '2f965e10aed3b356a408978a0e6d74eb86e3e722dd008fa9ad39f68884479e85',
    'WebView2-LICENSE.txt': '0af8f1b807512aae39c2ac1aa4d0cae65cabecb6fd554b8439a5162a0d6eca55',
    'WebView2-NOTICE.txt': '106423785c5b7eba0a8e61d1837f2132e9c828e20ad530f565d981c1df60dd90',
}

# Complete deployed npm trees, including native modules and copyright notices.
# Rebuild from independently checked lockfile tarballs when dependencies change.
DEPENDENCY_TREES = {
    "darwin-arm64": "74c6be6924826df553ea515f97cc14f8d7a99cd87a7007bda9e43a4384bc6115",
    "win32-x64-msvc": "303203bd913876937ee4730f4fd5c1fe268c622c3e57d8118f3647d80f0def5d",
}

def check(ok, reason):
    if not ok:
        raise SystemExit('FAIL ' + reason)

def check_runtime(name, data):
    check(hashlib.sha256(data).hexdigest() == RUNTIME[name], 'unexpected ' + name)

def check_inputs(platform):
    check(platform in ('macos', 'windows'), 'unknown target')
    inputs = {'node' if platform == 'macos' else 'node.exe': os.getenv('DESKTOP_NODE_BIN'),
              'Node-LICENSE.txt': os.getenv('DESKTOP_NODE_LICENSE')}
    if platform == 'windows':
        inputs.update({'WebView2Loader.dll': HERE/'target/windows/WebView2Loader.dll',
                       'WebView2-LICENSE.txt': os.getenv('WEBVIEW2_LICENSE'),
                       'WebView2-NOTICE.txt': os.getenv('WEBVIEW2_NOTICE')})
    for name, source in inputs.items():
        check(source and not Path(source).is_symlink() and Path(source).is_file(), 'missing or indirect ' + name)
        check_runtime(name, Path(source).read_bytes())

def verify_dependencies(platform, files):
    inventory = ''.join(f'{digest}  {name}\n' for name, digest in sorted(files.items()))
    digest = hashlib.sha256(inventory.encode()).hexdigest()
    check(digest == DEPENDENCY_TREES[platform], 'dependency files differ from reviewed npm archives')
    return digest

def node(*args):
    return json.loads(subprocess.check_output(['node', *args], cwd=HERE))

def verify_pe(data, fields):
    offset = struct.unpack_from('<I', data, 60)[0]
    check(data[:2] == b'MZ' and data[offset:offset+6] == b'PE\0\0\x64\x86', 'expected x64 PE')
    a, b, c = map(int, fields['base'].split('.'))
    hi, lo = a * 65536 + b, c * 65536 + fields['revision']
    fixed = struct.pack('<6I', 0xfeef04bd, 65536, hi, lo, hi, lo)
    check(data.count(fixed) == 1 and (fields['version']+'\0').encode('utf-16le') in data,
          'Windows version resources differ from package.json')

def allowed_entry(info):
    name = info.filename
    path = PurePosixPath(name)
    kind = stat.S_IFMT(info.external_attr >> 16)
    return (info.orig_filename == name and not path.is_absolute() and '..' not in path.parts
            and path.as_posix() + ('/' if info.is_dir() else '') == name
            and not any(ord(c) < 32 or c in '\\:' for c in name)
            and not any(part.endswith((' ', '.')) for part in path.parts)
            and kind in (0, stat.S_IFDIR if info.is_dir() else stat.S_IFREG)
            and all(not part.lower().startswith(('settings.json', '.env', '.pnpm', '.modules.', '.git', 'id_rsa'))
                    for part in path.parts)
            and not name.lower().endswith(('.pem','.p12','.pfx','.key','.log','.crt','.tmp','.pdb'))
            and not any(x in name.lower() for x in ('/.ds_store','/tests/','/open-source-review/','.pair-','.revoked-')))

def check_entry(info, root, seen):
    normalized = unicodedata.normalize('NFC', info.filename.rstrip('/')).casefold()
    check(info.filename.startswith(root) and normalized not in seen and allowed_entry(info), 'unexpected archive path')
    seen.add(normalized)

def verify(folder, mac, fields, sources):
    label = 'macos-arm64' if mac else 'windows-x64'
    root = 'MouseRoam-' + label + '/'
    archive = folder / (root[:-1]+'.zip')
    checksum = folder / (archive.name+'.sha256')
    check(not archive.is_symlink() and not checksum.is_symlink(), 'indirect archive')
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    check(checksum.read_text().split() == [digest, archive.name], 'ZIP hash mismatch')
    app = root + 'MouseRoam.app/Contents/'
    resources = app+'Resources/' if mac else root+'resources/'
    tree = resources+'runtime/' if mac else resources
    desktop = tree+'apps/desktop/'
    deps = desktop+'node_modules/'
    expected = {tree+file: (HERE.parent.parent/file).read_bytes() for file in sources}
    expected[root+'USER-GUIDE.md'] = (HERE/'USER-GUIDE.md').read_bytes()
    required = {resources+'Node-LICENSE.txt'}
    if mac:
        native = {app+'MacOS/MouseRoam', desktop+'target/debug/MouseRoamSession',
                  desktop+'target/macos/MouseRoam', desktop+'target/macos/MacInput'}
        required.update([resources+'node', resources+'MouseRoam.icns', app+'Info.plist',
                         app+'_CodeSignature/CodeResources'])
    else:
        native = {root+'MouseRoam.exe', desktop+'target/debug/MouseRoamSession.exe'}
        native.update(desktop+'target/windows/'+name+'.exe' for name in ['MouseRoamPet','PairStore','WinInput'])
        required.update([resources+'node.exe', resources+'WebView2-LICENSE.txt',
                         resources+'WebView2-NOTICE.txt', root+'WebView2Loader.dll'])
    locator_dir = desktop + 'target/' + ('macos' if mac else 'windows') + '/'
    variants = 'orangeWhite shorthair siamese oddWhite tuxedo ragdoll bengal lihua ring'.split()
    names = ['CursorLocator.png'] + ['CursorLocator-' + skin + '.png' for skin in variants]
    locators = {locator_dir + name: name for name in names}
    required.update(locators)
    atlas_digests = {}
    required.update(expected)
    required.update(native)
    platform = 'darwin-arm64' if mac else 'win32-x64-msvc'
    packages = {}
    dependency_files = {}
    seen = set()
    markers = [str(Path.home())+'/', '/private/tmp/mouseroam-review-', '/private/tmp/mr-',
               'PRIVATE KEY-----']
    patterns = [m.encode(enc) for m in markers for enc in ('utf-8','utf-16le')]
    with zipfile.ZipFile(archive) as z:
        check(sum(i.file_size for i in z.infolist()) < 512*1024**2, 'unexpected expansion')
        for i in z.infolist():
            name = i.filename
            check_entry(i, root, seen)
            if i.is_dir():
                continue
            check(name in required or name.startswith(deps), 'unexpected file outside dependencies')
            data = z.read(i)
            if name.startswith(deps):
                dependency_files[name[len(deps):]] = hashlib.sha256(data).hexdigest()
            if name in locators:
                check(data[:8] == b'\x89PNG\r\n\x1a\n' and struct.unpack_from('>II',data,16)==(1536,1728),
                      'unexpected cursor atlas size or format')
                atlas_digests[locators[name]] = hashlib.sha256(data).hexdigest()
            check(not any(p in data for p in patterns), 'private marker in archive')
            if name in expected:
                check(data == expected[name], 'runtime differs from source')
            if name in required:
                required.remove(name)
                filename = PurePosixPath(name).name
                if filename in RUNTIME:
                    check_runtime(filename, data)
            if name in native:
                if mac:
                    check(data[:8] == struct.pack('<II',0xfeedfacf,0x100000c) and (i.external_attr>>16)&0o111,
                          'expected executable arm64 Mach-O')
                else:
                    verify_pe(data,fields)
            if name.startswith(deps) and re.fullmatch(r'(?:@[^/]+/)?[^/]+/package.json',name[len(deps):]):
                pkg = json.loads(data)
                check(name == deps+pkg['name']+'/package.json', 'package path mismatch')
                packages[pkg['name']] = pkg['version']
        check(not required, 'missing required file')
        if mac:
            plist = plistlib.loads(z.read(app+'Info.plist'))
            values = dict(CFBundleIdentifier='local.mouseroam.desktop',CFBundleName='MouseRoam',
                          CFBundleDisplayName='MouseRoam',CFBundleExecutable='MouseRoam',
                          CFBundleVersion=fields['mac'],CFBundleShortVersionString=fields['base'],
                          MouseRoamVersion=fields['version'])
            check(all(plist.get(k)==v for k,v in values.items()), 'Mac identity or version mismatch')
        canvas = [n for n in z.namelist() if n.endswith('.node')]
        check(canvas == [deps+'@napi-rs/canvas-'+platform+'/skia.'+platform+'.node'], 'wrong canvas platform')
        locked = (HERE/'pnpm-lock.yaml').read_text().split('\nsnapshots:')[0].split('\npackages:\n')[1]
        deps_wanted = {}
        for spec in re.findall(r"^  '?([^ ']+@[^ ']+)'?:$",locked,re.M):
            pkg,version = spec.rsplit('@',1)
            if not pkg.startswith('@napi-rs/canvas-') or pkg=='@napi-rs/canvas-'+platform:
                deps_wanted[pkg]=version
        check(packages == deps_wanted, 'dependency set does not match lockfile for platform')
        deps_digest = verify_dependencies(platform, dependency_files)
    return dict(platform=label,sha256=digest,bytes=archive.stat().st_size,entries=len(seen),
                dependencyFiles=len(dependency_files),dependencyTreeSHA256=deps_digest,
                cursorLocatorSHA256=atlas_digests['CursorLocator.png'],
                cursorArtworkSHA256=atlas_digests,packages=packages)

def main():
    if len(sys.argv) == 3 and sys.argv[1] == '--check-inputs':
        check_inputs(sys.argv[2])
        return
    if len(sys.argv) != 2:
        raise SystemExit('Usage: python3 verify-candidate.py target/app-test.XXXXXX')
    fields = node('version.mjs','--json')
    sources = node('--experimental-vm-modules','--input-type=module','-e',
                   "import {runtimeFiles} from './package-runtime.mjs';console.log(JSON.stringify(runtimeFiles()))")
    reports = [verify(Path(sys.argv[1]),mac,fields,sources) for mac in (True,False)]
    check(reports[0]['cursorArtworkSHA256'] == reports[1]['cursorArtworkSHA256'], 'cursor artwork mismatch')
    print(json.dumps(dict(**fields,sourceFiles=len(sources),runtimeHashes=RUNTIME,archives=reports),indent=2))

if __name__ == '__main__':
    main()
