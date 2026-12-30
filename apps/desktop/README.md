# MouseRoam desktop

This directory contains the desktop application and its tests. Start with the [user walkthrough](../../README.md) or [build guide](../../BUILDING.md). This guide covers development source `2.2.0-dev.11`.

## Code map

The **Copy log** action writes an ordinary text summary through the native window. The standard clipboard rules can forward it. For a local-only check, use an isolated clipboard fixture. Never submit its contents with a public test report.

| Path | Responsibility |
| --- | --- |
| `desktop-host.mjs` and `ui/desktop-setup.*` | Start the desktop window and select a workspace and pairing role. |
| `start.mjs`, `desktop-group.mjs` and `mesh-*.mjs` | Coordinate input, membership, direct links and offline operation. |
| `mesh-motion.mjs` and `../../prototypes/dual-device-native/relay/peer.mjs` | Negotiate an optional UDP path for two-device pointer motion. Check fallback, handoff boundaries and the locked-session restriction. |
| `src/` | Rust input session process. |
| `status-server.mjs` and `ui/` | Serve local status and controls. `ui/languages.mjs` supplies shared translations. |
| `clipboard-*.mjs`, `file-*.mjs` and `folder-transfer.mjs` | Clipboard handling, transfer queues and delivery checks. |
| `file-relay.mjs` and `attachment-cache.mjs` | Queue attachment batches per workspace, verify staged copies and handle cancellation, expiry and retry. |
| `native/macos/FileRelay.swift` and `native/windows/FileRelay.hpp` | Handle release checks, batch readiness and retries. See also `native/macos/EdgeDrag.swift`, `native/windows/IncomingDrag.hpp` and `native/windows/Pet.cpp` for window eligibility and direct delivery. |
| `native/cursor-locator.mjs`, `native/macos/LoginItem.swift`, `native/windows/LoginItem.hpp` | Generate cursor art and manage device-local startup preferences. |
| `verify-candidate.py`, `installer-macos.sh`, `installer-windows.py` | Check the paired archives, then create local installation media. |
| `native/` | Platform windows, tray or menu bar, credential protection and desktop pet. |
| `../../prototypes/dual-device-native/` | Required Mac and Windows input sources and session relay. Keep their relative paths. |
| `tests/` | Unit tests and separate integration scenarios. |

## Check a checkout

For direct file pastes, review `file-jobs.mjs`, `file-channel.mjs`, `file-receipt.mjs` and `folder-transfer.mjs` together with the native progress UI. Check capacity, a failed replacement copy, cancellation and the destination after a partial batch. Use the same build on both test computers. Cancel before the first item arrives and check both the selected folder and the default inbox for unexpected writes. Retry as a new task. Test a second paste shortcut in the same folder, then change folders or copy a new local file and verify that native paste still works.

Exercise two separate interruptions with confirmed progress in between. The file channel allows a 30-second recovery window for a continuous interruption. Reconnecting alone does not reset it. Older peers without slice feedback can lack upload progress evidence until the final acknowledgment. Test loss of the control session separately.

For optional Mac lock-screen input, review `native/macos/DesktopWindow.swift`, `start.mjs`, `status-server.mjs` and the Mac input adapter together. Use simulated permissions for automated checks. See [lock-screen input](../../PRIVACY.md#lock-screen-input).

After setting up the dependencies in [BUILDING.md](../../BUILDING.md), run these commands from this directory.

```sh
node version.mjs
node --test tests/version.test.mjs tests/localization.test.mjs tests/layout-group.test.mjs tests/login-item-ui.test.mjs tests/attachment-cache.test.mjs
node --test tests/file-relay.test.mjs tests/file-relay-cache.test.mjs tests/file-relay-integration.test.mjs tests/file-relay-release.test.mjs
node --test tests/file-channel.test.mjs tests/file-jobs.test.mjs tests/file-receipt.test.mjs tests/file-retry.test.mjs tests/status-server.test.mjs
cargo test --locked
```

The relay tests use synthetic data. The release cases check batch identity, cancellation, diagnostic categories and disconnection. The receiving Mac uses a local release record. Windows distinguishes a forwarded button from a physical release during a return drag. Check actual drag acceptance, attachment preview, cancellation and permission recovery separately on two computers. Avoid sending a chat message during the test.

The version check compares the package version with platform metadata. For integration tests, use isolated settings, disposable test identities and synthetic inputs. Some scenarios require native binaries or desktop permissions. Keep real pairings, clipboard data, user directories and diagnostic logs out of test fixtures and reports.

Review [privacy behavior](../../PRIVACY.md), the [security reporting process](../../SECURITY.md) and [contribution guidelines](../../CONTRIBUTING.md) before sharing results.

This checkout includes generic UI artwork and builds the fallback icon. The Mac credential helper is built as `target/macos/MouseRoam`. See [branding](../../BRANDING.md) and the [MPL-2.0 license](../../LICENSE) before preparing any distribution.

[Copyright and license scope](../../COPYRIGHT.md)
