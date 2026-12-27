// SPDX-License-Identifier: MPL-2.0
import Foundation
import CoreGraphics
import CryptoKit
import LocalAuthentication
import Security

// Private, serialized stdin/stdout only. Never send the encryption key, log
// request contents or use command line arguments for pairing material.
private let service = "local.crossscreen.pair.v1"
private let label = "MouseRoam 设备配对"
private let plainLimit = 65535
private let sealedLimit = plainLimit + 12 + 16 // V1 combined GCM nonce and tag.
private let query: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: service,
    kSecAttrAccount as String: "desktop"
]

#if !PAIR_STORE_TESTS
private final class Keychain {
    func screenUnlocked() -> Bool {
        guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
        return session["CGSSessionScreenIsLocked"] as? Bool != true &&
            session["kCGSSessionOnConsoleKey"] as? Bool != false
    }

    // V1 uses the macOS file keychain. LAContext alone does not cover all
    // legacy ACL prompts. Limit the legacy interaction flag to this process.
    func allowInteraction(_ allowed: Bool) -> Bool {
        SecKeychainSetUserInteractionAllowed(allowed) == errSecSuccess
    }

    func unlocked() -> Bool {
        var status: SecKeychainStatus = 0
        return SecKeychainGetStatus(nil, &status) == errSecSuccess &&
            (status & SecKeychainStatus(kSecUnlockStateStatus)) != 0
    }

    func lookup(_ attributes: [String: Any]) -> (OSStatus, Data?) {
        var result: CFTypeRef?
        let status = SecItemCopyMatching(attributes as CFDictionary, &result)
        return (status, result as? Data)
    }

    func add(_ attributes: [String: Any]) -> OSStatus {
        SecItemAdd(attributes as CFDictionary, nil)
    }
}
#endif

private func reply(_ line: String) {
    do { try FileHandle.standardOutput.write(contentsOf: Data((line + "\n").utf8)) }
    catch { exit(0) }
}

private final class PairService {
    private let store = Keychain()
    private var cached: SymmetricKey?
    private var denied = false
    var hasCache: Bool { cached != nil }

    func invalidateIfLocked() {
        if cached != nil && (!store.screenUnlocked() || !store.unlocked()) {
            cached = nil
        }
    }

    private func silentQuery() -> [String: Any] {
        var match = query
        let context = LAContext()
        context.interactionNotAllowed = true
        match[kSecUseAuthenticationContext as String] = context
        return match
    }

    private func load(create: Bool, interactive: Bool) -> OSStatus {
        var attributes = interactive ? query : silentQuery()
        attributes[kSecReturnData as String] = true
        let (status, bytes) = store.lookup(attributes)
        if status == errSecSuccess {
            guard let bytes, bytes.count == 32 else { return errSecDecode }
            cached = SymmetricKey(data: bytes)
        } else if status == errSecItemNotFound && create {
            let key = SymmetricKey(size: .bits256)
            var entry = query
            // Label only new items. Even a metadata-only update of a legacy
            // item can request a second authorization after a successful read.
            entry[kSecAttrLabel as String] = label
            entry[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            entry[kSecValueData as String] = key.withUnsafeBytes { Data($0) }
            let added = store.add(entry)
            guard added == errSecSuccess else { return added }
            cached = key
            return errSecSuccess
        }
        return status
    }

    private func authorize(create: Bool, quiet: Bool) -> String? {
        if denied { return "denied" }
        invalidateIfLocked()
        if cached != nil { return nil }
        guard store.screenUnlocked() else { return "locked" }
        guard store.allowInteraction(false) else { return "failed" }
        var status = store.unlocked() ? load(create: create, interactive: false) : errSecInteractionNotAllowed
        if status == errSecInteractionNotAllowed || status == errSecAuthFailed || status == errSecInteractionRequired {
            guard !quiet, store.screenUnlocked() else { return "locked" }
            reply("waiting")
            guard store.allowInteraction(true) else { denied = true; return "denied" }
            status = load(create: create, interactive: true)
            guard store.allowInteraction(false) else { cached = nil; denied = true; return "denied" }
        }
        switch status {
        case errSecSuccess:
            invalidateIfLocked()
            guard cached != nil else { return "locked" }
            return nil
        case errSecItemNotFound:
            guard !create else { return "failed" }
            guard store.screenUnlocked(), store.unlocked() else { return "locked" }
            return "pair-invalid"
        case errSecDecode:
            return "invalid"
        case errSecAuthFailed, errSecInteractionNotAllowed, errSecInteractionRequired, errSecUserCanceled:
            if quiet { return "locked" }
            denied = true
            return "denied"
        default:
            return "failed"
        }
    }

    func handle(_ line: Data) -> String {
        guard let text = String(data: line, encoding: .ascii), let space = text.firstIndex(of: " ") else { return "invalid" }
        let mode = text[..<space]
        let seal = mode == "seal"
        guard seal || mode == "open" || mode == "quiet",
              let data = Data(base64Encoded: String(text[text.index(after: space)...])),
              data.count > (seal ? 0 : 28), data.count <= (seal ? plainLimit : sealedLimit) else { return "invalid" }
        if let error = authorize(create: seal, quiet: mode == "quiet") { return error }
        guard let key = cached else { return "locked" }
        do {
            let output: Data
            if seal {
                guard let combined = try AES.GCM.seal(data, using: key).combined else { return "failed" }
                output = combined
            } else {
                output = try AES.GCM.open(AES.GCM.SealedBox(combined: data), using: key)
            }
            invalidateIfLocked()
            guard cached != nil else { return "locked" }
            return "ok " + output.base64EncodedString()
        } catch CryptoKitError.authenticationFailure where !seal {
            // A different key may have been created for another workspace.
            // Only a verified failed open can enable recovery, never a lock.
            invalidateIfLocked()
            return cached == nil ? "locked" : "pair-invalid"
        } catch { return seal ? "failed" : "invalid" }
    }
}

private func serve() {
    let service = PairService()
    var input = pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0)
    var buffer = [UInt8](repeating: 0, count: 8192)
    var line = Data()
    let limit = 6 + 4 * ((sealedLimit + 2) / 3)
    while true {
        // Expire authorization during idle screen / keychain locks as well.
        let polled = poll(&input, 1, service.hasCache ? 1000 : -1)
        if polled < 0 { if errno == EINTR { continue }; return }
        if polled == 0 { service.invalidateIfLocked(); continue }
        let count = read(STDIN_FILENO, &buffer, buffer.count)
        if count < 0 && errno == EINTR { continue }
        guard count > 0 else { return }
        for byte in buffer.prefix(count) {
            if byte == 10 {
                autoreleasepool { reply(line.count > limit ? "invalid" : service.handle(line)) }
                line = Data()
            } else if line.count <= limit { line.append(byte) }
        }
    }
}

guard CommandLine.arguments.count == 2, CommandLine.arguments.last == "--serve" else { exit(1) }
// Exit even if the caller disappears while the system is awaiting permission.
private let parent = getppid()
guard parent > 1 else { exit(0) }
private let watcher = DispatchSource.makeProcessSource(identifier: parent, eventMask: .exit, queue: .global())
watcher.setEventHandler { _exit(0) }
watcher.resume()
guard getppid() == parent else { exit(0) }
serve()
