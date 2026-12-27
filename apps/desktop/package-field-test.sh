#!/bin/sh
# SPDX-License-Identifier: MPL-2.0
set -eu

cd "$(dirname "$0")"
case "${1:-}" in
  macos)
    label=macos-arm64
    package_os=darwin
    package_cpu=arm64
    session=target/release/crossscreen-session
    staged_session=MouseRoamSession
    ;;
  windows)
    label=windows-x64
    package_os=win32
    package_cpu=x64
    session=target/x86_64-pc-windows-gnullvm/release/crossscreen-session.exe
    staged_session=MouseRoamSession.exe
    ;;
  *)
    printf '%s\n' 'Usage: sh package-field-test.sh macos|windows [field|app]' >&2
    exit 2
    ;;
esac

format="${2:-field}"
version=$(node version.mjs)
test -f "$session"
if [ "$1" = macos ]; then
  test "$("$session" --version)" = "$version"
  test "$(plutil -extract MouseRoamVersion raw 'target/macos/MouseRoam Pet.app/Contents/Info.plist')" = "$version"
else
  python3 - "$version" "$session" "$format" <<'PYWIN'
from pathlib import Path
import sys
version, session, mode = sys.argv[1:]
if version.encode() not in Path(session).read_bytes():
    raise SystemExit('Rebuild Windows Rust session')
for name in ['WinInput','PairStore','MouseRoamPet'] + (['MouseRoam'] if mode=='app' else []):
    if (version+'\0').encode('utf-16le') not in Path('target/windows',name+'.exe').read_bytes():
        raise SystemExit('Rebuild Windows version resources: '+name)
PYWIN
fi
case "$format" in
  field) build_root=$(mktemp -d "$PWD/target/field-test.XXXXXX");;
  app)
    python3 -B verify-candidate.py --check-inputs "$1"
    build_root=$(mktemp -d "$PWD/target/app-test.XXXXXX");;
  *) printf '%s\n' 'Use field or app packaging.' >&2; exit 2;;
esac
bundle="$build_root/MouseRoam-$label"
if [ "$format" = app ] && [ "$1" = macos ]; then
  # Sign outside file-provider folders, which may restore Finder metadata on app bundles.
  staging=$(mktemp -d "${TMPDIR:-/tmp}/crossscreen-mac-app.XXXXXX")
  bundle="$staging/MouseRoam-$label"
fi
tree="$bundle"
if [ "$format" = app ]; then
  if [ "$1" = macos ]; then
    app="$bundle/MouseRoam.app"
    mkdir -p "$app/Contents/MacOS"
    cp -X 'target/macos/MouseRoam Pet.app/Contents/MacOS/MouseRoam' "$app/Contents/MacOS/"
    cp -X 'target/macos/MouseRoam Pet.app/Contents/Info.plist' "$app/Contents/"
    resources="$app/Contents/Resources"
    mkdir -p "$resources"
    cp "${DESKTOP_NODE_BIN:?Provide the verified official Node binary}" "$resources/node"
    cp "${DESKTOP_NODE_LICENSE:?Provide the Node distribution license}" "$resources/Node-LICENSE.txt"
    cp target/icon/MouseRoam.icns "$resources/"
    plist="$app/Contents/Info.plist"
    # Keep the product identity independent of versioned prototype registrations.
    desktop_id=local.mouseroam.desktop
    /usr/libexec/PlistBuddy -c 'Set :LSUIElement false' -c "Set :CFBundleIdentifier $desktop_id" \
      -c 'Set :CFBundleIconFile MouseRoam.icns' "$plist"
    tree="$resources/runtime"
  else
    mkdir -p "$bundle/resources"
    cp "${DESKTOP_NODE_BIN:?Provide the verified official Node binary}" "$bundle/resources/node.exe"
    cp "${DESKTOP_NODE_LICENSE:?Provide the Node distribution license}" "$bundle/resources/Node-LICENSE.txt"
    cp target/windows/MouseRoam.exe target/windows/WebView2Loader.dll "$bundle/"
    cp "${WEBVIEW2_LICENSE:?Provide the WebView2 SDK license}" "$bundle/resources/WebView2-LICENSE.txt"
    cp "${WEBVIEW2_NOTICE:?Provide the WebView2 SDK notice}" "$bundle/resources/WebView2-NOTICE.txt"
    tree="$bundle/resources"
  fi
