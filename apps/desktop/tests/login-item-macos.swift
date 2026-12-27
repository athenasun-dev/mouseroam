// SPDX-License-Identifier: MPL-2.0
import Foundation
#if LOGIN_WINDOW_TESTS
import AppKit
import WebKit
#endif

private enum TestFailure: Error { case refused }

private final class MockStore: LoginItemStore {
    var contents: Data?
    var approval = false
    var refused = false
    var unchanged = false
    var changes = 0
    func read() throws -> Data? { contents }
    func requiresApproval() -> Bool { approval }
    func replace(_ previous: Data?, with next: Data?) throws {
        precondition(previous == contents)
        guard !refused else { throw TestFailure.refused }
        changes += 1
        if !unchanged { contents = next }
    }
}

@main
struct LoginItemTest {
    private static func stateAndFiles(_ root: URL) throws {
        let memory = MockStore()
        let path = "/测试 位置 &; $HOME/MouseRoam.app/Contents/MacOS/MouseRoam"
        let item = LoginItem(executable: path, store: memory)
        precondition(item.request("login-get") == .off && memory.changes == 0)
        precondition(item.request("login-on /other") == .error && memory.changes == 0)
        precondition(item.request("login-on") == .on && memory.changes == 1)
        precondition(item.request("login-on") == .on && memory.changes == 1)
        let original = memory.contents!
        var plist = try PropertyListSerialization.propertyList(from: original, format: nil) as! [String: Any]
        precondition(plist["ProgramArguments"] as? [String] == [path, "--login-item"])
        precondition(plist["RunAtLoad"] as? Bool == true && plist["LimitLoadToSessionType"] as? String == "Aqua")
        precondition(plist["KeepAlive"] == nil && plist.count == 4)
        memory.approval = true
        precondition(item.request("login-get") == .approval && item.request("login-on") == .approval)
        precondition(memory.changes == 1)
        let moved = LoginItem(executable: "/other" + path, store: memory)
        precondition(moved.request("login-get") == .stale && memory.changes == 1)
        memory.approval = false
        precondition(moved.request("login-on") == .on && item.request("login-get") == .stale)
        memory.refused = true
        precondition(moved.request("login-off") == .error && moved.request("login-get") == .on)
        memory.refused = false
        memory.unchanged = true
        precondition(moved.request("login-off") == .error)
        memory.unchanged = false
        precondition(item.request("login-off") == .off && memory.contents == nil)
        precondition(item.request("login-off") == .off)
        memory.unchanged = true
        precondition(item.request("login-on") == .error)
        plist["KeepAlive"] = true
        let foreign = try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0)
        let changes = memory.changes
        for bad in [foreign, Data("invalid".utf8)] {
            memory.contents = bad
            for signal in ["login-on", "login-off", "login-get"] {
                precondition(item.request(signal) == .error && memory.changes == changes)
            }
        }
        print("PASS: default off, exact arguments, approval, stale path, readback, refusal and foreign job")

