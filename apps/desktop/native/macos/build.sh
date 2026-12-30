#!/bin/sh
# SPDX-License-Identifier: MPL-2.0
set -eu
target="$(uname -m)-apple-macosx${MACOSX_DEPLOYMENT_TARGET:-13.5}"

cd "$(dirname "$0")/../.."
app='target/macos/MouseRoam Pet.app'
sh desktop-icon.sh
mkdir -p "$app/Contents/Resources"
node native/cursor-locator.mjs macos
cp target/icon/MouseRoam.icns "$app/Contents/Resources/"
mkdir -p "$app/Contents/MacOS"
xcrun swiftc -target "$target" -O -framework AppKit -framework WebKit ../../prototypes/dual-device-native/macos/EdgeGeometry.swift \
  native/macos/NativeTranslations.swift native/macos/NativeLocalization.swift native/macos/Status.swift native/macos/FileDrop.swift native/macos/EdgeDrag.swift native/macos/AttachmentPaste.swift native/macos/FileClipboard.swift native/macos/FileRelay.swift native/macos/LaunchView.swift native/macos/PermissionGuide.swift native/macos/LoginItem.swift native/macos/DesktopWindow.swift native/macos/main.swift \
  -o "$app/Contents/MacOS/MouseRoam"
xcrun swiftc -target "$target" ../../prototypes/dual-device-native/macos/Input.swift ../../prototypes/dual-device-native/macos/FinderPaste.swift \
  ../../prototypes/dual-device-native/macos/EdgeGeometry.swift \
  native/macos/AttachmentPaste.swift native/macos/CursorLocator.swift -framework AppKit -framework CoreGraphics -framework ApplicationServices \
  -o target/macos/MacInput
cp native/macos/Info.plist "$app/Contents/Info.plist"
plutil -lint "$app/Contents/Info.plist"
xcrun swiftc -target "$target" -O -framework Security native/macos/PairStore.swift -o target/macos/MouseRoam
