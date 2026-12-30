# What MouseRoam shares

This guide covers the Windows and macOS desktop apps in development version **2.2.0-dev.11**.

**Before pairing, check who will be on the same desk.** In the default workspace, clipboard sharing starts on for text, images and files. An authorized computer can receive a copy even when your pointer is elsewhere. Additional workspaces start with clipboard sharing off. Each workspace remembers its own settings.

Read the sharing summary when creating a group, joining one or inviting a device. It describes the workspace, categories, directions and recipients. Use **Settings → Clipboard & incoming files** to review the switches on each computer. For a first test, copy a made-up phrase. Keep passwords, customer data and work documents out of the test.

**To stop all sharing on this computer, choose Quit MouseRoam from the menu bar or system tray.** Closing the window leaves the app running.

**Start at login** is off by default and applies only to the current computer. When enabled it can restore a trusted connection and its existing sharing settings in the background. Recheck temporary pauses after restarting. Turn off the relevant category or direction for a lasting restriction. Uninstalling preserves local preferences and pairing records. Revoke trust before removing an installation if you want the device to lose access.

## Pairing recovery and Mac permissions

### Lock-screen input

A display wake request can light an already connected screen. Wake a sleeping computer locally. Windows requires local unlock. On macOS, **Allow trusted devices to control this Mac when locked** starts off. Enabling it in **Settings → General** requires the owner to authenticate on that Mac. In the current workspace, trusted devices with control permission can then attempt to send input to a previously signed-in Mac while it is locked. This setting does not apply at startup. The user must still unlock the Mac manually.

A remote keyboard sends key events to the destination. If the pointer or focus is uncertain, stop typing and use the Mac itself. Turn this setting off before other people can use a trusted computer. After a trust or workspace change, check the setting again.

### Pairing recovery

The first pairing uses the current workspace. Keychain access denied or locked is a reason to stop and review permissions. Only a confirmed replacement of an unusable protected record after a new pairing can leave a separate encrypted recovery copy on disk. It is outside normal loading and may persist after uninstall. Never attach it to a report.

If input permission is lost on the Mac, control should return locally. Input sharing and file delivery have separate lifetimes. An accepted transfer can continue. Quit both apps to stop sharing. After restoring permissions the app verifies its input listener before enabling control. Restart if required.

## What crosses the network

**Windows components.** The Windows interface uses the Microsoft Edge WebView2 Runtime. Microsoft collects required WebView2 diagnostics. Windows diagnostic data preferences control optional collection. See [Microsoft’s WebView2 data and privacy information](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/data-privacy). Review those settings separately from MouseRoam sharing.

MouseRoam uses your local network. Pairing and sharing do not require a MouseRoam account or cloud storage.

**Pointer transport.** A compatible pair can negotiate temporary UDP ports through its existing TLS connection. Encrypted probes and pointer movement without held keys or buttons can use this path. Clicks, keystrokes, dragging, locked-screen input and control changes stay on the reliable connection. Groups, older peers and pairs without working UDP use the reliable path. No firewall change is required to use the fallback.

| Activity | What other computers can receive |
| --- | --- |
| Discovery | Local network discovery can reveal a network address, service port and public certificate fingerprint. Discovery helps locate a computer. Pairing establishes trust separately. |
| Pairing and layout | Paired devices can exchange computer names, desk names, addresses, operating system, device type, screen sizes and positions, permissions and connection status. Your computer name may include your real name. |
| Keyboard and mouse | While you control another screen, that computer receives keyboard and pointer events. Check the active screen before typing. On macOS, Input Monitoring lets the app read input and Accessibility lets it control the destination. |
| Clipboard | Eligible devices on the same desk can receive copied text, supported formatting, images and file details. In a group, use **Next copy** to select a specific recipient when available. Group coordination can involve another paired computer. |
| Files | A copy can share names, types, sizes and order before paste. File contents can cross the network when you paste, explicitly prepare an attachment, send a file or complete a supported drop. Preparing a batch can transfer data before the target app receives it. A folder can include relative paths and its contents at the time of transfer. |

