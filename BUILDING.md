# Build MouseRoam from source

This guide covers development source `2.2.0-dev.11` on an Apple Silicon Mac. It builds macOS arm64 and cross-compiles Windows x64. The packaging scripts use macOS tools, including `sips`, `iconutil`, `ditto`, `plutil` and `codesign`. A Windows-only build has not been verified.

**Scope.** The source candidate uses a generic dual-screen icon and unbranded device artwork. Build in a clean directory outside the working installation. No installers are supplied. A successful build does not verify permissions, real network use or distribution signing.

## 1. Prepare the tools and source tree

Use a fresh checkout with no `target` or `node_modules` directory. Keep `apps/desktop` and `prototypes/dual-device-native` at their original relative locations. The latter supplies `relay/peer.mjs`, `macos/{Input,FinderPaste,EdgeGeometry}.swift`, `windows/Input.cpp` and `windows/EdgeGeometry.hpp`.

Use the tool versions below for a local build. The File relay sources include `apps/desktop/file-relay.mjs`, `native/macos/FileRelay.swift` and `native/windows/FileRelay.hpp` under the desktop project. Both input adapters still build from the shared sources listed above. The Windows pet links the system Advapi32 library for process integrity checks. Keep the shared Windows geometry header in place. The optional installer steps require separate tests.

- Apple developer tools with Swift 6.4.2, a macOS SDK, Python 3 and Bash.
- Standalone Node.js 24.23.0 for arm64 and pnpm 11.25.0. The project declares Node.js 22.12 or newer. The ZIP verifier pins the bundled runtime separately.
- Rust and Cargo 1.85.1 with the `aarch64-apple-darwin` host and `x86_64-pc-windows-gnullvm` standard library. For a rustup-managed toolchain, run `rustup target add x86_64-pc-windows-gnullvm` with the intended toolchain selected.
- A complete Zig 0.15.2 distribution including its standard library. The linker wrapper `zig-windows-llvm.sh` needs its executable bit.
- [Microsoft.Web.WebView2 1.0.3537.50](https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.3537.50) extracted outside the checkout. The SDK provides headers, the x64 loader and the original `LICENSE.txt` and `NOTICE.txt` at the package root. Preserve both files byte for byte. Windows users also need the Microsoft Edge WebView2 Runtime.

Run the following blocks in the same Bash session, starting at the repository root. Replace the example absolute paths with the locations of the extracted files. The paired archive check requires both targets. For a Mac-only compile, skip Windows-specific tools, commands and the paired packaging section.

```bash
set -eu
cd apps/desktop
export ZIG_BIN=/path/to/zig/zig
WEBVIEW2_ROOT=/path/to/extracted-webview2
export WEBVIEW2_SDK="$WEBVIEW2_ROOT/build/native"
export WEBVIEW2_LICENSE="$WEBVIEW2_ROOT/LICENSE.txt"
export WEBVIEW2_NOTICE="$WEBVIEW2_ROOT/NOTICE.txt"
test -f "$WEBVIEW2_LICENSE"
test -f "$WEBVIEW2_NOTICE"
test -f "$WEBVIEW2_SDK/include/WebView2.h"
test -f "$WEBVIEW2_SDK/x64/WebView2Loader.dll"
test -x ./zig-windows-llvm.sh
node version.mjs
```

## 2. Install dependencies and prepare each target

The first install requires access to the npm registry. The second pass prepares both platform variants in separate directories. Use the same pnpm store and metadata cache for the offline packaging step. A host-only installation may omit the Windows canvas binary.

```bash
pnpm install --frozen-lockfile --ignore-scripts
node --input-type=module -e "import {createCanvas} from '@napi-rs/canvas'; console.log(createCanvas(8,8).toBuffer('image/png').length)"
scratch=$(mktemp -d "${TMPDIR:-/tmp}/mouseroam-review-build.XXXXXXXX")
for os in darwin win32; do
  case "$os" in
    darwin) cpu=arm64 ;;
    win32) cpu=x64 ;;
  esac
  mkdir "$scratch/$os"
  cp package.json pnpm-lock.yaml "$scratch/$os/"
  (
    cd "$scratch/$os"
    pnpm install --prod --frozen-lockfile --ignore-scripts \
      --config.node-linker=hoisted --os "$os" --cpu "$cpu"
  )
done
```

If the canvas check reports `ERR_DLOPEN_FAILED` with a code signature error under an embedded Node process, select the standalone arm64 Node executable and rerun the check. Keep the operating system's security settings intact.

## 3. Compile and test

The Mac window uses the system LocalAuthentication framework to confirm an optional locked-session setting. Windows display and lock-state checks use system APIs. Keep the native files and both input adapters at their documented paths. No signing service credentials are needed. Leave `MOUSEROAM_TEST_LARGE_FILES` unset for the normal suite. The optional test writes 13 GiB of synthetic data and requires a separate capacity and cleanup plan.

The native builds generate icons from the bundled Swift drawing when private artwork is absent. `MOUSEROAM_ICON=fallback` selects the drawing explicitly. This also selects the generic cursor art. Keep the variable set through packaging and verification. The adapters expect all ten generated cursor files on each platform, even when the artwork is shared. The Windows build skips its main window when `WEBVIEW2_SDK` is missing, so check for the executable after building.

```bash
export MOUSEROAM_ICON=fallback
cargo test --locked --offline
cargo build --locked --offline --release
sh native/macos/build.sh
sh native/windows/build.sh
test -f target/windows/MouseRoam.exe
CARGO_TARGET_X86_64_PC_WINDOWS_GNULLVM_LINKER="$PWD/zig-windows-llvm.sh" \
  cargo rustc --locked --offline --release --target x86_64-pc-windows-gnullvm \
  -- -C link-arg="$PWD/target/icon/MouseRoamSession.res"
```

