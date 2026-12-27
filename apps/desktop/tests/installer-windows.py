# SPDX-License-Identifier: MPL-2.0
"""Read back the Windows media and exercise upgrades in an isolated filesystem.
This intentionally never launches setup or edits a real user profile.
"""
from pathlib import Path
import hashlib
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import zipfile

HERE=Path(__file__).resolve().parents[1]
source=HERE/'native/windows'
def check(value, detail):
    if not value:
        raise AssertionError(detail)

def digest(path):
    return hashlib.sha256(path.read_bytes()).digest()

def inventory(folder):
    return {str(p.relative_to(folder)):digest(p) for p in folder.rglob('*') if p.is_file()}

def arch(path, wanted):
    data=path.read_bytes()
    offset=struct.unpack_from('<I',data,60)[0]
    check(data[:2]==b'MZ' and data[offset:offset+6]==b'PE\0\0'+struct.pack('<H',wanted),'PE architecture')
    return data

def media(candidate,work):
    output=work/'media'
    output.mkdir()
    setup=candidate/'MouseRoam-Setup.exe'
    fields=json.loads(subprocess.check_output(['node',HERE/'version.mjs','--json']))
    binary=arch(setup,0x14c)
    check(fields['version'].encode('utf-16le') in binary and b'asInvoker' in binary,'Version or execution level')
    subprocess.run([os.environ.get('SEVENZIP','7zz'),'x','-bso0','-bsp0','-o'+str(output),setup],check=True)
    apps=list(output.rglob('MouseRoam.exe'))
    check(len(apps)==1,'Ambiguous application')
    app=apps[0].parent
    arch(app/'Uninstall.exe',0x14c)
    arch(app/'MouseRoam.exe',0x8664)
    arch(output/'$PLUGINSDIR/MouseRoam-Installer.exe',0x8664)
    actual=inventory(app)
    del actual['Uninstall.exe']
    with zipfile.ZipFile(candidate/'MouseRoam-windows-x64.zip') as z:
        expected={n.split('/',1)[1]:hashlib.sha256(z.read(n)).digest() for n in z.namelist() if not n.endswith('/')}
    check(expected==actual,'Installer payload differs from ZIP')
    script=(source/'Installer.nsi').read_text()
    strings=(source/'InstallerStrings.nsh').read_text()
    check(script.count('!insertmacro MUI_LANGUAGE ')==strings.count('!insertmacro CopyFor ')==9,'Language coverage')
    check(not re.search(r'(?i)\bRMDir\s+/r|\bHKLM\b|taskkill|settings\.json|RunAsAdmin',script),'Unexpected external operation')
    check('RequestExecutionLevel user' in script and 'AllowSkipFiles off' in script,'Unsafe install flags')
    ordered=['RunHelper validate','!insertmacro CloseRunning','File /r ','WriteUninstaller','RunHelper pristine',
             'Rename "$INSTDIR"','Rename "$Stage" "$INSTDIR"','!insertmacro Registration','RunHelper upgrade']
    section=script.split('Section "MouseRoam"',1)[1].split('SectionEnd',1)[0]
    for token in ordered:
        check(token in section,token)
        section=section.split(token,1)[1]
    check('Rename "$Backup" "$INSTDIR"' in section,'No rollback')
    print('PASS: NSIS user manifest, version, nine language tables, 64-bit binaries, staged install and',len(actual),'matching files')
    return app

def exercise(app, old, work):
    settings=work/'AppData'/'CrossScreen'
    settings.mkdir(parents=True)
    for name in ['settings.json','settings.json.pair-host.json','settings.json.pair-guest.json',
                 'settings.json.revoked-fixture','settings.json.language','settings.json.launch.json',
                 'settings.json.space-fixture','settings.json.workspaces.json']:
        (settings/name).write_text('synthetic '+name)
    snapshot=inventory(settings)
    root=work/'Local Apps 中文'
    root.mkdir()
    dst=root/'MouseRoam'
    stage=root/'MouseRoam.new-321'
    backup=root/'MouseRoam.old-321'
    shutil.copytree(old,dst)
    (dst/'keep-sample.txt').write_text('user fixture')
    original=inventory(dst)
    shutil.copytree(app,stage)
    check(inventory(stage)==inventory(app),'Staging changed data')
    dst.rename(backup)
    # Failure before activation of the staged tree.
    backup.rename(dst)
    check(inventory(dst)==original and inventory(settings)==snapshot,'Failed upgrade recovery')
    dst.rename(backup)
    stage.rename(dst)
    # Failure writing installation registration after activation.
    dst.rename(stage)
    backup.rename(dst)
    check(inventory(dst)==original and inventory(settings)==snapshot,'Registration rollback')
    dst.rename(backup)
    stage.rename(dst)
    check(inventory(dst)==inventory(app) and inventory(backup)==original,'Upgrade preservation')
    extra=dst/'retained.txt'
    extra.write_text('not part of installer')
    # Move only the known files to a second location. Do not delete test files.
    retained=work/'removed-components'
    for rel in inventory(app):
        target=retained/rel
        target.parent.mkdir(parents=True,exist_ok=True)
        (dst/rel).rename(target)
    check(inventory(dst)=={'retained.txt':digest(extra)} and inventory(settings)==snapshot,'Uninstall scope')
    shutil.copytree(retained,root/'Reinstalled')
    check(inventory(root/'Reinstalled')==inventory(app) and inventory(settings)==snapshot,'Reinstall')
    version=json.loads((old/'resources/apps/desktop/package.json').read_text())['version']
    print('PASS: simulated',version,'ZIP update, both rollback points, preservation of unknown files and profile, scoped removal and reinstall')

if __name__=='__main__':
    work=Path(tempfile.mkdtemp(prefix='mouseroam-review-win-readback-')).resolve()
    print('Isolated readback workspace:',work)
    exercise(media(Path(sys.argv[1]).resolve(),work),Path(sys.argv[2]).resolve(),work)
