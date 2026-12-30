// SPDX-License-Identifier: MPL-2.0
import AppKit

final class PetPanel: NSPanel {}
func report(_ text: String) {}

@main
@MainActor
struct RelayFixture {
    static let window = RelayTarget(pid: getpid()+1, window: 24, bounds: CGRect(x: -680, y: 100, width: 600, height: 485))

    static func drop(_ id: String, origin: DragOrigin = .remote, workspace: String? = "space-a") -> DropEvidence {
        DropEvidence(id: id, workspace: workspace, origin: origin, shown: window,
                     end: RelayTarget.quartz(CGPoint(x: -210, y: 578), primaryHeight: 800))
    }
    static func waitFor(_ reason: String, _ condition: () -> Bool) async {
        let end = ProcessInfo.processInfo.systemUptime + 5
        while !condition() && ProcessInfo.processInfo.systemUptime < end {
            try? await Task.sleep(for: .milliseconds(15))
        }
        precondition(condition(), reason)
    }

    static func main() async throws {
        let port = UInt16(CommandLine.arguments[1])!
        let root = URL(fileURLWithPath: ProcessInfo.processInfo.environment["TMPDIR"]!)
        precondition(root.lastPathComponent.hasPrefix("mouseroam-review-"))
        let board = NSPasteboard.withUniqueName()
        let relay = FileRelay(port: port, board: board)
        let bubble = FileRelayBubble(relay)
        func render(_ name: String, anchor: NSRect? = nil) throws {
            let area = NSRect(x: -1280, y: 0, width: 1280, height: 720)
            let frame = bubble.placement(in: area, anchor: anchor)
            precondition(area.contains(frame))
            if anchor == nil { precondition(frame.midX == area.midX && frame.maxY == area.maxY) }
            bubble.setFrameSize(frame.size)
            let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(frame.width * 2),
                pixelsHigh: Int(frame.height * 2), bitsPerSample: 8, samplesPerPixel: 4,
                hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
            let context = NSGraphicsContext(bitmapImageRep: bitmap)!.cgContext
            context.translateBy(x: 0, y: frame.height * 2)
            context.scaleBy(x: 2, y: -2)
            NSGraphicsContext.saveGraphicsState()
            NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: true)
            bubble.draw(bubble.bounds)
            NSGraphicsContext.restoreGraphicsState()
            let png = bitmap.representation(using: .png, properties: [:])!
            precondition(png.count > 1500)
            try png.write(to: root.appendingPathComponent(name + ".png"))
        }
        let a = String(repeating: "a", count: 32)
        let b = String(repeating: "b", count: 32)
        let c = String(repeating: "c", count: 32)
        let d = String(repeating: "d", count: 32)
        let e = String(repeating: "e", count: 32)
        let f = String(repeating: "f", count: 32)
        func signal(_ name: String, _ value: String = "1") throws {
            try value.write(to: root.appendingPathComponent(name), atomically: true, encoding: .utf8)
        }
        func text(_ name: String) -> String? {
            try? String(contentsOf: root.appendingPathComponent(name), encoding: .utf8)
        }
        let paste = PasteProgressBubble(commands: LocalFileCommands(port: port))
        let feed = StatusFeed(port: port)
        feed.start { status, generation in
            precondition(generation == "space-a")
            paste.receive(status.pasteTasks ?? [], generation: generation, stopped: false)
        }
        await waitFor("large SSE frame with generation") { paste.tasks.count == 8 }
        feed.stop()
        let tasks = paste.tasks
        precondition(tasks[0].progress == "60%" && tasks[0].details.contains(mrText("剩余 {0} 秒", 8)))
        let display = NSRect(x: -1280, y: 0, width: 1280, height: 720)
        let top = paste.placement(in: display, anchor: nil, avoiding: nil, expanded: false)
        let pet = NSRect(x: -150, y: 15, width: 130, height: 120)
        let list = paste.placement(in: display, anchor: pet, avoiding: nil, expanded: true)
        precondition(top.midX == display.midX && top.maxY == display.maxY)
        precondition(display.contains(list) && !list.intersects(pet))
        let displaced = paste.placement(in: display, anchor: pet, avoiding: list, expanded: true)
        precondition(display.contains(displaced) && !list.intersects(displaced))
        let unknownSize = PasteTask(id: a, bytes: 0, total: 0, bytesPerSecond: 0, fileCount: 0, name: "")
        precondition(unknownSize.details == mrText("正在粘贴…"))
        paste.cancel(id: a)
        await waitFor("204 on cancel is not a receipt") { paste.notice == mrText("未能取消，请重试。") }
        precondition(paste.tasks.count == 8)
        paste.cancel(id: b)
        await waitFor("reject stale task") { text("paste-cancel-" + b) == "1" }
        paste.cancel(id: d)
        paste.cancel(id: d)
        await waitFor("only accepted cancel removes its row") { paste.notice == mrText("已取消") && paste.tasks.count == 7 }
        paste.receive(tasks, generation: "space-a", stopped: false)
        paste.cancel(id: d)
        precondition(!paste.tasks.contains { $0.id == d } && text("paste-cancel-" + d) == "1")
        paste.cancel(id: c)
        await waitFor("in-flight cancellation") { text("paste-cancel-" + c) == "1" }
        paste.receive([tasks[0]], generation: "space-b", stopped: false)
        try await Task.sleep(for: .milliseconds(170))
        precondition(paste.notice == nil && paste.tasks == [tasks[0]])
        paste.receive(tasks, generation: "space-b", stopped: true)
        precondition(paste.tasks.isEmpty)
        _ = try await LocalFileCommands(port: port).run("paste-file-clipboard", body: ["id": a], generation: "space-a")
        do {
            _ = try await LocalFileCommands(port: port).run("paste-file-clipboard", body: ["id": b], generation: "space-a")
            preconditionFailure("507 must not succeed")
        } catch LocalFileCommands.FileFailure.space {}
        print("PASS: 8 synthetic 10 GB progress rows, 507, 204 original, strict 202 receipt, repeat/late cancel and workspace isolation")
        let isolated = NSPasteboard.withUniqueName()
        var active = false
        var warnings: [String] = []
        let copying = FileClipboard(port: port, board: isolated) { enabled, _, _, _ in active = enabled }
        copying.attachmentNotice = { warnings.append($0) }
        copying.update(DesktopStatus(connection: .online, focus: .local, switching: false, edge: nil, typing: false, transfer: nil))
        await waitFor("copy enabled") { active }
        func put(_ number: Int) {
            isolated.clearContents()
            precondition(isolated.writeObjects((0..<number).map { root.appendingPathComponent("item-\($0)") as NSURL }))
        }
        put(64)
        await waitFor("64 ordinary items accepted") { text("sent-64") == "1" }
        put(65)
        await waitFor("65 ordinary items rejected as one batch") { warnings == ["limit"] }
        put(1)
        await waitFor("422 source error") { warnings == ["limit", "source"] }
        isolated.clearContents()
        isolated.setString("synthetic", forType: .string)
        try await Task.sleep(for: .milliseconds(400))
        precondition(warnings.count == 2)
        copying.stop()

