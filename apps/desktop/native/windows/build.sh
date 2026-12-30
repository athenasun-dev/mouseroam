#!/bin/sh
# SPDX-License-Identifier: MPL-2.0
set -eu

cd "$(dirname "$0")/../.."
mkdir -p target/windows
node native/cursor-locator.mjs windows
if [ "$(uname -s)" = Darwin ]; then sh desktop-icon.sh; fi
"${ZIG_BIN:-zig}" c++ -target x86_64-windows-gnu -std=c++20 -O2 -s -municode -Wl,--subsystem,windows \
  native/windows/Pet.cpp target/icon/MouseRoamPet.res -o target/windows/MouseRoamPet.exe -lgdiplus -lwinhttp -lshell32 -lshlwapi -luser32 -lgdi32 -lole32 -loleaut32 -luuid -ladvapi32
"${ZIG_BIN:-zig}" c++ -target x86_64-windows-gnu -std=c++20 -O2 -s \
  ../../prototypes/dual-device-native/windows/Input.cpp target/icon/WinInput.res -o target/windows/WinInput.exe -lwtsapi32 -luser32 -lgdi32 -lgdiplus -lshcore -ladvapi32

if [ -n "${WEBVIEW2_SDK:-}" ]; then
  "${ZIG_BIN:-zig}" c++ -target x86_64-windows-gnu -std=c++20 -O2 -s -municode -Wl,--subsystem,windows \
    -I native/windows -I "$WEBVIEW2_SDK/include" native/windows/DesktopWindow.cpp target/icon/MouseRoam.res \
    -o target/windows/MouseRoam.exe -lole32 -lshell32 -luser32 -lgdi32 -ldwmapi -ladvapi32 -lgdiplus
  cp "$WEBVIEW2_SDK/x64/WebView2Loader.dll" target/windows/
fi
"${ZIG_BIN:-zig}" c++ -target x86_64-windows-gnu -std=c++20 -O2 -s native/windows/PairStore.cpp target/icon/PairStore.res -o target/windows/PairStore.exe -lcrypt32
