// SPDX-License-Identifier: MPL-2.0
// swiftc native/macos/LoginItem.swift tests/installer-mac-upgrade.swift -o "$Q/upgrade"
// Run with TMPDIR under /private/tmp/mouseroam-review-*. No system registration.
import Foundation

private enum Conflict: Error { case changed }

// Only the last exercise touches a synthetic file. Never query the user's
// ServiceManagement status, resolve a running app or launch a real host.
private final class Fixture: LoginItemStore {
    var contents: Data?
    var reads = 0, writes = 0
    var blocked = false, refuse = false, lostWrite = false, disabledDuringCheck = false
    let disk: UserLoginItemStore?

    init(_ disk: UserLoginItemStore? = nil) { self.disk = disk }
    func read() throws -> Data? {
        reads += 1
        if let disk { return try disk.read() }
        return contents
    }
    func requiresApproval() -> Bool {
        if disabledDuringCheck { contents = nil }
        return blocked
    }
    func replace(_ previous: Data?, with next: Data?) throws {
        precondition(previous != nil && next != nil, "installation never enables or removes an item")
        guard !refuse, previous == (try read()) else { throw Conflict.changed }
        if lostWrite { return }
        if let disk { try disk.replace(previous, with: next) }
        else { contents = next }
        writes += 1
    }
}

@main
private enum InstallerMacUpgrade {
    static let home = "/FixtureAccount"
    static let installed = "/Applications/MouseRoam.app"
    static let old = home + "/Downloads/旧版 & tools/MouseRoam.app"
    static let suffix = "/Contents/MacOS/MouseRoam"

    static func prepare(_ store: Fixture, app: String = installed, auto: Bool = false,
                        readOnly: Bool = false, busy: Bool = false) -> LoginItem.Launch {
        LoginItem.prepareLaunch(automatic: auto, bundle: app, home: home,
            readOnly: readOnly, anotherRunning: busy,
            item: LoginItem(executable: app + suffix, store: store))
    }

    static func record(_ app: String, extra: [String: Any] = [:]) throws -> Data {
        let plist: [String: Any] = ["Label": "local.mouseroam.desktop.login",
            "ProgramArguments": [app + suffix, "--login-item"],
            "LimitLoadToSessionType": "Aqua", "RunAtLoad": true]
        return try PropertyListSerialization.data(fromPropertyList: plist.merging(extra) { _, new in new },
                                                    format: .xml, options: 0)
    }

    static func main() throws {
        let original = try record(old)
        let source = Fixture()
        source.contents = original
        precondition(prepare(source, readOnly: true) == .installFirst)
        precondition(prepare(source, auto: true, readOnly: true) == .silentExit)
        precondition(prepare(source, app: "/private/tmp/AppTranslocation/uuid/d/MouseRoam.app") == .installFirst)
        precondition(prepare(source, busy: true) == .alreadyOpen)
        precondition(prepare(source, auto: true, busy: true) == .silentExit)
        precondition(prepare(source, app: old) == .proceed)
        precondition(prepare(source, app: "/tmp" + installed) == .proceed)
        precondition(source.reads == 0 && source.writes == 0)
        precondition(prepare(source, auto: true) == .silentExit && source.writes == 0)
        print("PASS: read-only image, translocation, old instance, ZIP and silent launch guards")

        for path in [installed, home + installed] {
            let store = Fixture()
            precondition(prepare(store, app: path) == .proceed)
            precondition(prepare(store, app: path, auto: true) == .silentExit)
            precondition(store.writes == 0 && store.contents == nil)
            store.contents = original
            store.blocked = true
            precondition(prepare(store, app: path) == .checkLocation)
            precondition(store.writes == 0 && store.contents == original)
            store.blocked = false
            precondition(prepare(store, app: path) == .proceed)
            let expected = try record(path)
            precondition(store.writes == 1 && store.contents == expected)
            precondition(prepare(store, app: path) == .proceed)
            precondition(prepare(store, app: path, auto: true) == .proceed)
            store.blocked = true
            precondition(prepare(store, app: path, auto: true) == .silentExit)
            precondition(prepare(store, app: path) == .proceed && store.writes == 1)
        }
        print("PASS: both Applications locations, off, enabled, approval blocked and repeat upgrade")

        for foreign in try [record(old, extra: ["RunAtLoad": 1]), record(old, extra: ["KeepAlive": false]),
            record(old, extra: ["ProgramArguments": [old + suffix, "--login-item", "other"]]),
            record(old, extra: ["Label": "other"]), Data("broken".utf8)] {
            source.contents = foreign
            precondition(prepare(source) == .checkStatus && source.contents == foreign)
        }
        for path in ["/FixtureAccount/Other.app", "/tmp/../MouseRoam.app", "/tmp/./MouseRoam.app",
                     "/tmp//MouseRoam.app", "/tmp/\n/MouseRoam.app"] {
            let other = try record(path)
            source.contents = other
            precondition(prepare(source) == .checkLocation && source.contents == other)
        }
        source.contents = original
        source.refuse = true
        precondition(prepare(source) == .checkStatus && source.contents == original)
        source.refuse = false
        source.lostWrite = true
        precondition(prepare(source) == .checkStatus && source.contents == original)
        source.lostWrite = false
        source.disabledDuringCheck = true
        precondition(prepare(source) == .checkStatus && source.contents == nil && source.writes == 0)
        print("PASS: foreign and damaged records, write refusal, readback failure and concurrent opt-out")

        guard let resolved = realpath(ProcessInfo.processInfo.environment["TMPDIR"] ?? "/", nil),
              String(cString: resolved).hasPrefix("/private/tmp/mouseroam-review-") else {
            fputs("Use an isolated mouseroam-review-* TMPDIR\n", stderr)
            exit(2)
        }
        let temp = URL(fileURLWithPath: String(cString: resolved))
        free(resolved)
        let folder = temp.appendingPathComponent("app-upgrade-" + UUID().uuidString)
        let disk = UserLoginItemStore(directory: folder)
        let fixture = Fixture(disk)
        precondition(prepare(fixture) == .proceed && !FileManager.default.fileExists(atPath: folder.path))
        try disk.replace(nil, with: original)
        precondition(prepare(fixture) == .proceed && fixture.writes == 1)
        let saved = try disk.read()
        let expected = try record(installed)
        precondition(saved == expected)
        print("PASS: real isolated file replacement and no folder created when disabled")
    }
}