        try signal("failed-copy", "limit")
        try signal("current", f)
        var front: pid_t? = 123
        var chatAllowed = false
        let guardPaste = FinderFilePaste(port: port, board: isolated, locate: { process in
            let node = AXUIElementCreateSystemWide()
            return FinderPasteTarget(process: process, window: node, view: node, directory: root)
        }, foreground: { front })
        guardPaste.allowsFailedAttachment = { chatAllowed }
        guardPaste.setOnline(true)
        func press() -> Bool {
            guardPaste.handlesPasteKey(down: true, flags: .maskCommand, origin: .local, allow: true)
        }
        func release() -> Bool {
            guardPaste.handlesPasteKey(down: false, flags: [], origin: .local, allow: true)
        }
        try await Task.sleep(for: .milliseconds(380))
        precondition(press() && press() && release() && !press())
        await waitFor("failed Finder selection consumed once") { text("notice-limit") == "1" }
        try await Task.sleep(for: .milliseconds(300))
        precondition(!press())
        front = nil
        try signal("failed-copy", "source")
        try signal("current", e)
        try await Task.sleep(for: .milliseconds(350))
        precondition(!press())
        chatAllowed = true
        precondition(press() && release() && !press())
        await waitFor("failed chat offer") { text("notice-source") == "1" }
        try signal("current", d)
        try await Task.sleep(for: .milliseconds(350))
        isolated.clearContents()
        isolated.setString("new local", forType: .string)
        precondition(!press() && isolated.string(forType: .string) == "new local")
        guardPaste.setOnline(false)
        try signal("failed-copy", "")
        try signal("current", a)
        print("PASS: ordinary 64/65, source/limit hints, one-shot Finder and chat guard, excluded apps and new local copy")
        func begin(_ id: String, count: Int = 1, folder: Bool = false) {
            let press = FileRelay.Press(id: id, sequence: board.changeCount, name: "test", count: count, folder: folder, size: nil)
            precondition(relay.begin(press, at: .zero, generation: "space-a"))
        }
        func drag(_ id: String, _ release: String? = "remote", x: Int = -210) -> DragDescriptor {
            DragDescriptor(id: id, name: "untitled", size: 2, handoff: true, folder: nil, files: nil,
                           release: release, releaseX: x, releaseY: 222)
        }
        let receipt = drop(d)
        precondition(DragOrigin.remote.downTag(d) != DragOrigin.physical.downTag(d))
        precondition(DragOrigin.remote.downTag(d) != DragOrigin.remote.downTag(e))
        for origin in DragOrigin.allCases {
            let tag = origin.downTag(d)!
            let event = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown,
                                mouseCursorPosition: .zero, mouseButton: .left)!
            event.setIntegerValueField(.eventSourceUserData, value: tag)
            let native = NSEvent(cgEvent: event)?.cgEvent
            precondition(native?.getIntegerValueField(.eventSourceUserData) == tag)
        }
        precondition(!window.contains(CGPoint(x: -210, y: 114)))
        precondition(!window.contains(CGPoint(x: -82, y: 222)))
        precondition(RelayTarget.ordinary("org.example.Chat", secure: false))
        precondition(!RelayTarget.ordinary("org.example.Chat", secure: true))
        for app in [nil, "", "com.apple.finder", "com.apple.loginwindow", "com.apple.Terminal", "com.apple.Passwords",
                    "com.apple.systempreferences", "org.example.RemoteDesktop", "local.mouseroam.desktop"] {
            precondition(!RelayTarget.ordinary(app, secure: false))
        }
        func layer(_ z: Int, _ number: Int, _ pid: pid_t) -> [String: Any] {
            [kCGWindowBounds as String: window.bounds.dictionaryRepresentation,
             kCGWindowNumber as String: number, kCGWindowOwnerPID as String: pid,
             kCGWindowAlpha as String: 1.0, kCGWindowLayer as String: z]
        }
        func first(_ above: [String: Any]) -> RelayTarget? {
            RelayTarget.first(at: receipt.end, windows: [above, layer(0, window.window, window.pid)],
                              ignoring: 82, eligible: { $0 == window.pid })
        }
        precondition(first(layer(3, 82, getpid())) == window)
        precondition(first(layer(3, 81, getpid())) == nil)
        precondition(first(layer(3, 82, window.pid)) == nil)
        func overlay(_ above: [[String:Any]], confirmed: Bool = true, safe: Bool = true) -> RelayTarget? {
            RelayTarget.first(at: receipt.end, windows: above + [layer(0, window.window, window.pid)],
                              ignoring: 82, confirmOverlay: { confirmed && $0 == window },
                              eligible: { safe && $0 == window.pid })
        }
        let chatOverlay = layer(Int(CGWindowLevelForKey(.floatingWindow)), 83, window.pid)
        precondition(overlay([chatOverlay]) == window)
        precondition(overlay([chatOverlay], confirmed: false) == nil)
        precondition(overlay([chatOverlay], safe: false) == nil)
        precondition(overlay([layer(3, 84, window.pid + 1)]) == nil)
        precondition(overlay([chatOverlay, layer(3, 84, window.pid)]) == nil)
        precondition(overlay([chatOverlay, layer(0, 84, window.pid)]) == nil)
        precondition(overlay([layer(3, 82, getpid()), chatOverlay]) == window)
        precondition(overlay([layer(3, 81, getpid()), chatOverlay]) == nil)
        print("PASS: only an independently confirmed same-app overlay can resolve to its standard window")
        precondition(first(layer(0, 22, window.pid+1)) == nil)
        precondition(first(layer(Int(CGWindowLevelForKey(.draggingWindow)), 55, getpid())) == window)
        precondition(first([:]) == nil)
        let covered = RelayTarget(pid: window.pid, window: 25, bounds: window.bounds)
        precondition(receipt.check(drag(d), generation: "space-a", target: window) == .preparing)
        precondition(receipt.check(drag(d), generation: "space-a", target: covered) == .unknownTarget)
        precondition(receipt.check(drag(d), generation: "space-a", target: nil) == .unknownTarget)
        precondition(receipt.check(drag(d, x: -219), generation: "space-a", target: window) == .unknownTarget)
        precondition(receipt.check(drag(d), generation: "space-b", target: window) == .unavailable)
        precondition(receipt.check(drag(e), generation: "space-a", target: window) == .unavailable)
        precondition(receipt.check(nil, generation: "space-a", target: window) == .unavailable)
        precondition(receipt.check(drag(d, "cancelled"), generation: "space-a", target: window) == .cancelled)
        precondition(receipt.check(drag(d, "physical"), generation: "space-a", target: window) == .noRelease)
        precondition(receipt.check(drag(d, nil), generation: "space-a", target: window) == .noRelease)
        print("PASS: same window, batch, origin, coordinates, secure/system and unknown destinations")
        let claim = DragClaim()
        precondition(claim.write() && claim.write() && !claim.closeIfUnclaimed())
        let exclusive = DragClaim()
        precondition(exclusive.closeIfUnclaimed() && !exclusive.write() && !exclusive.closeIfUnclaimed())
        print("PASS: a requested file promise, even for part of a selection, excludes a second delivery")
        relay.setOnline(true)
        defer { relay.setOnline(false) }
        var overLimit = 0
        relay.overLimit = { overLimit += 1 }
        for (count, size) in [(17, Int64(0)), (1, Int64(1_073_741_825))] {
            let extra = FileRelay.Press(id: d, sequence: 0, name: "extra", count: count, folder: false, size: size)
            precondition(!relay.begin(extra, at: .zero, generation: "space-a"))
        }
        precondition(overLimit == 2 && relay.batches.isEmpty)
        let finder = FinderFilePaste(port: port, board: board, locate: { _ in nil }, foreground: { nil })
        let client = AttachmentClient(port: port, session: UUID().uuidString)
        let handler = AttachmentPaste(client: client, board: board, allowed: { true }, notice: { _ in })
        var eligible: String?
        finder.supportsRelayFolders = true
        finder.attachmentSelection = { handler.update($0); eligible = $0 }
        finder.beginAttachment = { handler.begin($0, clipboard: $1) }
        handler.relayPress = { [weak finder] in finder?.relayPress(id: $0, sequence: $1) }
        finder.setOnline(true)
        await waitFor("folder offer armed") { eligible == a }
        precondition(relay.batches.isEmpty)
        for _ in 0..<2 {
            precondition(finder.handlesPasteKey(down: true, flags: .maskCommand, origin: .local, allow: true))
            precondition(finder.handlesPasteKey(down: false, flags: [], origin: .local, allow: true))
        }
        await waitFor("one request for a repeated press") { text("requests-" + a) == "1" }
        await waitFor("real progress") { relay.batches.first?.progress == 42 }
        precondition(relay.batches.count == 1 && relay.batches.first?.folder == true)
        try render("folder", anchor: NSRect(x: -126, y: 15, width: 116, height: 110))
        try signal("current", b)
        await waitFor("next offer armed") { eligible == b }
        precondition(finder.handlesPasteKey(down: true, flags: .maskCommand, origin: .peer, allow: true))
        precondition(finder.handlesPasteKey(down: false, flags: [], origin: .peer, allow: true))
        await waitFor("small transfer publishes first") { relay.ready.first.map { relay.pasteAvailable($0) } == true }
        precondition(relay.ready.map(\.id) == [b])
        precondition(board.pasteboardItems?.count == 1)
        let snapshot = relay.ready
        let revision = board.changeCount
        try signal("finish")
        await waitFor("both ready") { relay.ready.count == 2 }
        precondition(relay.ready.map(\.id) == [a, b])
        try render("summary")
        precondition(relay.files(for: snapshot)?.count == 1)
        precondition(relay.files(for: relay.ready)?.count == 3)
        precondition(relay.ready[0].files.first?.hasDirectoryPath == true)
        precondition(board.changeCount == revision && relay.pasteAvailable(snapshot[0]))
        precondition(!finder.handlesPasteKey(down: true, flags: .maskCommand, origin: .peer, allow: true))
        finder.setOnline(false)
        print("PASS: local and peer paste, complete folder selection, progress, independent batches and press-time drag snapshot")

        let now = ProcessInfo.processInfo.systemUptime
        relay.tick(now: now, held: false)
        relay.tick(now: now + 32, held: true)
        precondition(!relay.hidden)
        relay.tick(now: now + 63, held: false)
        precondition(relay.hidden && board.changeCount == revision)
        relay.reopen()
        relay.remove(snapshot[0])
        precondition(relay.files(for: snapshot) == nil && board.changeCount == revision)
        try signal("current", c)
        begin(c)
        await waitFor("in flight") { text("requests-" + c) == "1" }
        board.clearContents()
        board.setString("new text", forType: .string)
        try signal("finish-c")
        await waitFor("ready, no overwrite") { relay.ready.contains { $0.id == c } }
        precondition(board.string(forType: .string) == "new text")
        print("PASS: hovering pauses 30-second expiry, hiding leaves clipboard intact, replacement text wins")

        let commands = LocalFileCommands(port: port)
        func resolve(_ claim: DragClaim, known: Bool = true) async -> DragOutcome {
            await receipt.resolve(commands: commands, claim: claim, currentTarget: { point in
                precondition(point == receipt.end)
                return known ? window : nil
            }) {
                relay.offer($0, at: .zero)
            }
        }
        for (state, expected) in [("absent", DragOutcome.noRelease), ("physical", .noRelease), ("cancelled", .cancelled)] {
            try signal("release", state)
            let outcome = await resolve(DragClaim())
            precondition(outcome == expected)
        }
        try signal("release", "remote")
        let unknown = await resolve(DragClaim(), known: false)
        precondition(unknown == .unknownTarget)
        let late = DragClaim()
        let callback = Task { try await Task.sleep(for: .milliseconds(30)); precondition(late.write()) }
        let partial = await resolve(late)
        try await callback.value
        precondition(partial == .partial && text("requests-" + d) == nil && !relay.batches.contains { $0.id == d })
        let accepted = DragClaim()
        let automatic = await resolve(accepted)
        precondition(automatic == .preparing)
        await waitFor("automatic drag preparation") { relay.ready.contains { $0.id == d } }
        precondition(!accepted.write() && board.string(forType: .string) == "new text")
        let prepared = relay.ready.first { $0.id == d }!
        relay.finishDrag([prepared], copied: false)
        await waitFor("private rejection diagnostic") { text("event-rejected") == "1" }
        precondition(prepared.rejectedUntil > ProcessInfo.processInfo.systemUptime && relay.files(for: [prepared])?.count == 1)
        print("PASS: missing, cancelled, wrong origin, unknown and late promise never fetch; release prepares once and rejection permits retry")
        begin(e)
        await waitFor("failed") { relay.batches.first?.phase == .failed }
        relay.activate(relay.batches[0])
        await waitFor("retry") { relay.batches.first?.phase == .ready }
        precondition(text("requests-" + e) == "2")
        begin(f, count: 2)
        await waitFor("partial result blocked") { relay.batches.first?.phase == .failed }
        for number in 1...5 { begin(String(repeating: String(number), count: 32)) }
        await waitFor("five queued") { relay.batches.filter { $0.phase == .queued }.count == 5 }
        let extra = FileRelay.Press(id: String(repeating: "6", count: 32), sequence: 0, name: "extra", count: 1, folder: false, size: 0)
        precondition(!relay.begin(extra, at: .zero, generation: "space-a"))
        precondition(relay.batches.count == 10 && relay.capacityWarning)
        try render("capacity")
        let cancel = relay.batches[0]
        relay.remove(cancel)
        await waitFor("cancelled") { text("cancel-" + cancel.id) == "1" }
        precondition(text("requests-" + extra.id) == nil)
        relay.finishDrag([prepared], copied: true)
        await waitFor("second drag accepted") { text("event-accepted") == "1" && text("cancel-" + d) == "1" }
        precondition(!relay.batches.contains { $0.id == d })
        try signal("expire", e)
        await waitFor("expired") { !relay.batches.contains { $0.id == e } }
        let moved = relay.ready.first { $0.id == c }!
        let original = moved.files[0]
        try FileManager.default.moveItem(at: original, to: original.appendingPathExtension("preserved"))
        try "synthetic".write(to: original, atomically: false, encoding: .utf8)
        precondition(relay.files(for: [moved]) == nil && !relay.batches.contains { $0 === moved })
        print("PASS: same-name same-size replacement rejected, three bubble states drawn offscreen")
        try signal("generation", "space-b")
        await waitFor("workspace changed") { relay.batches.isEmpty }
        precondition(relay.hidden && board.string(forType: .string) == "new text")
        precondition(!relay.begin(extra, at: .zero, generation: "space-a"))
        print("PASS: retry, incomplete result rejected, capacity includes queued jobs, explicit cancel, expiration and space isolation")
        relay.setOnline(false)
        try await integration()
    }

    // The desktop supplies its in-memory credential to the child in production.
    // Exercise the same native HTTP boundary with synthetic loopback peers.
    private static func integration() async throws {
        let child = Process()
        let out = Pipe(), input = Pipe()
        child.executableURL = URL(fileURLWithPath: CommandLine.arguments[2])
        child.arguments = [CommandLine.arguments[3], "--integration"]
        child.environment = ProcessInfo.processInfo.environment.merging(["CROSSSCREEN_APP_SESSION": LocalAccess.session]) { _, new in new }
        child.standardOutput = out
        child.standardInput = input
        try child.run()
        defer { input.fileHandleForWriting.closeFile(); child.waitUntilExit() }
        let message = String(decoding: out.fileHandleForReading.availableData, as: UTF8.self)
        guard let port = UInt16(message.trimmingCharacters(in: .whitespacesAndNewlines)) else { throw URLError(.cannotConnectToHost) }
        let board = NSPasteboard.withUniqueName()
        let live = FileRelay(port: port, board: board)
        live.setOnline(true)
        defer { live.setOnline(false) }
        let commands = LocalFileCommands(port: port)
        struct Source: Decodable { let id: String }
        struct Press: Encodable { let id: String; let sequence: Int }
        let source = try JSONDecoder().decode(Source.self, from: await commands.run("native-finder-paste"))
        let press = Press(id: source.id, sequence: board.changeCount)
        _ = try await commands.run("relay-press", json: JSONEncoder().encode(press))
        await waitFor("native POST delivery") { live.ready.first.map { live.pasteAvailable($0) } == true }
        let items = live.files(for: live.ready)!
        precondition(items.count == 2 && items[0].hasDirectoryPath && board.pasteboardItems?.count == 2)
        let nested = try String(contentsOf: items[0].appendingPathComponent("inside.txt"), encoding: .utf8)
        let plain = try String(contentsOf: items[1], encoding: .utf8)
        precondition(nested == "synthetic-folder" && plain == "synthetic-file")
        let drag = try JSONDecoder().decode(DragDescriptor.self, from: await commands.run("native-drag"))
        let evidence = drop(drag.id, origin: .physical, workspace: nil)
        let result = await evidence.resolve(commands: commands, claim: DragClaim(), currentTarget: { _ in window }) {
            live.offer($0, at: .zero)
        }
        precondition(result == .preparing)
        await waitFor("automatic drag delivery") { live.ready.count == 2 }
        precondition(live.files(for: live.ready)?.count == 3)
        live.setOnline(false)
        precondition(live.batches.isEmpty && board.pasteboardItems?.isEmpty != false)
        print("PASS: native authenticated POSTs through status server, real TLS loopback, folder and drag delivery, offline revocation")
    }
}
