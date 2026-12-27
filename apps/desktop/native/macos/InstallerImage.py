# SPDX-License-Identifier: MPL-2.0
"""Build a Finder drag-install image from the already verified Mac archive."""
from contextlib import contextmanager
from pathlib import Path
import hashlib
import os
import plistlib
import shutil
import subprocess
import sys
import tempfile
import time

from ds_store import DSStore
from mac_alias import Alias


APP = 'MouseRoam.app'
DEST = 'Applications'
ICON = '.VolumeIcon.icns'
BACKGROUND = '.background/install.tiff'
POSITIONS = {APP: (138, 186), DEST: (502, 186)}


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def run(*args):
    return subprocess.run(args, check=True, stdout=subprocess.PIPE).stdout


def validate_source(app):
    require(app.name == APP and app.is_dir() and not app.is_symlink(), 'Expected MouseRoam.app')
    require(not any(f.is_symlink() for f in app.rglob('*')), 'Unexpected symlink in app')
    info = plistlib.loads((app / 'Contents/Info.plist').read_bytes())
    require(info.get('CFBundleIdentifier') == 'local.mouseroam.desktop'
            and info.get('CFBundleExecutable') == 'MouseRoam', 'Unexpected bundle identity')
    run('codesign', '--verify', '--deep', '--strict', app)
    return info['MouseRoamVersion']


def artwork(work, resources):
    compiler = work / 'render'
    run('swiftc', Path(__file__).with_name('InstallerBackground.swift'), '-o', compiler)
    run(compiler, resources / 'runtime/apps/desktop/ui/dawn.jpg', work / 'install.tiff')


@contextmanager
def mounted(image, work, *, writable=False):
    # Always mount under our unique working directory, never reuse /Volumes.
    root = work / ('write' if writable else 'check')
    root.mkdir()
    options = [] if writable else ['-readonly']
    result = plistlib.loads(run('hdiutil', 'attach', '-plist', '-nobrowse', '-noautoopen',
                                *options, '-mountpoint', root, image))
    entries = [e for e in result['system-entities'] if e.get('mount-point') == str(root)]
    require(len(entries) == 1 and root.is_mount(), 'Unexpected image mount point')
    device = root.stat().st_dev
    try:
        require(entries[0].get('volume-kind') == 'hfs', 'Expected HFS+ disk')
        require(bool(os.statvfs(root).f_flag & os.ST_RDONLY) != writable, 'Unexpected mount mode')
        yield root
    finally:
        for attempt in range(3):
            if not root.is_mount() or root.stat().st_dev != device:
                break
            if subprocess.call(['hdiutil', 'detach', '-quiet', root]) == 0:
                break
            time.sleep(1)
        else:
            raise RuntimeError(f'Could not detach the temporary disk at {root}')


def populate(root, app, work):
    run('ditto', '--norsrc', '--noextattr', '--noacl', '--noqtn', app, root / APP)
    (root / DEST).symlink_to('/Applications')
    shutil.copyfile(app / 'Contents/Resources/MouseRoam.icns', root / ICON)
    run('SetFile', '-a', 'C', root)
    (root / BACKGROUND).parent.mkdir()
    shutil.copyfile(work / 'install.tiff', root / BACKGROUND)
    alias = Alias.for_file(str(root / BACKGROUND))
    # Preserve the actual HFS+ file IDs; never embed a build machine's mount point.
    alias.volume.posix_path = b'/Volumes/MouseRoam'
    with DSStore.open(str(root / '.DS_Store'), 'w+') as db:
        db['.']['vSrn'] = ('long', 1)
        db['.']['icvl'] = ('type', b'icnv')
        db['.']['bwsp'] = {
            'WindowBounds': '{{180, 100}, {640, 380}}',
            'ShowPathbar': False, 'ShowSidebar': False, 'ShowStatusBar': False,
            'ShowTabView': False, 'ShowToolbar': False, 'ContainerShowSidebar': False,
            'SidebarWidth': 0, 'PreviewPaneVisibility': False
        }
        db['.']['icvp'] = {
            'viewOptionsVersion': 1, 'arrangeBy': 'none', 'iconSize': 112.0, 'textSize': 13.0,
            'labelOnBottom': True, 'showIconPreview': True, 'showItemInfo': False,
            'gridOffsetX': 0.0, 'gridOffsetY': 0.0, 'gridSpacing': 110.0,
            'scrollPositionX': 0.0, 'scrollPositionY': 0.0,
            'backgroundType': 2, 'backgroundImageAlias': alias.to_bytes()
        }
        for name, point in POSITIONS.items():
            db[name]['Iloc'] = point


def tree(app):
    return {str(f.relative_to(app)): (f.stat().st_mode & 0o111, hashlib.sha256(f.read_bytes()).digest())
            for f in app.rglob('*') if f.is_file()}


def verify(image, app, work):
    run('hdiutil', 'verify', '-quiet', image)
    with mounted(image, work) as root:
        require({f.name for f in root.iterdir() if not f.name.startswith('.')} == set(POSITIONS),
                'Unexpected visible entries')
        require(os.readlink(root / DEST) == '/Applications', 'Invalid drag target')
        require((root / ICON).read_bytes() == (app / 'Contents/Resources/MouseRoam.icns').read_bytes(),
                'Incorrect disk icon')
        require((root / BACKGROUND).is_file(), 'Missing background artwork')
        with DSStore.open(str(root / '.DS_Store'), 'r') as db:
            require(all(db[name]['Iloc'] == point for name, point in POSITIONS.items()), 'Bad layout')
            alias = Alias.from_bytes(db['.']['icvp']['backgroundImageAlias'])
            require(alias.target.cnid == (root / BACKGROUND).stat().st_ino
                    and alias.target.posix_path == '/' + BACKGROUND
                    and alias.volume.posix_path == '/Volumes/MouseRoam', 'Broken artwork alias')
        version = validate_source(root / APP)
        copied = tree(root / APP)
        require(copied == tree(app), 'Installed payload does not match ZIP app')
    print(f'PASS: {version} signed app, {len(copied)} files, disk layout and Applications link')


def build(app, image):
    require(not os.path.lexists(image) and image.suffix == '.dmg' and image.parent.is_dir(),
            'Output must be a new .dmg file in an existing directory')
    validate_source(app)
    work = Path(tempfile.mkdtemp(prefix='mouseroam-review-dmg-')).resolve()
    print(f'Isolated DMG workspace: {work}', flush=True)
    artwork(work, app / 'Contents/Resources')
    size = sum(f.stat().st_size for f in app.rglob('*') if f.is_file()) // (1024 * 1024) + 64
    scratch = work / 'scratch.dmg'
    run('hdiutil', 'create', '-size', f'{size}m', '-layout', 'NONE', '-nospotlight',
        '-fs', 'HFS+', '-volname', 'MouseRoam', scratch)
    with mounted(scratch, work, writable=True) as root:
        populate(root, app, work)
    candidate = work / 'MouseRoam.dmg'
    run('hdiutil', 'convert', scratch, '-format', 'UDZO', '-o', candidate)
    verify(candidate, app, work)
    with candidate.open('rb') as src, image.open('xb') as dest:
        shutil.copyfileobj(src, dest)
    print(f'DMG: {image}')


if __name__ == '__main__':
    build(Path(sys.argv[1]).absolute(), Path(sys.argv[2]).absolute())
