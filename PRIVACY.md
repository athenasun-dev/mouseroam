# What MouseRoam shares

This guide covers the Windows and macOS desktop apps in **2.1.0-rc.7**.

**Before pairing, check who will be on the same desk.** In the default workspace, clipboard sharing starts on for text, images and files. An authorized computer can receive a copy even when your pointer is elsewhere. Additional workspaces start with clipboard sharing off. Each workspace remembers its own settings.

Read the sharing summary when creating a group, joining one or inviting a device. It describes the workspace, categories, directions and recipients. Use **Settings → Clipboard & incoming files** to review the switches on each computer. For a first test, copy a made-up phrase. Keep passwords, customer data and work documents out of the test.

**To stop all sharing on this computer, choose Quit MouseRoam from the menu bar or system tray.** Closing the window leaves the app running.

**Start at login** is off by default and applies only to the current computer. When enabled it can restore a trusted connection and its existing sharing settings in the background. Recheck temporary pauses after restarting. Turn off the relevant category or direction for a lasting restriction. Uninstalling preserves local preferences and pairing records. Revoke trust before removing an installation if you want the device to lose access.

## Pairing recovery and Mac permissions

The first pairing uses the current workspace. Keychain access denied or locked is a reason to stop and review permissions. Only a confirmed replacement of an unusable protected record after a new pairing can leave a separate encrypted recovery copy on disk. It is outside normal loading and may persist after uninstall. Never attach it to a report.

If input permission is lost on the Mac, control should return locally. Input sharing and file delivery have separate lifetimes. An accepted transfer can continue. Quit both apps to stop sharing. After restoring permissions the app verifies its input listener before enabling control. Restart if required.

## What crosses the network

MouseRoam uses your local network. Pairing and sharing do not require a MouseRoam account or cloud storage.

| Activity | What other computers can receive |
| --- | --- |
| Discovery | Local network discovery can reveal a network address, service port and public certificate fingerprint. Discovery helps locate a computer. Pairing establishes trust separately. |
| Pairing and layout | Paired devices can exchange computer names, desk names, addresses, operating system, device type, screen sizes and positions, permissions and connection status. Your computer name may include your real name. |
| Keyboard and mouse | While you control another screen, that computer receives keyboard and pointer events. Check the active screen before typing. On macOS, Input Monitoring lets the app read input and Accessibility lets it control the destination. |
| Clipboard | Eligible devices on the same desk can receive copied text, supported formatting, images and file details. In a group, use **Next copy** to select a specific recipient when available. Group coordination can involve another paired computer. |
| Files | Copying files can share names, sizes and order before a paste. Pasting, dropping or sending a file transfers its contents to the destination. Folder transfers include relative names and structure. |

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
| Chat attachments | The first paste prepares verified temporary copies on the receiving computer and places file references on its system clipboard. The second paste hands them to the selected app. Some apps upload before you press Send. Review the conversation and use only files you can share. Clearing history cannot recall a copy already given to another app. |
| Received files | The default receiving folder starts as Downloads when available. Change or disable it under **Clipboard & incoming files**. A task already in progress can keep its original destination. A brief interruption can allow a transfer to resume. Saved copies remain under the recipient’s control. |

**To clear MouseRoam history**, use **Clear group history** on the current controller. Check each device, especially after reconnecting. An offline or older device may still hold entries. If the app reports that paths could not be updated, check local storage and choose **Retry** there. Retry updates that computer only. Clearing history leaves original files, received copies and the system clipboard in place.

## Disconnecting and revoking trust

Switching workspaces disconnects the current session. Finish transfers first. Each workspace pairs independently. Automatic selection can recognize previously paired devices. Use manual selection when you want to stay in one workspace.

Use **Device trust → Revoke trust…** for a paired computer or remove a group member from the administrator device. Revocation can leave old pairing files and a local record of the revoked identity. Rejoining requires fresh pairing.

**A disconnected group can take time to learn about a removal.** In free mode, previously authorized members may keep working directly while the administrator is unreachable. A device that changes its local network address can be discovered again. Rediscovery does not extend access or allow new members to join.

A signed authorization lasts at most 24 hours from issue, including time already elapsed. Older connections without a signed authorization can continue for up to five minutes. A separated device stops using that permission when it learns of revocation or the permission expires. If access must stop now, quit MouseRoam on the affected computers and verify each device before reconnecting.

## Diagnostics and feedback

The local connection check can test peer discovery, permissions and the receiving folder. Status screens can show addresses, device names, filenames and clipboard previews. Development logs can include network details and errors.

For ordinary feedback, use a short description with invented examples and a general error category. Leave out logs, screenshots, clipboard content, file paths, codes and settings. See [Contributing](CONTRIBUTING.md). For possible unauthorized sharing or access, follow [Security](SECURITY.md).
