# SPDX-License-Identifier: MPL-2.0
"""Verify a local DMG and simulate replacing a previous app in an isolated directory."""
from pathlib import Path
import os
import plistlib
import shutil
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'native/macos'))
from InstallerImage import (APP, BACKGROUND, DEST, DSStore, ICON, build, mounted,
                            require, run, tree, validate_source)


def presentation(root, work):
    require({f.name for f in root.iterdir()} == {APP, DEST, ICON, '.DS_Store', '.background'},
            'Unexpected top-level files in image')
    require(os.readlink(root / DEST) == '/Applications', 'Wrong /Applications link')
    require(b'C' in run('GetFileInfo', '-a', root), 'Custom volume icon flag missing')
    require(list((root / '.background').iterdir()) == [root / BACKGROUND], 'Unexpected artwork')
    record = work / 'background.alias'
    with DSStore.open(str(root / '.DS_Store'), 'r') as db:
        require(db['.']['icvl'] == (b'type', b'icnv'), 'Not opening in icon view')
        require(db['.']['bwsp']['WindowBounds'].endswith('{640, 380}}'), 'Unexpected window dimensions')
        require(db['.']['icvp']['arrangeBy'] == 'none', 'Finder autoarrange enabled')
        left, right = db[APP]['Iloc'], db[DEST]['Iloc']
        require(left[0] < 155 < 470 < right[0] and left[1] == right[1] == 186, 'Bad drag targets')
        record.write_bytes(db['.']['icvp']['backgroundImageAlias'])
    # Read the legacy Finder record via the macOS alias converter and actually
    # resolve the background without opening Finder or prompting for any volumes.
    run('swift', '-e', '''
import AppKit
let raw = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
guard let data = CFURLCreateBookmarkDataFromAliasRecord(nil, raw as CFData)?.takeRetainedValue() else {
    exit(1)
}
var stale = false
let result = try URL(resolvingBookmarkData: data as Data, options: [.withoutMounting, .withoutUI],
                     relativeTo: nil, bookmarkDataIsStale: &stale)
guard result.path == CommandLine.arguments[2],
      let image = NSImage(contentsOf: result),
      image.representations.map({ $0.pixelsWide }) == [640, 1280],
      image.representations.allSatisfy({ $0.size == NSSize(width: 640, height: 380) }) else {
    exit(2)
}
''', record, root / BACKGROUND)
    print('PASS: alias resolved on a private mount, Retina artwork, icon view and drag targets')


def replace_copy(payload, old_app, work):
    # Retain the old app. Only exercise a replacement under work, never run
    # either application and never register a login item with the OS.
    old_version = validate_source(old_app)
    location = work / 'Apps 测试' / APP
    shutil.copytree(old_app, location)
    fixture = work / 'isolated-profile'
    fixture.mkdir()
    for name in ('settings.json', 'settings.json.workspaces.json', 'settings.json.pair-guest.json',
                 'settings.json.revoked-synthetic', 'settings.json.language'):
        (fixture / name).write_text('fixture')
    executable = location / 'Contents/MacOS/MouseRoam'
    (fixture / 'startup-fixture.plist').write_bytes(plistlib.dumps({
        'ProgramArguments': [str(executable), '--login-item']
    }))
    before = tree(fixture)
    next_app = work / 'staged' / APP
    run('ditto', payload, next_app)
    location.rename(work / APP)
    next_app.rename(location)
    current = validate_source(location)
    require(os.access(executable, os.X_OK) and tree(payload) == tree(location), 'Incomplete app copy')
    require(tree(fixture) == before and tree(work / APP) == tree(old_app), 'Fixture was modified')
    print(f'PASS: isolated same-path replacement {old_version} -> {current}, profile unaffected')


def main(image, app, previous):
    work = Path(tempfile.mkdtemp(prefix='mouseroam-review-dmg-test-')).resolve()
    print(f'Test material: {work}', flush=True)
    sentinel = work / 'existing.dmg'
    sentinel.write_bytes(b'fixture')
    try:
        build(app, sentinel)
    except ValueError:
        require(sentinel.read_bytes() == b'fixture', 'Existing output was modified')
    else:
        raise RuntimeError('Build accepted existing output')
    run('hdiutil', 'verify', '-quiet', image)
    with mounted(image, work) as root:
        presentation(root, work)
        require(tree(root / APP) == tree(app), 'DMG differs from corresponding ZIP')
        require(validate_source(root / APP) == validate_source(app), 'Bundle version mismatch')
        replace_copy(root / APP, previous, work)
    print('PASS: existing output refused, image integrity and app signature checked, mount released')


if __name__ == '__main__':
    if len(sys.argv) != 4:
        sys.exit('Usage: python3 -B tests/installer-dmg.py IMAGE.dmg ZIP/MouseRoam.app OLD/MouseRoam.app')
    main(*(Path(arg).absolute() for arg in sys.argv[1:]))