fi
desktop="$tree/apps/desktop"
mkdir -p "$desktop/target/debug" "$desktop/target/$1"
cp USER-GUIDE.md "$bundle/"
cp "$session" "$desktop/target/debug/$staged_session"
# Copy only the reviewed skins. Never sweep other PNGs from a build directory.
python3 - "$1" "$desktop/target/$1" <<'PYLOCATOR'
from pathlib import Path
from hashlib import sha256
import json, subprocess, sys

platform, destination = sys.argv[1:]
variants = 'orangeWhite shorthair siamese oddWhite tuxedo ragdoll bengal lihua ring'.split()
names = ['CursorLocator.png'] + ['CursorLocator-' + skin + '.png' for skin in variants]
hashes = json.loads(subprocess.check_output(['node', 'native/cursor-locator.mjs', '--hashes']))
if set(names) != set(hashes):
    raise SystemExit('Unexpected locator artwork list')
for name in names:
    source = Path('target', platform, name)
    if source.is_symlink() or not source.is_file():
        raise SystemExit('Missing locator artwork: ' + name)
    data = source.read_bytes()
    if sha256(data).hexdigest() != hashes[name]:
        raise SystemExit('Rebuild the ' + platform + ' locator artwork: ' + name)
    (Path(destination) / name).write_bytes(data)
PYLOCATOR
if [ "$1" = macos ]; then
  if [ "$format" = field ]; then
    pet='target/macos/MouseRoam Pet.app/Contents'
    mkdir -p "$desktop/$pet/MacOS" "$desktop/$pet/Resources"
    cp -X "$pet/Info.plist" "$desktop/$pet/"
    cp -X "$pet/MacOS/MouseRoam" "$desktop/$pet/MacOS/"
    cp -X "$pet/Resources/MouseRoam.icns" "$desktop/$pet/Resources/"
    if [ -f "$pet/_CodeSignature/CodeResources" ]; then
      mkdir -p "$desktop/$pet/_CodeSignature"
      cp -X "$pet/_CodeSignature/CodeResources" "$desktop/$pet/_CodeSignature/"
    fi
  fi
  cp target/macos/MouseRoam target/macos/MacInput "$desktop/target/macos/"
else
  cp target/windows/PairStore.exe target/windows/MouseRoamPet.exe target/windows/WinInput.exe "$desktop/target/windows/"
fi

# Install outside the bundle. pnpm writes absolute store paths and local workspace metadata.
deps="$build_root/deps"
mkdir "$deps"
cp package.json pnpm-lock.yaml "$deps/"
(
  cd "$deps"
  pnpm install --prod --offline --frozen-lockfile --ignore-scripts --config.node-linker=hoisted --os "$package_os" --cpu "$package_cpu"
)
node --experimental-vm-modules package-runtime.mjs "$tree" "$deps/node_modules" "$1"

if [ "$format" = app ]; then
  if [ "$1" = macos ]; then
    if xattr -p com.apple.FinderInfo "$app" >/dev/null 2>&1; then xattr -d com.apple.FinderInfo "$app"; fi
    # Keep the existing bundle identity. Only use an explicitly supplied signing identity.
    identity=${MOUSEROAM_SIGN_IDENTITY:--}
    if [ "$identity" != "-" ]; then
      for part in MacInput MouseRoam; do
        codesign --force --sign "$identity" --identifier "$desktop_id.$part" "$desktop/target/macos/$part"
        codesign --verify --strict "$desktop/target/macos/$part"
      done
    fi
    codesign --force --sign "$identity" "$app"
    codesign --verify --strict "$app"
    for key in CFBundleName CFBundleDisplayName CFBundleExecutable; do
      test "$(plutil -extract "$key" raw "$plist")" = MouseRoam
    done
    test "$(plutil -extract CFBundleIdentifier raw "$plist")" = "$desktop_id"
  fi
fi

archive="$build_root/MouseRoam-$label.zip"
ditto -ck --norsrc --keepParent "$bundle" "$archive"
(cd "$build_root" && shasum -a 256 "MouseRoam-$label.zip") > "$archive.sha256"
printf 'Archive: %s\n' "$archive"
