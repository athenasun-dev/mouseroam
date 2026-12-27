# MouseRoam desktop

This directory contains the desktop application and its tests. Start with the [user walkthrough](../../README.md) or [build guide](../../BUILDING.md). This guide covers internal candidate `2.1.0-rc.7`.

## Code map

| Path | Responsibility |
| --- | --- |
| `desktop-host.mjs` and `ui/desktop-setup.*` | Start the desktop window and select a workspace and pairing role. |
| `start.mjs`, `desktop-group.mjs` and `mesh-*.mjs` | Coordinate input, membership, direct links and offline operation. |
| `src/` | Rust input session process. |
| `status-server.mjs` and `ui/` | Serve local status and controls. `ui/languages.mjs` supplies shared translations. |
| `clipboard-*.mjs`, `file-*.mjs` and `folder-transfer.mjs` | Clipboard handling, transfer queues and delivery checks. |
| `attachment-cache.mjs` | Isolate temporary attachment copies per workspace for the two-paste flow. |
| `native/cursor-locator.mjs`, `native/macos/LoginItem.swift`, `native/windows/LoginItem.hpp` | Generate cursor art and manage device-local startup preferences. |
| `verify-candidate.py`, `installer-macos.sh`, `installer-windows.py` | Check the paired archives, then create local installation media. |
| `native/` | Platform windows, tray or menu bar, credential protection and desktop pet. |
| `../../prototypes/dual-device-native/` | Required Mac and Windows input sources and session relay. Keep their relative paths. |
| `tests/` | Unit tests and separate integration scenarios. |

## Check a checkout

After setting up the dependencies in [BUILDING.md](../../BUILDING.md), run these commands from this directory.

```sh
node version.mjs
node --test tests/version.test.mjs tests/localization.test.mjs tests/layout-group.test.mjs tests/login-item-ui.test.mjs tests/attachment-cache.test.mjs
cargo test --locked
```

The version check compares the package version with platform metadata. For integration tests, use isolated settings, disposable test identities and synthetic inputs. Some scenarios require native binaries or desktop permissions. Keep real pairings, clipboard data, user directories and diagnostic logs out of test fixtures and reports.

Review [privacy behavior](../../PRIVACY.md), the [security reporting process](../../SECURITY.md) and [contribution guidelines](../../CONTRIBUTING.md) before sharing results.

This checkout includes generic UI artwork and builds the fallback icon. The Mac credential helper is built as `target/macos/MouseRoam`. See [branding](../../BRANDING.md) and the [MPL-2.0 license](../../LICENSE) before preparing any distribution.

[Copyright and license scope](../../COPYRIGHT.md)
