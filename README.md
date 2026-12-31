# MouseRoam

**Use one mouse and keyboard across a Mac and a Windows PC. Look for Mo in the corner of the screen to see which computer will receive your next keystroke.**

Each computer keeps its own screen on a trusted local network. Turn on mouse and keyboard sharing, Free control and the desktop pet on both computers. When one person uses the shared mouse to cross screens, Mo moves to the screen where you can type.

[简体中文](README.zh-CN.md) · **[Download Beta v2.2.0-dev.11](https://github.com/athenasun-dev/mouseroam/releases/tag/v2.2.0-dev.11)** · [Official website](https://mouseroam.com/) · [Download status](https://mouseroam.com/download/)

**Mo is already on duty in the current dev.11 source and Beta download.** With the cursor locator on, a ring highlights the pointer when you cross without dragging. The little cat that briefly follows the pointer in both demos is a **dev.12 feature preview**.

*Watch Mo switch corners as you copy the sunset time on Windows and use the same keyboard to paste it into Weekend plans on your Mac.*

![Mo appears in the Windows corner as you copy “Sat 6:42 PM” and returns to the Mac corner as you paste. The cat briefly following the pointer is a dev.12 preview.](MouseRoam-pointer-en.gif)

The demo also uses text sharing and the cursor locator. The dev.12 pointer cue fades after about 1.2 seconds or disappears when you click. The illustration enlarges the cue and adds buttons and a wave.

**Check sharing settings before you try it.** Clipboard sharing starts on for text, images and files in the default workspace. Authorized online computers can receive clipboard content even when Mo is on duty elsewhere. Use non-sensitive samples.

**Try it in your browser** · [Drag a photo to a Mac](https://mouseroam.com/guides/transfer-files/) · [Copy a PDF and paste it into a chat](https://mouseroam.com/guides/transfer-files/#attachments) · [Flip Mo’s badge and pick a cat](https://mouseroam.com/mo/)

Mo’s black cat skin and renderer are adapted from [KuroCat](https://github.com/chanke17/KuroCat/tree/d9f4dfb65920889ba047cc7ca4255c7da6b105df), © 2026 chanke17, under the [MIT License](licenses/KuroCat-LICENSE.txt).

## Before you start

This Beta targets Apple silicon Macs with macOS 13.5 or later (ad hoc signature, no Apple notarization) and Windows x64 PCs (unsigned EXE, WebView2 Runtime required). **Stop if the source is unclear, a file is missing or damaged, hashes differ, a threat is reported or policy forbids the app.** Keep system protection and file permissions unchanged.

Use [athenasun-dev/mouseroam](https://github.com/athenasun-dev/mouseroam), maintained by **@athenasun-dev**. MouseRoam is unrelated to the separate project **Mouse Roam**. Use the release linked above. Do not search for an installer by name.

Share text, images or files between the two computers. [Build from source](BUILDING.md) · [Privacy](PRIVACY.md) · [Contributing](CONTRIBUTING.md)

> **Beta `2.2.0-dev.11`** · [Build source](https://github.com/athenasun-dev/mouseroam/tree/cae87c9b5ffffd37be917e100fec64e7206f44a5) · Original project code uses MPL-2.0. Look for two screens and a white pointer on the blue Beta app icon. The black cat is the website logo. Verify the source and hashes, too.

## Try it at a two-computer desk

Imagine your Mac is on the left and your Windows PC on the right. You can type on the Mac, push through its right edge to edit a document on the PC, then move back. Each computer runs its own apps and uses its own display. No account or cloud relay is required.

| What you want to do | Where to start |
| --- | --- |
| Position the screens | In **Settings → Display layout**, match the physical arrangement. Only adjacent edges connect. |
| Keep work and home separate | Use a different workspace for each group of computers. Check the active workspace before sharing. |
| Copy text, images or files | Review **Settings → Clipboard & incoming files** and each device's permissions. Start with non-sensitive test data. |
| Send a file | Drag a small test file across an edge. Wait for delivery and check the destination before removing the original. |

### Drag files between computers

*dev.12 pointer preview · Drag Lighthouse.jpg from Windows into the Seaside folder on your Mac. Drop it and move back to Windows. Your keyboard switches back while the Mac keeps receiving the copy. The original stays on Windows.*

![No cat follows the pointer during the drag or on release. Mo briefly follows it on the way back to Windows (dev.12 preview). The desktop pet is back on Windows while the Mac shows transfer progress, then a green check beside the saved photo.](MouseRoam-transfer-v2-en.gif)

**The corner pet shows where you can type. Check the Mac for transfer progress.** Both computers have file sharing, the desktop pet and the cursor locator enabled. Drag and drop works in dev.11. Only the dev.12 preview shows Mo following the pointer when you cross back without dragging.

[Try dragging this photo on the website](https://mouseroam.com/guides/transfer-files/)

## Set up a test pair

Install and run as the same user on each computer. The maintainer tested installation, pairing, two-way mouse and keyboard control, clipboard sharing, file transfer and quitting on a Mac and a Windows PC. Exact OS versions were not recorded. First-download prompts, cross-account installation, sleep recovery and performance with more devices may vary and have not been verified across systems.

1. **Verify the files.** Use the [v2.2.0-dev.11 release](https://github.com/athenasun-dev/mouseroam/releases/tag/v2.2.0-dev.11) in this repository. Download your installer, `SHA256SUMS` and `MouseRoam-Third-Party.zip`. Keep the ZIP for notices and source. In the download folder, compare the full SHA-256 hashes with both the release table and the matching file names in the checksum list. A match only verifies file integrity. To build from source, see the [build guide](BUILDING.md).
   - **Mac** · `shasum -a 256 MouseRoam.dmg MouseRoam-Third-Party.zip`. Open the DMG, drag MouseRoam into Applications, eject the image and open that copy. For an unverified developer or an item Apple cannot check, verify the exact item in **System Settings → Privacy & Security**. Only for a verified file you trust, select [Open Anyway](https://support.apple.com/en-us/102445) if offered, then confirm. macOS saves the exception for this app.
   - **Windows x64** · In PowerShell, run `Get-FileHash -Algorithm SHA256 -Path .\MouseRoam-Setup.exe,.\MouseRoam-Third-Party.zip`. Open the EXE. For a [SmartScreen reputation warning](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/smartscreen-reputation) alone, check **More info**. Select **Run anyway** only if offered and you trust the verified file. Install for your account and open MouseRoam from Start.
   - **Stop** if there is no confirmation option, a security threat or damage is reported, Smart App Control blocks the app, your organization prohibits it or you are unsure. Do not disable protections.
2. **Check prerequisites.** On macOS, open the installed MouseRoam app from Applications. Follow its prompts for Input Monitoring and Accessibility. Confirm that the permission card refers to that copy of MouseRoam. If the identity differs, stop. You do not need to locate an internal executable. The Windows main window needs the WebView2 Runtime.
3. **Choose roles.** Use a clean test account on each computer and clear sensitive content from both clipboards first. The default workspace is ready to use. On one computer, select **Show a code on this computer** and choose its IPv4 address on the shared local network. On the other, select **Enter the other computer’s code**. Select **Continue pairing** on both.
4. **Review sharing before entering the code.** Open **Manage sharing** on both computers. Check what each computer can send or receive and who can receive it. Turn off anything you do not need. The default workspace starts with text, image and file sharing enabled. Authorized online devices can receive clipboard content even when the pointer stays on your computer. Additional workspaces start with these categories off.
5. **Connect.** Keep the code window open. In MouseRoam on the second computer, enter the local IP address and six-digit code shown on the first, then select **Connect**. Keep the code private. Check that each computer shows the expected device.
6. **Check both directions.** Confirm the layout. Move the pointer across and back, then type a harmless word in an empty document. Check that only the intended computer receives it. Try a file only after confirming the recipient.

## Everyday use

**Paste once and wait for the transfer to finish.** MouseRoam tries to catch a second shortcut in the same folder. If the folder changes, you copy something locally or the app takes too long to confirm the target, the system may paste your local clipboard instead. Use test files and check the destination before trying again.

- **Paste into a folder.** Use the same version on both computers. In Finder or File Explorer, paste up to 64 top-level files or folders. Large files need enough space on the receiving drive. Extracting folders needs additional space. For chat attachments, File relay accepts up to 16 items per batch and shares a 1 GiB staging budget across the workspace.
- **Cancel a direct paste.** On the receiving computer, hover over the progress ring around Mo or the progress indicator at the top of the screen when Mo is off. Select × for that task. Files already saved remain. The final save can be too far along to cancel.
- **If copying fails, copy again.** An online peer that got the failure notice can intercept one recognized paste shortcut for up to 10 seconds in the same workspace if its clipboard has not changed. Menu paste, disconnection, an older version or a missed notice can leave previous content available. Verify the selection before pasting.

- **Try File relay.** Use the same version on both computers. Copy a small test file and paste once into a folder in Finder or File Explorer. For a chat or email attachment, paste once to prepare the file. When the relay bubble says it is ready, check the recipient and paste again or drag the batch from the bubble. Some apps upload attachments as soon as you add them. Use a blank test conversation and stop at the preview.
- **Drag into a chat.** If the app accepts the file directly, stop after one preview. If you see **Release to prepare files**, releasing in that same window can start a transfer to the receiving computer when the app has not taken the file. Press Esc before releasing to cancel. Wait for the bubble to become ready, verify the conversation and drag from the bubble into the input area. You can reopen **File relay** from the menu bar or tray.
- **Missing attachment?** Check the target before retrying. In **Connection & diagnostics**, check **Last file drop** on the receiving computer. If you see a blocked cursor without a prompt, try copying and pasting a harmless sample into a folder. Avoid password, payment and other sensitive windows. Some custom controls cannot be identified.
- **Start at login** is off by default. Set it on each computer in **Settings → General**. The app can reconnect to paired devices in the background. Look for the menu bar or tray icon after signing in.
- **Upgrade** after transfers finish. Keep the old package, quit the old copy and install under the same system account. Check versions, pairing, permissions and layout. If the login item still points to the old path, verify the installed copy before choosing **Use this version**.
- **Uninstall** keeps local preferences and pairings. Revoke trust in the app first if needed. On Mac, turn off Start at login, quit and move the app to Trash. On Windows, use Installed apps.

## When something goes wrong

**Before you select Copy log**, check clipboard sharing. The summary replaces your local clipboard and can sync as ordinary text to eligible computers. For a local copy, select **Next copy stays here** immediately beforehand or pause clipboard sharing. **Copied** confirms the local write only. Do not paste the summary into a public issue. See [diagnostic privacy](PRIVACY.md#diagnostics-and-feedback).

**Pointer feels uneven?** On both computers, open **Connection & diagnostics → Pointer movement**. Compatible pairs can use encrypted UDP for pointer motion when no keys or buttons are held. If UDP is unavailable, MouseRoam uses TCP automatically. Leave firewall settings in place. Probe times do not measure the delay you see on screen.

**Other display dark or locked?** An edge crossing can request a display wake. Wake sleeping computers locally. Unlock Windows locally. On a Mac, unlock locally by default. A separately enabled [Mac lock-screen option](PRIVACY.md#lock-screen-input) lets a trusted keyboard reach a locked session after local approval. Only type if you can verify the system prompt and focus. Then move back inside the edge and cross again.

**Mac lost input access?** Stop switching and check Devices. Confirm that MouseRoam in Applications is the copy you are running, restore its Input Monitoring and Accessibility permissions, then recheck. Quit and reopen if needed. Move away from the edge before testing both directions. Permission loss does not require pairing again. Only confirm a new pairing after verifying both devices when the app reports an unusable pairing.

- **Only one direction works** — Check Input Monitoring on the Mac if the pointer cannot leave it, and Accessibility if it arrives but cannot click or type. Switch to a regular window if Windows reports a restriction on an elevated app.

- **Cannot connect** — Check that both devices can reach each other and that you selected the right workspace. Open **Settings → Connection & diagnostics**.
- **Pointer stuck after sleep** — Release any held keys and buttons. Use **Restore mouse and keyboard control** from the menu bar or system tray. Check the result on both machines before retrying.
- **Need to stop** — Closing the window leaves sharing active. Choose **Quit MouseRoam** from the menu bar or system tray on the computer you want to stop. Pausing clipboard sharing alone leaves input and active transfers running.

Use the [feedback instructions](CONTRIBUTING.md) for reproducible issues. For security concerns, follow [private reporting guidance](SECURITY.md). Keep addresses, device names, pairing details, clipboard content and local paths out of reports.

## Project files and rights

[@athenasun-dev](https://github.com/athenasun-dev) develops and maintains MouseRoam as a personal project, using OpenAI Codex as a development tool.

See the [desktop source guide](apps/desktop/README.md), [MPL-2.0 license](LICENSE), [brand and artwork policy](BRANDING.md) and [third-party notices](THIRD_PARTY_NOTICES.md).

[Copyright and license scope](COPYRIGHT.md)
