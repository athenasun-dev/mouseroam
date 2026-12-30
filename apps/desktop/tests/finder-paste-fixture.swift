// SPDX-License-Identifier: MPL-2.0
import AppKit
import ApplicationServices
import Foundation

func report(_ message: String) {
    FileHandle.standardError.write(Data((message + "\n").utf8))
}

@main
struct FinderPasteFixture {
    @MainActor
    static func main() async {
        let args = CommandLine.arguments
        if args.count == 3, args[1] == "--resolve" {
            guard let app = NSWorkspace.shared.frontmostApplication, app.bundleIdentifier == "com.apple.finder",
                  let target = FinderPasteLocation.resolve(process: app.processIdentifier),
                  target.directory.resolvingSymlinksInPath() == URL(fileURLWithPath: args[2], isDirectory: true).resolvingSymlinksInPath() else {
                report("Finder did not expose the expected folder")
                exit(1)
            }
            print("PASS: Finder exposed the exact folder")
            return
        }
        if args.count == 4, ["--receive", "--receive-desktop"].contains(args[1]), let port = UInt16(args[2]) {
            let board = NSPasteboard.withUniqueName()
            let directory = URL(fileURLWithPath: args[3]).deletingLastPathComponent().resolvingSymlinksInPath()
            let desktop = args[1] == "--receive-desktop"
                ? FileManager.default.urls(for: .desktopDirectory, in: .userDomainMask).first?.resolvingSymlinksInPath() : nil
            let paste = FinderFilePaste(port: port, board: board, locate: { process in
                guard let target = FinderPasteLocation.resolve(process: process),
                      target.directory.resolvingSymlinksInPath().path == (desktop ?? directory).path else { return nil }
                if desktop == nil { return target }
                // Verify actual desktop focus while confining writes to the isolated test directory.
                return FinderPasteTarget(process: target.process, window: target.window, view: target.view, directory: directory)
            })
            paste.setOnline(true)
            var handled = false
            for _ in 0..<75 {
                handled = paste.handlesPasteKey(down: true, flags: desktop == nil ? .maskCommand : .maskControl, origin: .peer, allow: true)
                if handled { break }
                try? await Task.sleep(for: .milliseconds(40))
            }
            expect(handled)
            expect(paste.handlesPasteKey(down: false, flags: [], origin: .peer, allow: true))
            for _ in 0..<150 {
                if FileManager.default.fileExists(atPath: args[3]) { paste.setOnline(false); return }
                try? await Task.sleep(for: .milliseconds(40))
            }
            report("Finder paste did not publish the expected file")
            exit(1)
        }
        if args.count == 4, args[1] == "--repeat", let port = UInt16(args[2]) {
            await verifyRepeat(port, root: URL(fileURLWithPath: args[3], isDirectory: true))
            return
        }
        guard args.count == 3, let port = UInt16(args[1]) else { exit(2) }
        let board = NSPasteboard.withUniqueName()
        let changes = ChangeableLocation(URL(fileURLWithPath: args[2], isDirectory: true))
        let onFinder = FrontProcess()
        let paste = FinderFilePaste(port: port, board: board,
            locate: { process in changes.resolve(process) },
            foreground: { onFinder.active ? 123 : nil })
        paste.setOnline(true)
        try? await Task.sleep(for: .milliseconds(550))
        expect(paste.peerCopyFlags(.maskControl) == .maskCommand)
        expect(paste.peerCopyFlags([.maskControl, .maskShift]) == [.maskControl, .maskShift])
        expect(!paste.handlesPasteKey(down: true, flags: .maskControl, origin: .local, allow: true))
        expect(!paste.handlesPasteKey(down: true, flags: [.maskControl, .maskShift], origin: .peer, allow: true))
        expect(!paste.handlesPasteKey(down: true, flags: [.maskCommand, .maskShift], origin: .local, allow: true))
        expect(!paste.handlesPasteKey(down: true, flags: .maskCommand, origin: .local, allow: false))
        onFinder.active = false
        expect(paste.peerCopyFlags(.maskControl) == .maskControl)
        expect(!paste.handlesPasteKey(down: true, flags: .maskCommand, origin: .local, allow: true))
        onFinder.active = true
        expect(paste.handlesPasteKey(down: true, flags: .maskControl, origin: .peer, allow: true))
        expect(paste.handlesPasteKey(down: true, flags: .maskControl, origin: .peer, allow: true))
        expect(paste.handlesPasteKey(down: false, flags: [], origin: .peer, allow: true))
        try? await Task.sleep(for: .milliseconds(400))

        changes.cancelNextResolution()
        expect(paste.handlesPasteKey(down: true, flags: .maskCommand, origin: .local, allow: true))
        expect(paste.handlesPasteKey(down: false, flags: [], origin: .local, allow: true))
        try? await Task.sleep(for: .milliseconds(400))
        board.clearContents()
        board.setString("new local clipboard", forType: .string)
        try? await Task.sleep(for: .milliseconds(300))
        expect(!paste.handlesPasteKey(down: true, flags: .maskCommand, origin: .local, allow: true))
        paste.setOnline(false)
        expect(!paste.handlesPasteKey(down: true, flags: .maskCommand, origin: .local, allow: true))
    }

