# SPDX-License-Identifier: MPL-2.0
"""Execute the control flow from the preprocessed NSIS sections in memory.

Input is the scratch directory printed by installer-windows.py. The harness
models the main binary and uninstaller, helper exit codes and registry writes.
installer-windows.py separately compares the complete ZIP and EXE trees.
No Windows shell commands or registry operations run in this test.
"""
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys

if not __debug__:
    raise RuntimeError('Run without -O')
desktop = Path(__file__).resolve().parents[1]
work = Path(sys.argv[1]).resolve()
fields = json.loads(subprocess.check_output(['node', desktop/'version.mjs', '--json']))
version = fields['version']
options = dict(PAYLOAD=work/'MouseRoam-windows-x64', HELPER=work/'MouseRoam-Installer.exe',
               OUTFILE=work/'MouseRoam-Setup.exe', VERSION=version, PAYLOAD_INCLUDE=work/'Payload.nsh',
               VERSION_NUM=fields['base']+'.'+str(fields['revision']), ICON=desktop/'target/icon/MouseRoam.ico',
               HEADERBMP=work/'header.bmp', SIDEBMP=work/'side.bmp')
expanded = subprocess.check_output([os.environ.get('MAKENSIS','makensis'), '-INPUTCHARSET', 'UTF8', '-PPO',
    *['-D'+key+'='+str(value) for key,value in options.items()], 'native/windows/Installer.nsi'], cwd=desktop, text=True)
sections = expanded.split('\nSection "')

def section(s):
    s = s.replace('$(BackupPath)\n', '$(BackupPath) ').replace('$(NotComplete)\n', '$(NotComplete) ').split('\n', 1)[1].split('SectionEnd', 1)[0]
    s = re.sub('Push .*?INSTDIR.*?GetParent_inst_DONE:.*?Pop \\$1', 'StrCpy $1 parent', s, flags=re.S)
    lines = []
    labels = {}
    for line in s.split('\n'):
        if line.endswith(':'):
            labels[line[:-1]] = len(lines)
            continue
        if not line or line[0] == '!':
            continue
        lexer = shlex.shlex(line, posix=True)
        lexer.whitespace_split = True
        lexer.escape = ''
        lexer.quotes = chr(96) + '"\''
        lexer.commenters = ';'
        try:
            lines.append(list(lexer))
        except:
            print(repr(line))
            raise
    return (lines, labels)
ins = section(sections[1])
un = section(sections[2])

