// SPDX-License-Identifier: MPL-2.0
import AppKit
import WebKit

@MainActor
private final class NoNetwork: NSObject, WKNavigationDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        decisionHandler(.cancel)
    }
}

@MainActor
private final class Fixture {
    let runtime: URL
    let desktop: DesktopWindow
    private let delegate = NoNetwork()

    init(_ root: URL, _ mode: String, _ host: String) throws {
        let fs = FileManager.default
        runtime = root.appendingPathComponent(mode)
        let directory = runtime.appendingPathComponent("target/macos")
        try fs.createDirectory(at: directory, withIntermediateDirectories: true)
        func fake(_ file: URL, _ source: String) throws {
            try ("#!/bin/sh\nset -eu\n" + source + "\n").write(to: file, atomically: false, encoding: .utf8)
            try fs.setAttributes([.posixPermissions: 0o700], ofItemAtPath: file.path)
        }
        try fake(directory.appendingPathComponent("MacInput"), """
        test "$#" = 1 && test "$1" = --check || exit 6
        echo 'Input Monitoring: available'
        echo 'Accessibility / event posting: available'
        """)
        let node = runtime.appendingPathComponent("host-fixture")
        try fake(node, """
        test "$#" = 2 && test "$1" = "$PWD/desktop-host.mjs" && test "$2" = 43878 || exit 7
        echo started >> started
        url='http://127.0.0.1:43878/'
        wait_for() {
          for i in $(/usr/bin/seq 1 1200); do
            if test -f "$1"; then return; fi
            /bin/sleep .05
          done
          exit 8
        }
        \(host)
        while read -r command; do exit 9; done
        echo closed >> closed
        """)
        desktop = DesktopWindow(port: 43878, runtime: runtime, node: node)
        desktop.startHiddenFixture(delegate)
    }
    func signal(_ name: String) throws { try Data().write(to: runtime.appendingPathComponent(name)) }
    var starts: String? { try? String(contentsOf: runtime.appendingPathComponent("started"), encoding: .ascii) }
    var closed: Bool { FileManager.default.fileExists(atPath: runtime.appendingPathComponent("closed").path) }
    var waiting: Bool { desktop.fixtureSplash?.waitingForKeychain == true }
    func until(_ condition: () -> Bool, line: UInt = #line) async throws {
        for _ in 0..<300 {
            if condition() { return }
            try await Task.sleep(for: .milliseconds(20))
        }
        fatalError("condition not met at \(line)")
    }
}

@main
struct PairStoreWindowTest {
    @MainActor static func main() async throws {
        guard let temp = ProcessInfo.processInfo.environment["TMPDIR"],
              let resolved = realpath(temp, nil),
              String(cString: resolved).hasPrefix("/private/tmp/mouseroam-review-") else {
            fputs("Use an isolated mouseroam-review-* TMPDIR\n", stderr)
            exit(2)
        }
        let root = URL(fileURLWithPath: String(cString: resolved)).appendingPathComponent("window-" + UUID().uuidString)
        free(resolved)
        setenv("CROSSSCREEN_SETTINGS_FILE", root.appendingPathComponent("settings.json").path, 1)
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        let long = try Fixture(root, "long", """
        printf '%0200dkeychain-denied\\nkeychain-wa' 0
        /bin/sleep .15
        printf 'it\\r\\n%s\\n' "$url"
        wait_for allow
        echo keychain-ready
        wait_for deny
        printf 'keychain-wait\\nkeychain-denied\\nkeychain-ready\\n'
        """)
        defer { long.desktop.close() }
        let timeout = try Fixture(root, "timeout", "echo keychain-ready")
        defer { timeout.desktop.close() }
        let delayed = try Fixture(root, "delayed", """
        echo keychain-wait
        wait_for allow
        echo keychain-ready
        wait_for publish
        echo "$url"
        """)
        defer { delayed.desktop.close() }
        try await delayed.until { delayed.waiting }
        try await long.until { long.waiting && long.desktop.fixtureReady }
        long.desktop.fixturePageReady()
        precondition(long.waiting)
        let retry = try Fixture(root, "retry", """
        if test -f closed; then
          printf 'keychain-wait\\nkeychain-ready\\n%s\\n' "$url"
        else
          printf 'keychain-wait\\nkeychain-denied\\n%s\\n' "$url"
        fi
        """)
        defer { retry.desktop.close() }
        try await retry.until { retry.closed && retry.desktop.fixtureSheet != nil && retry.desktop.fixtureStopped }
        try await Task.sleep(for: .milliseconds(300))
        precondition(retry.starts == "started\n" && !retry.desktop.fixtureReady && retry.desktop.fixtureFailed)
        retry.desktop.retryFixture()
        try await retry.until { retry.desktop.fixtureReady && !retry.waiting }
        retry.desktop.fixturePageReady()
        precondition(retry.starts == "started\nstarted\n" && retry.desktop.fixtureSplash == nil && !retry.desktop.fixtureFailed)
        retry.desktop.close()
        print("PASS: denial, no automatic restart, explicit retry and normal startup")
        let cancel = try Fixture(root, "cancel", "echo keychain-wait")
        try await cancel.until { cancel.waiting }
        cancel.desktop.close()
        try await cancel.until { cancel.closed && cancel.desktop.fixtureStopped }
        precondition(!cancel.desktop.fixtureFailed)
        let crash = try Fixture(root, "crash", "echo keychain-wait; /bin/sleep .1; exit 10")
        defer { crash.desktop.close() }
        try await crash.until { crash.desktop.fixtureStopped && crash.desktop.fixtureFailed }
        precondition(crash.desktop.fixtureSplash == nil)
        print("PASS: quit during approval and unexpected host exit")
        try await Task.sleep(for: .seconds(16))
        precondition(long.waiting && !long.desktop.fixtureFailed && !long.closed)
        precondition(long.desktop.fixtureSplash?.window?.standardWindowButton(.closeButton)?.isHidden == false)
        precondition(timeout.desktop.fixtureFailed && timeout.closed && timeout.desktop.fixtureStopped)
        try long.signal("allow")
        try await long.until { long.desktop.fixtureSplash == nil }
        precondition(long.desktop.fixtureReady && !long.desktop.fixtureFailed)
        print("PASS: fragmented wait, early page, >15s approval, ordinary timeout and successful resume")
        try delayed.signal("allow")
        try await delayed.until { !delayed.waiting }
        try await Task.sleep(for: .milliseconds(500))
        precondition(!delayed.desktop.fixtureFailed && !delayed.desktop.fixtureReady && delayed.desktop.fixtureSplash != nil)
        try delayed.signal("publish")
        try await delayed.until { delayed.desktop.fixtureReady }
        delayed.desktop.fixturePageReady()
        precondition(delayed.desktop.fixtureSplash == nil && !delayed.desktop.fixtureFailed)
        print("PASS: startup budget after approval and delayed URL")
        try long.signal("deny")
        try await long.until { long.closed && long.desktop.fixtureStopped && long.desktop.fixtureFailed }
        precondition(long.desktop.fixtureSheet != nil && !app.isActive)
        print("PASS: subsequent denial after page reveal, no focus change")
    }
}