Check both supplied UI images before packaging. The build draws the application icon from Swift. Keep the supplied PNGs in the UI folder.

```bash
test -s ui/mo.png
test -s ui/hardware.png
test -x target/macos/MouseRoam
```

Run the logic and packaging tests without starting the application. The File relay tests cover queueing, temporary copies, matching a release to the active drag and clearing the local diagnostic. Cross-compilation cannot verify whether a chat app on another computer accepts a drop. Check that separately with a non-sensitive sample and stop at the attachment preview.

```bash
node --test tests/*.test.mjs
```

On the Mac, these optional checks use a separate pasteboard, synthetic targets and loopback traffic. Run them in an isolated test copy. The C++ tests exercise portable gesture and repeat-paste rules. Verify the actual Windows desktop separately.

```bash
node --test tests/diagnostic-copy.test.mjs tests/mesh-motion.test.mjs tests/mesh-motion-relay.test.mjs
node --test tests/file-retry.test.mjs tests/file-channel.test.mjs
node tests/finder-paste-macos-smoke.mjs
xcrun clang++ -std=c++20 -fsanitize=address,undefined tests/attachment-windows.cpp -o "$scratch/attachment-windows-test"
"$scratch/attachment-windows-test"
node tests/file-relay-macos-smoke.mjs
xcrun clang++ -std=c++20 -fsanitize=address,undefined tests/file-relay-windows.cpp -o "$scratch/relay-windows-test"
"$scratch/relay-windows-test"
```

## 4. Package and verify

Keep the same source checkout and generated native files for both archives. The runtime list includes `mesh-motion.mjs`. The motion tests exercise loopback and synthetic links. Test actual pointer behavior, clipboard destinations and the system installation prompts separately on trusted devices.

Command-line test bundles require Node on the receiving machine. Each command prints the path to a new ZIP under `target/field-test.*` and writes an adjacent SHA-256 file. The Node VM modules warning comes from static import analysis.

```bash
sh package-field-test.sh macos field
sh package-field-test.sh windows field
```

For standalone apps, obtain the macOS arm64 and Windows x64 [Node.js 24.23.0 distributions](https://nodejs.org/dist/v24.23.0/) and check the archives against the [upstream checksums](https://nodejs.org/dist/v24.23.0/SHASUMS256.txt). Keep the matching runtime licenses. The Mac package uses an ad hoc signature for this local test. No developer signing identity is needed.

```bash
MAC_NODE=/path/to/node-v24.23.0-darwin-arm64
WIN_NODE=/path/to/node-v24.23.0-win-x64
out=$(mktemp -d "$PWD/target/app-test.XXXXXXXX")
for platform in macos windows; do
  case "$platform" in
    macos) bin="$MAC_NODE/bin/node"; license="$MAC_NODE/LICENSE" ;;
    windows) bin="$WIN_NODE/node.exe"; license="$WIN_NODE/LICENSE" ;;
  esac
  export DESKTOP_NODE_BIN="$bin" DESKTOP_NODE_LICENSE="$license"
  python3 -B verify-candidate.py --check-inputs "$platform"
  result=$(MOUSEROAM_SIGN_IDENTITY=- sh package-field-test.sh "$platform" app)
  archive=$(printf '%s\n' "$result" | sed -n 's/^Archive: //p')
  test -f "$archive"
  cp "$archive" "$archive.sha256" "$out/"
done
(cd "$out" && shasum -a 256 -c *.sha256)
python3 -B verify-candidate.py "$out"
printf '%s\n' "$out"
```

The verifier expects both ZIPs in one directory. It checks archive paths, versions, platform binaries, runtime and license hashes, application files and the platform-specific set of locked dependencies. Use the exact license bytes from the pinned distributions. For Windows, confirm that both `resources/WebView2-LICENSE.txt` and `resources/WebView2-NOTICE.txt` are present. Keep the dependency directories, generated assets and test packages out of source control.

## 5. Optional local installers

Run this only after the matching ZIPs have passed verification. Keep the same shell, checkout, icon output and toolchain. Use an isolated Mac build environment with the system disk image tools, Python with `ds-store` 1.3.1 and `mac-alias` 2.2.2, NSIS 3.13 and 7-Zip 26.06. The Windows script defaults to `makensis` and `7zz`. Point `MAKENSIS`, `NSISDIR` and `SEVENZIP` at local tools if needed.

```bash
test ! -e "$out/MouseRoam.dmg"
test ! -e "$out/MouseRoam-Setup.exe"
mkdir "$scratch/mac-unpacked"
ditto -x -k "$out/MouseRoam-macos-arm64.zip" "$scratch/mac-unpacked"
app="$scratch/mac-unpacked/MouseRoam-macos-arm64/MouseRoam.app"
codesign --verify --deep --strict "$app"
sh installer-macos.sh "$app" "$out/MouseRoam.dmg"
python3 -B installer-windows.py "$out"
(
  cd "$out"
  for artifact in MouseRoam.dmg MouseRoam-Setup.exe; do
    shasum -a 256 "$artifact" > "$artifact.sha256"
  done
  shasum -a 256 -c *.sha256
)
```

The Mac script mounts a temporary image for inspection. The Windows builder verifies the ZIP pair, derives `InstallerPaths.hpp` and `Payload.nsh` in a temporary build folder, then compiles the helper and checks the extracted NSIS payload. Neither generated file belongs in the source tree. For a rebuild use a fresh directory and the same verified inputs.

These commands do not install either app. Before distributing any build, review its artwork and third-party notices, including the installer components. Test installation, in-place upgrades, login behavior, uninstall and pairing retention on both target systems with disposable accounts. A successful local build alone cannot establish those results.
