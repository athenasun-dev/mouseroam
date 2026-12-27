# SPDX-License-Identifier: MPL-2.0
"""Create a per-user NSIS installer strictly from the matching, verified ZIP pair."""
from pathlib import Path
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile

HERE = Path(__file__).resolve().parent
WIN = HERE / 'native/windows'
APP = 'MouseRoam-windows-x64'

def run(*args):
    subprocess.run(args, cwd=HERE, check=True)

def require(ok, message):
    if not ok:
        raise ValueError(message)

def lists(payload, work):
    # Use one path set to constrain the staging check and non-recursive uninstall.
    files, folders = [], []
    for p in payload.rglob('*'):
        rel = str(p.relative_to(payload)).replace('/', '\\')
        require(not p.is_symlink() and re.fullmatch(r'[A-Za-z0-9_@.\\+(), -]+', rel)
                and not any(c in ('', '.', '..') or c.endswith((' ','.')) for c in rel.split('\\')),
                'Unsupported installer path')
        (folders if p.is_dir() else files).append(rel)
    require('MouseRoam.exe' in files and 'Uninstall.exe' not in files and len(files)>100, 'Incomplete tree')
    require(len({n.lower() for n in files+folders})==len(files+folders), 'Case collision')
    header = 'inline constexpr size_t longestPath = %d;\n' % max(map(len,files))
    for name,items in [('payloadFiles',files),('payloadDirs',folders)]:
        header += 'inline constexpr std::wstring_view '+name+'[] = {\n'
        header += ''.join('L'+json.dumps(n)+',\n' for n in sorted(items))+'};\n'
    (work/'InstallerPaths.hpp').write_text(header,encoding='utf-8')
    macro = ['!macro DeletePayload']
    macro += ['  Delete "$CleanupRoot\\'+n+'"' for n in sorted(files)]
    macro += ['  RMDir "$CleanupRoot\\'+n+'"' for n in sorted(folders,reverse=True)]
    (work/'Payload.nsh').write_text('\n'.join(macro+['!macroend','']),encoding='utf-8')
    return len(files)

def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()

def verify(exe, work, payload, helper):
    # NSIS stores the staging variable as a run-time index. Discover its name
    # from the single application binary instead of guessing the index.
    unpacked = work/'readback'
    unpacked.mkdir()
    tool=os.environ.get('SEVENZIP','7zz')
    run(tool,'x','-bso0','-bsp0','-o'+str(unpacked),str(exe))
    matches=list(unpacked.rglob('MouseRoam.exe'))
    require(len(matches)==1, 'Ambiguous installer payload')
    installed=matches[0].parent
    uninstaller=installed/'Uninstall.exe'
    require(uninstaller.is_file() and uninstaller.read_bytes()[:2]==b'MZ', 'Missing uninstaller')
    require(digest(unpacked/'$PLUGINSDIR'/helper.name)==digest(helper), 'Helper mismatch')
    def inventory(folder):
        return {str(p.relative_to(folder)):digest(p) for p in folder.rglob('*') if p.is_file() and p!=uninstaller}
    expected=inventory(payload)
    require(inventory(installed)==expected, 'NSIS payload differs from ZIP')
    for item in unpacked.rglob('*'):
        require(not item.is_symlink(), 'Unexpected symbolic link')
        if item.is_file() and installed not in item.parents:
            require(item.parent==unpacked/'$PLUGINSDIR' and
                    (item.name==helper.name or item.suffix.lower() in ['.bmp','.dll']), 'Unexpected installer component')
    print('PASS: installer contains matching helper, uninstaller and',len(expected),'app files')

def build(folder):
    target=folder/'MouseRoam-Setup.exe'
    require(folder.is_dir() and not os.path.lexists(target), 'Provide a fresh output directory containing both ZIPs')
    fields=json.loads(subprocess.check_output(['node','version.mjs','--json'],cwd=HERE))
    subprocess.run([sys.executable,'-B',HERE/'verify-candidate.py',folder],cwd=HERE,check=True,stdout=subprocess.DEVNULL)
    work=Path(tempfile.mkdtemp(prefix='mouseroam-review-nsis-')).resolve()
    print('Isolated setup workspace:',work,flush=True)
    with zipfile.ZipFile(folder/(APP+'.zip')) as z:
        z.extractall(work)
    payload=work/APP
    count=lists(payload,work)
    run('node',WIN/'InstallerArt.mjs',work)
    helper=work/'MouseRoam-Installer.exe'
    run(os.environ.get('ZIG_BIN','zig'),'c++','-target','x86_64-windows-gnu','-std=c++20','-O2','-s',
        '-municode','-Wl,--subsystem,windows','-I',work,WIN/'InstallerHelper.cpp','-o',helper,
        '-lshell32','-luser32','-ladvapi32','-lversion')
    generated=work/target.name
    defines=dict(PAYLOAD=payload,HELPER=helper,OUTFILE=generated,VERSION=fields['version'],
                 VERSION_NUM=fields['base']+'.'+str(fields['revision']),PAYLOAD_INCLUDE=work/'Payload.nsh',
                 ICON=HERE/'target/icon/MouseRoam.ico',HEADERBMP=work/'header.bmp',SIDEBMP=work/'side.bmp')
    require(all(not any(c in str(v) for c in '"$\r\n') for v in defines.values()),'Unsafe NSIS argument')
    run(os.environ.get('MAKENSIS','makensis'),'-WX','-INPUTCHARSET','UTF8','-V3',
        *['-D'+k+'='+str(v) for k,v in defines.items()],WIN/'Installer.nsi')
    verify(generated,work,payload,helper)
    with generated.open('rb') as src, target.open('xb') as out:
        shutil.copyfileobj(src,out)
    print('Windows setup:',target,fields['version'],count,digest(target))

if __name__=='__main__':
    build(Path(sys.argv[1]).resolve())