Keep the six-digit pairing code private. A new code normally lasts five minutes. Use it only with a computer you recognize. The app uses encrypted connections for paired sessions. Use a network and devices you trust.

## How to limit sharing

In **Settings → Clipboard & incoming files**, choose the control that fits your task.

| You want to… | What to do |
| --- | --- |
| Keep one copy local | Choose **Next copy stays here** just before copying. It applies to the next copy MouseRoam processes. The app then returns to the configured sharing settings. |
| Stop clipboard traffic temporarily | Choose **Pause sharing** in the clipboard section. This pauses sending and receiving on this computer. Copies made during the pause are intended to stay local when you resume. Existing history can remain visible. |
| Keep a type of content off other computers | Turn off its **Send** switch or disable that type entirely. **Receive** and **History** are separate controls. Check each workspace and computer you use. |
| Stop remote input or a transfer | Pause keyboard and mouse sharing separately. Cancel active file jobs in the transfer view. Clipboard pause does neither. |

**Pause and one-copy mode are temporary.** The background service starts in normal sharing mode and applies saved switches. Recheck after restarting the app, changing workspaces or a network change that restarts the service. For an ongoing restriction, use the saved switches.

MouseRoam checks supported clipboard privacy markers. An app can copy a password without marking it. Pause before copying anything sensitive. The operating system and other clipboard managers can keep their own copies.

## What stays on disk