        let fs = FileManager.default
        let folder = root.appendingPathComponent("fixture")
        let disk = UserLoginItemStore(directory: folder)
        let initial = try disk.read()
        precondition(initial == nil && !fs.fileExists(atPath: folder.path))
        try disk.replace(nil, with: original)
        let actual = try disk.read()
        precondition(actual == original)
        let link = root.appendingPathComponent("alias")
        try fs.createSymbolicLink(at: link, withDestinationURL: folder)
        let linked = UserLoginItemStore(directory: link)
        do { _ = try linked.read(); fatalError("accepted linked folder") } catch {}
        let collision = root.appendingPathComponent("collision")
        try fs.createDirectory(at: collision, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        let name = LoginItem.label + ".plist"
        try fs.createSymbolicLink(at: collision.appendingPathComponent(name), withDestinationURL: folder.appendingPathComponent(name))
        let badDisk = UserLoginItemStore(directory: collision)
        do { _ = try badDisk.read(); fatalError("accepted linked file") } catch {}
        do { try disk.replace(nil, with: foreign); fatalError("accepted conflicting write") } catch {}
        let after = try disk.read()
        precondition(after == original)
        print("PASS: synthetic file, links and write conflicts, no user login services modified")

        for page in ["http://127.0.0.1:1234/#general", "https://127.0.0.1:1234/#general",
                     "http://127.0.0.1:9999/#general", "http://localhost:1234/#general",
                     "http://127.0.0.1:1234/#clipboard-history", "http://127.0.0.1:1234/?x#general",
                     "http://127.0.0.1:1234/status#general", "http://user@127.0.0.1:1234/#general"] {
            let allowed = page == "http://127.0.0.1:1234/#general"
            precondition(LoginItem.accepts("login-on", page: URL(string: page), port: 1234) == allowed)
            precondition(LoginItem.accepts("login-off", page: URL(string: page), port: 1234) == allowed)
            precondition(!LoginItem.accepts("login-exec", page: URL(string: page), port: 1234))
        }
        print("PASS: fixed commands and local settings origin")
    }

#if LOGIN_WINDOW_TESTS
    // The desktop window uses standalone synthetic processes. Never probe
    // MacInput, run the installed app, call show(), or change system settings.
    @MainActor private static func exerciseWindow(_ root: URL) async throws {
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        let fs = FileManager.default
        let count = app.windows.count
        func fake(_ file: URL, _ source: String) throws {
            try ("#!/bin/sh\nset -eu\n" + source + "\n").write(to: file, atomically: false, encoding: .utf8)
            try fs.setAttributes([.posixPermissions: 0o700], ofItemAtPath: file.path)
        }
        func awaitMarker(_ file: URL) async throws {
            for _ in 0..<180 {
                if fs.fileExists(atPath: file.path) { return }
                try await Task.sleep(for: .milliseconds(20))
            }
            throw TestFailure.refused
        }
        for mode in ["missing", "invalid", "failure", "ready"] {
            let folder = root.appendingPathComponent(mode)
            let bin = folder.appendingPathComponent("target/macos")
            try fs.createDirectory(at: bin, withIntermediateDirectories: true)
            let probe = bin.appendingPathComponent("MacInput")
            let node = folder.appendingPathComponent("host-fixture")
            try fake(probe, """
            test "$#" = 1 && test "$1" = --check || exit 6
            echo check >> "$0.ran"
            \(mode == "invalid" ? "exit 1" : "")
            echo 'Input Monitoring: available'
            echo 'Accessibility / event posting: \(mode == "missing" ? "missing" : "available")'
            """)
            try fake(node, """
            test "$#" = 3 && test "$1" = "$PWD/desktop-host.mjs" && test "$2" = 43878 && test "$3" = --login-item || exit 7
            echo started >> started
            \(mode == "failure" ? "exit 1" : "")
            echo 'http://127.0.0.1:43878/'
            while read -r command; do echo "$command" >> signal; done
            echo done > closed
            """)
            let desktop = DesktopWindow(port: 43878, runtime: folder, node: node)
            defer { desktop.close() }
            desktop.startAtLogin()
            desktop.startAtLogin()
            let checked = bin.appendingPathComponent("MacInput.ran")
            let started = folder.appendingPathComponent("started")
            let signal = folder.appendingPathComponent("signal")
            try await awaitMarker(checked)
            let permitted = mode == "failure" || mode == "ready"
            if permitted { try await awaitMarker(started) }
            try await Task.sleep(for: .milliseconds(260))
            precondition(!fs.fileExists(atPath: signal.path))
            precondition(fs.fileExists(atPath: started.path) == permitted)
            let probes = try String(contentsOf: checked, encoding: .utf8)
            precondition(probes == "check\n")
            if mode == "ready" {
                desktop.resumeForUser()
                desktop.resumeForUser()
                try await awaitMarker(signal)
                desktop.close()
                try await awaitMarker(folder.appendingPathComponent("closed"))
                let received = try String(contentsOf: signal, encoding: .utf8)
                let launches = try String(contentsOf: started, encoding: .utf8)
                precondition(received == "show\n" && launches == "started\n")
            }
            precondition(app.windows.count == count && !app.isActive)
            print("PASS: hidden launch [\(mode)] with no focus or UI")
        }
    }
#endif

    @MainActor static func main() async throws {
        guard let resolved = realpath(ProcessInfo.processInfo.environment["TMPDIR"] ?? "/", nil),
              String(cString: resolved).hasPrefix("/private/tmp/mouseroam-review-") else {
            fputs("Use an isolated mouseroam-review-* TMPDIR\n", stderr)
            exit(2)
        }
        let temp = URL(fileURLWithPath: String(cString: resolved))
        free(resolved)
        let root = temp.appendingPathComponent("login-" + UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        try stateAndFiles(root)
#if LOGIN_WINDOW_TESTS
        try await exerciseWindow(root)
#endif
    }
}