    @MainActor
    static func verifyRepeat(_ port: UInt16, root: URL) async {
        let board = NSPasteboard.withUniqueName()
        let previous = root.appendingPathComponent("A.txt")
        expect(board.writeObjects([previous as NSURL]))
        let revision = board.changeCount
        let changes = ChangeableLocation(root)
        let front = FrontProcess()
        let paste = FinderFilePaste(port: port, board: board,
            locate: { changes.resolve($0) }, foreground: { front.active ? 123 : nil })
        func press(_ origin: FinderFilePaste.KeyOrigin = .local, allow: Bool = true,
                   flags: CGEventFlags = .maskCommand) -> Bool {
            let down = paste.handlesPasteKey(down: true, flags: flags, origin: origin, allow: allow)
            expect(paste.handlesPasteKey(down: false, flags: [], origin: origin, allow: allow) == down)
            return down
        }
        func signal(_ mode: String) {
            do { try mode.write(to: root.appendingPathComponent("mode"), atomically: true, encoding: .utf8) }
            catch { exit(1) }
        }
        paste.setOnline(true)
        try? await Task.sleep(for: .milliseconds(500))
        expect(press())
        try? await Task.sleep(for: .milliseconds(550))
        expect(FileManager.default.fileExists(atPath: root.appendingPathComponent("pending").path))
        expect(press() && press(.peer, flags: .maskControl))
        expect(!press(allow: false) && !press(flags: [.maskShift, .maskCommand]))
        front.active = false
        expect(!press())
        front.active = true
        for change in [ChangeableLocation.Change.folder, .window, .view, .unavailable] {
            changes.cancelNextResolution(change)
            expect(!press())
        }
        // No yield to the refresh timer. A cached target or selection cannot
        // distinguish these changes before the next independent key press.
        for mode in ["other-selection", "blocked", "disabled", "expired", "other-space", "late"] {
            signal(mode)
            expect(!press())
        }
        signal("normal")
        expect(press() && board.changeCount == revision)
        signal("cancel")
        try? await Task.sleep(for: .milliseconds(550))
        signal("normal")
        expect(press())
        try? await Task.sleep(for: .milliseconds(260))
        expect((try? String(contentsOf: root.appendingPathComponent("pending"), encoding: .utf8)) == "2")
        expect(press())
        board.clearContents()
        expect(board.setString("new local copy", forType: .string) && !press())
        paste.setOnline(false)
        expect(!press())
    }

    static func expect(_ ok: Bool, line: UInt = #line) {
        guard ok else { report("Finder paste assertion failed at line \(line)"); exit(1) }
    }
}

private final class FrontProcess { var active = true }

private final class ChangeableLocation: @unchecked Sendable {
    private let directory: URL
    private let node = AXUIElementCreateSystemWide()
    private let lock = NSLock()
    enum Change { case folder, window, view, unavailable }
    private var next: Change?
    private let other = AXUIElementCreateApplication(getpid())

    init(_ directory: URL) { self.directory = directory }
    func cancelNextResolution(_ change: Change = .folder) { lock.withLock { next = change } }

    func resolve(_ process: pid_t) -> FinderPasteTarget? {
        let change = lock.withLock { defer { next = nil }; return next }
        guard change != .unavailable else { return nil }
        return FinderPasteTarget(process: process, window: change == .window ? other : node, view: change == .view ? other : node,
                                 directory: change == .folder ? directory.appendingPathComponent("different-folder") : directory)
    }
}