| Data | Location and lifetime |
| --- | --- |
| Workspace and trust records | The app uses `~/Library/Application Support/CrossScreen/` on macOS and `%LOCALAPPDATA%\CrossScreen\` on Windows. It stores settings, layout, startup and pairing records, revocation markers and cached offline permissions. The workspace index and language choice are shared locally across workspaces. Switching spaces keeps earlier records. |
| Pairing secrets | New pairings made in the native desktop app use macOS Keychain or Windows data protection (DPAPI). Older pairing files may still use their original format. Development tools can write unprotected pairing records. Keep the entire data folder private. |
| Clipboard history | Text and image history are held in app memory. The default list shows up to 10 items. To reconnect a file to its source, the sending computer can save full local paths in settings for up to 30 groups of up to 16 items each. Reducing the list size or hiding history can leave those paths on disk. |
| File relay | The receiving computer stages verified copies for attachments. A first paste can put file references on the system clipboard. Paste again or drag a ready batch to the intended app. Check the target before retrying a drop. An app may upload the attachment before you press Send. MouseRoam cannot recall a copy already handed over. |
| Received files | The default receiving folder starts as Downloads when available. Change or disable it under **Clipboard & incoming files**. A task already in progress can keep its original destination. A brief interruption can allow a transfer to resume. Saved copies remain under the recipient’s control. |

**When releasing a file starts a transfer.** A direct drop can deliver the file immediately. If you see **Release to prepare files** and release in the same eligible window, MouseRoam can start copying the batch to the receiving computer when the app has not requested it. Press Esc before releasing if you change your mind. A cancelled drag, an unknown target or a partial handoff should not start a second delivery. A ready bubble still requires you to drag the files into the intended app. Avoid sensitive windows even if a prompt appears. Custom password fields may be difficult to identify.

**Local drop checks.** MouseRoam checks the pointer position, window and process information on the receiving computer. Windows also checks the target’s privilege level and control type. The Mac adapter passes the batch identifier, input source and release coordinates through a local process channel for the current drag. This release record stays separate from the network file offer and the diagnostic shown below. Normal cross-computer pointer and file operations still send data to the paired device.

**Relay batches and temporary files.** The relay can list up to 10 batches, preparing two at once. A batch can contain up to 16 items. Copying a new selection may leave an earlier transfer running. Check the batch and destination before dragging. Removing a batch from the list can leave temporary copies on disk. Each workspace has a staging limit of 1 GiB and 128 batches. The running app checks for cleanup after about 24 hours or when the workspace next starts. The system may clear temporary files sooner. Use a regular folder for files you need to keep.

**To clear MouseRoam history**, use **Clear group history** on the current controller. Check each device, especially after reconnecting. An offline or older device may still hold entries. If the app reports that paths could not be updated, check local storage and choose **Retry** there. Retry updates that computer only. Clearing history leaves original files, received copies and the system clipboard in place.

## Disconnecting and revoking trust

Switching workspaces disconnects the current session. Finish transfers first. Each workspace pairs independently. Automatic selection can recognize previously paired devices. Use manual selection when you want to stay in one workspace.

Use **Device trust → Revoke trust…** for a paired computer or remove a group member from the administrator device. Revocation can leave old pairing files and a local record of the revoked identity. Rejoining requires fresh pairing.

**A disconnected group can take time to learn about a removal.** In free mode, previously authorized members may keep working directly while the administrator is unreachable. A device that changes its local network address can be discovered again. Rediscovery does not extend access or allow new members to join.

A signed authorization lasts at most 24 hours from issue, including time already elapsed. Older connections without a signed authorization can continue for up to five minutes. A separated device stops using that permission when it learns of revocation or the permission expires. If access must stop now, quit MouseRoam on the affected computers and verify each device before reconnecting.

## Diagnostics and feedback

**Before copying a report**, check who can receive text. Choose **Next copy stays here** immediately before copying or pause clipboard sharing to keep a copy local. **Copy log** replaces the clipboard with plain text. Normal permissions, direction, selected recipients and sharing pauses apply. **Copied** confirms a local write. A peer may receive the text before you paste it anywhere. System clipboard history or other apps may retain it.

The summary uses selected fields such as version, platform, UTC timestamps with milliseconds, network and permission status, pointer transport, the last fallback and up to ten recent screen-switch problems. The screen shows local time. A fallback can remain visible until the connection ends, even after UDP recovers. The summary excludes device names, IP addresses, file paths and typed content. Precise times and combinations of settings can still identify a session. Review the text locally and describe the problem in your own words. Keep the full summary out of public reports.

**Direct file pastes.** A failed replacement copy can invalidate an earlier remote selection. An online peer receiving the failure notice can guard one recognized shortcut for up to 10 seconds while the workspace and clipboard sequence remain unchanged. Check the selection again, especially before using a context menu. Progress displays can expose file names. Cancel on the receiving computer and inspect the destination. Completed files remain. To recognize late messages, the receiver keeps up to 128 recent finished batch IDs per peer in memory. This list contains no file names or paths. Cancellation cannot erase copies that have already been saved.

**Repeated paste shortcuts.** While a folder paste is running, the app checks the destination, workspace, selection and local clipboard state before it suppresses a second shortcut. A different folder, a new local copy or a slow response can leave the shortcut to the foreground app. That app may paste the local clipboard. Wait for completion and check the destination before retrying.

**Local checks.** Last screen switch and Last local display wake report local results. Optional developer motion statistics use local timing and counters. Leave them off in normal use. Never send raw diagnostic output, screen captures, security prompts or information typed during authentication.

**Last file drop** shows the most recent local result as a predefined category and a time. The app keeps that entry in memory for up to ten minutes, replacing it on a new result and clearing it on disconnection. That entry contains no coordinates, file names, paths, window titles or message text.

The local connection check can test peer discovery, permissions and the receiving folder. Status screens can show addresses, device names, filenames and clipboard previews. Development logs can include network details and errors.

For ordinary feedback, use a short description with invented examples and a general error category. Leave out logs, screenshots, clipboard content, file paths, codes and settings. See [Contributing](CONTRIBUTING.md). For possible unauthorized sharing or access, follow [Security](SECURITY.md).
