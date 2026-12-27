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

    static func expect(_ ok: Bool, line: UInt = #line) {
        guard ok else { report("Finder paste assertion failed at line \(line)"); exit(1) }
    }
}

private final class FrontProcess { var active = true }

private final class ChangeableLocation: @unchecked Sendable {
    private let directory: URL
    private let node = AXUIElementCreateSystemWide()
    private let lock = NSLock()
    private var cancelled = false

    init(_ directory: URL) { self.directory = directory }
    func cancelNextResolution() { lock.withLock { cancelled = true } }

    func resolve(_ process: pid_t) -> FinderPasteTarget {
        let moved = lock.withLock {
            let moved = cancelled
            cancelled = false
            return moved
        }
        return FinderPasteTarget(process: process, window: node, view: node,
                                 directory: moved ? directory.appendingPathComponent("different-folder") : directory)
    }
}
