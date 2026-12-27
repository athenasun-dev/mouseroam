// SPDX-License-Identifier: MPL-2.0
#if PAIR_STORE_TESTS
import Foundation
import LocalAuthentication
import Security
import CryptoKit

// Compiled instead of the production Keychain. Only the test executable sees
// these controls. The synthetic key is scoped to the isolated executable.
final class Keychain {
    private let environment = ProcessInfo.processInfo.environment
    private var mode: String { environment["MOUSEROAM_TEST_PAIR_CASE"] ?? "allow" }
    private var interactive = false
    private var addedKey: Data?
    private var prompted = false
    private var lockedDuringLookup = false
    private var directory: URL {
        URL(fileURLWithPath: CommandLine.arguments[0]).deletingLastPathComponent()
    }

    private func isLocked(_ name: String) -> Bool {
        FileManager.default.fileExists(atPath: directory.appendingPathComponent("lock-" + name).path) &&
            !FileManager.default.fileExists(atPath: directory.appendingPathComponent("unlock-" + name).path)
    }

    func screenUnlocked() -> Bool { mode != "screen" && !isLocked("screen") }

    func allowInteraction(_ allowed: Bool) -> Bool {
        interactive = allowed
        return true
    }

    func unlocked() -> Bool { !lockedDuringLookup && !isLocked("keychain") }

    private func check(_ attributes: [String: Any]) {
        precondition(attributes[kSecClass as String] as? String == kSecClassGenericPassword as String)
        precondition(attributes[kSecAttrService as String] as? String == "local.crossscreen.pair.v1")
        precondition(attributes[kSecAttrAccount as String] as? String == "desktop")
    }

    func lookup(_ attributes: [String: Any]) -> (OSStatus, Data?) {
        check(attributes)
        // Labels on old or customized entries must not affect the lookup.
        precondition(attributes[kSecAttrLabel as String] == nil)
        precondition(attributes[kSecReturnData as String] as? Bool == true)
        precondition(attributes[kSecValueData as String] == nil)
        let context = attributes[kSecUseAuthenticationContext as String] as? LAContext
        if interactive {
            precondition(context == nil)
            if mode == "once" {
                precondition(!prompted)
                prompted = true
            }
            if let delay = Int(environment["MOUSEROAM_TEST_PAIR_DELAY_MS"] ?? "") {
                Thread.sleep(forTimeInterval: Double(max(0, min(delay, 120000))) / 1000)
            }
        } else {
            precondition(context?.interactionNotAllowed == true)
        }
        switch mode {
        case "lock-during-lookup":
            lockedDuringLookup = true
            return (errSecItemNotFound, nil)
        case "missing", "fresh":
            if let key = addedKey { return (errSecSuccess, key) }
            return (errSecItemNotFound, nil)
        case "corrupt": return (errSecSuccess, Data(count: 7))
        case "failed": return (errSecNotAvailable, nil)
        case "prompt", "once", "deny", "cancel", "locked":
            guard interactive else { return (errSecInteractionNotAllowed, nil) }
            if mode == "cancel" { return (errSecUserCanceled, nil) }
            if mode == "deny" { return (errSecAuthFailed, nil) }
            if mode == "locked" { return (errSecInteractionNotAllowed, nil) }
        default: break
        }
        return (errSecSuccess, Data(SHA256.hash(data: Data(directory.path.utf8))))
    }

    func add(_ attributes: [String: Any]) -> OSStatus {
        check(attributes)
        // Opening a historical record with a missing key must never create one.
        precondition(mode == "fresh" && !interactive && addedKey == nil)
        precondition(attributes[kSecAttrLabel as String] as? String == "MouseRoam 设备配对")
        precondition(attributes[kSecAttrAccessible as String] as? String == kSecAttrAccessibleWhenUnlockedThisDeviceOnly as String)
        addedKey = attributes[kSecValueData as String] as? Data
        precondition(addedKey?.count == 32)
        // Only a marker. The synthetic key never leaves this process.
        try! Data().write(to: directory.appendingPathComponent("created"), options: .withoutOverwriting)
        return errSecSuccess
    }
}
#endif
