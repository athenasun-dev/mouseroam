# MouseRoam

**Share one mouse and keyboard between Mac and Windows.**

Slide past a screen edge to move the pointer and keyboard focus together. Copy text, images or files between computers on your local network. Mo, the optional desktop cat, follows the active screen.

[简体中文](README.zh-CN.md) · [Build from source](BUILDING.md) · [Privacy](PRIVACY.md) · [Contributing](CONTRIBUTING.md)

> **Source candidate `2.1.0-rc.7`** · No public installers are available. Target platforms are Apple silicon Macs and x64 Windows PCs. Physical testing, installation and distribution signing remain pending. Original project code uses MPL-2.0.

## Try it at a two-computer desk

Imagine your Mac is on the left and your Windows PC on the right. You can type on the Mac, push through its right edge to edit a document on the PC, then move back. Each computer runs its own apps and uses its own display. No account or cloud relay is required.

| What you want to do | Where to start |
| --- | --- |
| Position the screens | In **Settings → Display layout**, match the physical arrangement. Only adjacent edges connect. |
| Keep work and home separate | Use a different workspace for each group of computers. Check the active workspace before sharing. |
| Copy text, images or files | Review **Settings → Clipboard & incoming files** and each device's permissions. Start with non-sensitive test data. |
| Send a file | Drag a small test file across an edge. Wait for delivery and check the destination before removing the original. |

## Set up a test pair

Use two machines you control on a trusted network. The current test targets are **Apple silicon Macs** and **Windows x64**. A Windows cross-build and local simulations have been checked. Real Windows operation, sleep recovery and multi-machine performance still need hardware validation.

1. **Check the source.** Build a source checkout with the [build guide](BUILDING.md). The steps below apply only to separately supplied matching test builds. Use the same approved test batch. Compare the SHA-256 value from your provider with `shasum -a 256 "FILE"` in Terminal or `Get-FileHash -Algorithm SHA256 "FILE"` in PowerShell. Substitute the actual file path. Stop if the source is unclear, a value differs or the system blocks installation. Keep system protections enabled.
   - **Mac** · Drag MouseRoam from the DMG to Applications. Eject the image and launch the app from Applications.
   - **Windows** · Run `MouseRoam-Setup.exe` for your account. Use the suggested folder and open MouseRoam from Start.
   - **Backup ZIP** · If using this option, extract the entire folder to a permanent location and open `MouseRoam.app` or `MouseRoam.exe`. Keep one copy running per machine.
2. **Check prerequisites.** On macOS, review the Input Monitoring and Accessibility prompts for MacInput. The Windows main window needs the WebView2 Runtime.
3. **Review sharing before pairing.** Read the sharing summary on both computers. Choose **Manage sharing** to turn off anything you do not need. Confirm content types, directions and recipients. The default workspace starts with text, image and file clipboard categories enabled. Eligible devices can share once paired and permitted. Additional workspaces start with these categories off. Use a clean test account and clipboard for the first connection.
4. **Pair locally.** Choose **Show a code on this computer** on one device. Choose **Enter the other computer’s code** on the other. Enter the local address and six-digit code shown on the first. Keep the code private. A separate workspace is optional.
5. **Check both directions.** Confirm the layout. Move the pointer across and back, then type a harmless word in an empty document. Check that only the intended computer receives it. Try a file only after confirming the recipient.

## Everyday use

- **File or attachment?** Copy a sample file. Paste once into a folder in Finder or File Explorer. In a chat or mail app that accepts files, paste once to prepare a local copy. Wait for it to be ready, check the conversation, then paste again. Some apps upload before you press Send. Use a file you can share. Transfer folders through the file manager.
- **Start at login** is off by default. Set it on each computer in **Settings → General**. The app can reconnect to paired devices in the background. Look for the menu bar or tray icon after signing in.
- **Upgrade** after transfers finish. Keep the old package, quit the old copy and install under the same system account. Check versions, pairing, permissions and layout. If the login item still points to the old path, verify the installed copy before choosing **Use this version**.
- **Uninstall** keeps local preferences and pairings. Revoke trust in the app first if needed. On Mac, turn off Start at login, quit and move the app to Trash. On Windows, use Installed apps.

## When something goes wrong

**Mac lost input access?** Stop switching and check Devices. Restore Input Monitoring and Accessibility for the installed MacInput, recheck, then quit and reopen if needed. Move away from the edge before testing both directions. Permission loss does not require pairing again. Only confirm a new pairing after verifying both devices when the app reports an unusable pairing.

- **Only one direction works** — Check Input Monitoring on the Mac if the pointer cannot leave it, and Accessibility if it arrives but cannot click or type. Switch to a regular window if Windows reports a restriction on an elevated app.

- **Cannot connect** — Check that both devices can reach each other and that you selected the right workspace. Open **Settings → Connection & diagnostics**.
- **Pointer stuck after sleep** — Release any held keys and buttons. Use **Restore mouse and keyboard control** from the menu bar or system tray. Check the result on both machines before retrying.
- **Need to stop** — Closing the window leaves sharing active. Choose **Quit MouseRoam** from the menu bar or system tray on the computer you want to stop. Pausing clipboard sharing alone leaves input and active transfers running.

Use the [feedback instructions](CONTRIBUTING.md) for reproducible issues. For security concerns, follow [private reporting guidance](SECURITY.md). Keep addresses, device names, pairing details, clipboard content and local paths out of reports.

## Project files and rights

[@athenasun-dev](https://github.com/athenasun-dev) develops and maintains MouseRoam as a personal project, using OpenAI Codex as a development tool.

See the [desktop source guide](apps/desktop/README.md), [MPL-2.0 license](LICENSE), [brand and artwork policy](BRANDING.md) and [third-party notices](THIRD_PARTY_NOTICES.md).

[Copyright and license scope](COPYRIGHT.md)