def scenario(name, kind='installed', uninstall=False, run=False, yes=False, fault='', expect=0):
    (lines, lab) = un if uninstall else ins
    current = 'D:\\用户 Files\\MouseRoam'
    old = current + '.old-72'
    new = current + '.new-72'
    program = '\\MouseRoam.exe'
    unprog = '\\Uninstall.exe'
    startup = 'start\\MouseRoam.lnk'
    state = {'$INSTDIR': current, '$SMPROGRAMS': 'start', '$PLUGINSDIR': 'plugins', '$Installed': str(int(kind == 'installed')), '$Previous': 'previous-build'}
    dirs = {}
    if kind != 'fresh':
        dirs[current] = {program: 'old'}
    if kind == 'installed':
        dirs[current][unprog] = 'un'
    if kind in ['zip', 'foreign']:
        dirs[current]['\\private.data'] = 'preserve'
    registry = {'DisplayVersion': 'previous-build', 'StartLinkTime': '21-8'} if kind == 'installed' else {}
    shortcut = kind == 'installed'
    message = []
    ops = []
    code = None
    pc = 0
    err = False
    count = 0

    def expand(value):
        return re.sub('\\$[0-9A-Za-z]+', lambda m: state.get(m.group(), m.group()), value)

    def choose(a):
        nonlocal pc
        if a and a not in ('0', '+1'):
            pc = lab[a]

    def exists(p):
        if p == startup:
            return shortcut
        (path, last) = p.rsplit('\\', 1)
        return path in dirs and (last == '*.*' or '\\' + last in dirs[path])
    while pc < len(lines):
        count += 1
        assert count < 20000
        (cmd, *a) = lines[pc]
        pc += 1
        if cmd == 'ClearErrors':
            err = False
        elif cmd == 'ExecWait':
            (op, target) = re.match('^"[^"]+" (\\w+) "(.*)"$', expand(a[0])).groups()
            ops.append(op)
            err = fault == 'helper'
            r = 0
            if op == 'check' and run:
                r = 10
            if op == 'quit':
                if fault == 'quit':
                    r = 11
                else:
                    run = False
            if op in ['validate', 'owned'] and kind == 'foreign':
                r = 3
            if op in ['upgrade', 'remove'] and fault == 'login':
                r = 20
            if op == 'pristine' and (fault == 'staging' or set(dirs[target]) != {program, unprog}):
                r = 3
            state[a[1]] = str(r)
        elif cmd == 'StrCpy':
            state[a[0]] = expand(a[1])
        elif cmd in ('StrCmp', 'IfErrors', 'IfFileExists', 'IntCmp'):
            if cmd == 'IfErrors':
                result = err
                err = False
            if cmd == 'IfFileExists':
                result = exists(expand(a.pop(0)))
            if cmd in ('StrCmp', 'IntCmp'):
                result = expand(a.pop(0)) == expand(a.pop(0))
            choose((a + [''])[int(not result)])
        elif cmd == 'Goto':
            choose(a[0])
        elif cmd == 'MessageBox':
            message.append(a[1])
            if 'IDYES' in a and yes:
                choose(a[-1])
        elif cmd == 'SetErrorLevel':
            code = int(a[0])
        elif cmd == 'Abort':
            break
        elif cmd == 'System::Call':
            if 'ProcessId' in a[0]:
                state['$0'] = '72'
            if 'CreateDirectory' in a[0]:
                state['$1'] = '1'
                dirs[new] = {}
            if 'GetFileAttributes' in a[0]:
                state['$1'] = '1040' if fault == 'reparse' else '16'
        elif cmd == 'IntOp':
            state[a[0]] = str(int(expand(a[1])) & int(a[3], 0))
        elif cmd in ['CreateDirectory', 'SetOutPath', 'DeleteRegKey']:
            pass
        elif cmd == 'File':
            dirs[new][program] = 'new'
        elif cmd == 'WriteUninstaller':
            dirs[new][unprog] = 'un'
        elif cmd == 'Rename':
            (src, dst) = map(expand, a)
            if fault == 'rename' and src == current or (fault == 'swap' and src == new) or (fault == 'restore' and src in [new, old]):
                err = True
            else:
                assert dst not in dirs
                dirs[dst] = dirs.pop(src)
        elif cmd in ['WriteRegStr', 'WriteRegDWORD']:
            if fault == 'registry' and a[2] == 'DisplayVersion' and (a[3] == version):
                err = True
            else:
                registry[a[2]] = expand(a[3])
        elif cmd == 'ReadRegStr':
            state[a[0]] = registry.get(a[3], '')
        elif cmd == 'DeleteRegValue':
            registry.pop(a[2], None)
        elif cmd == 'CreateShortcut':
            shortcut = True
        elif cmd == 'GetFileTime':
            state['$0'] = '99' if fault == 'changedLink' else '21'
            state['$1'] = '8'
        elif cmd == 'Delete':
            p = expand(a[0])
            if p == startup:
                shortcut = False
            else:
                (path, fn) = p.rsplit('\\', 1)
                if path in dirs and fault != 'locked':
                    dirs[path].pop('\\' + fn, None)
        elif cmd == 'RMDir':
            p = expand(a[0])
            if p in dirs and (not dirs[p]):
                dirs.pop(p)
        else:
            raise ValueError((cmd, a))
    assert code == expect, (name, code, ops, message, dirs)
    if expect == 0 and (not uninstall):
        assert dirs[current][program] == 'new' and registry['DisplayVersion'] == version and shortcut
        if kind == 'zip':
            assert dirs[old]['\\private.data'] == 'preserve' and any(('BackupPath' in m for m in message))
        if fault == 'login':
            assert any(('LoginWarning' in m for m in message))
        assert 'upgrade' in ops
    elif expect == 0:
        assert current not in dirs and (not registry) and (shortcut == (fault == 'changedLink'))
    elif fault == 'restore':
        assert dirs[old][program] == 'old' and any(('BackupPath' in m for m in message))
    elif kind != 'fresh':
        assert dirs[current][program] == 'old'
        if kind == 'installed':
            assert registry['DisplayVersion'] == 'previous-build'
    else:
        assert not registry and current not in dirs
    print('PASS', name, code)
scenario('fresh', kind='fresh')
scenario('update')
scenario('zip backup', kind='zip')
scenario('foreign', kind='foreign', expect=2)
scenario('running', run=True, expect=1)
scenario('asked yes', run=True, yes=True)
scenario('failed quit', run=True, yes=True, fault='quit', expect=2)
for failure in ['helper', 'staging', 'reparse', 'rename', 'swap', 'registry', 'restore']:
    scenario('fail ' + failure, fault=failure, expect=2)
scenario('fresh reg fail', kind='fresh', fault='registry', expect=2)
scenario('startup unavailable', fault='login')
scenario('uninstall', uninstall=True)
scenario('uninstall modified shortcut', uninstall=True, fault='changedLink')
scenario('uninstall blocked', uninstall=True, run=True, expect=1)
scenario('uninstall unknown', uninstall=True, kind='foreign', expect=2)
scenario('uninstall login denied', uninstall=True, fault='login', expect=2)
scenario('uninstall locked', uninstall=True, fault='locked', expect=2)
