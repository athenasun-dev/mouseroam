// SPDX-License-Identifier: MPL-2.0
import AppKit

final class PetPanel: NSPanel {}
func report(_ message: String) {}

@main
struct AttachmentFixture {
    static func wait(_ milliseconds: Int) async {
        try? await Task.sleep(for: .milliseconds(milliseconds))
    }

    @MainActor static func waitFor(_ reason: String, _ predicate: () -> Bool) async {
        let deadline = ProcessInfo.processInfo.systemUptime + 4
        while !predicate(), ProcessInfo.processInfo.systemUptime < deadline { await wait(10) }
        precondition(predicate(), reason)
    }

    @MainActor static func main() async throws {
        precondition(AttachmentNotice(rawValue: "clear") == nil)
        for (state, withPet, withoutPet) in [
            (AttachmentNotice.preparing, mrText("正在搬运…"), mrText("正在准备…")),
            (.ready, mrText("搬好啦，再按 {0}", "⌘V"), mrText("再按 {0}", "⌘V")),
            (.failed, mrText("没搬成功，再复制一次吧。"), mrText("请重新复制"))
        ] {
            precondition(state.text(besidePet: true) == withPet)
            precondition(state.text(besidePet: false) == withoutPet)
            precondition(withPet != withoutPet)
        }
        let disconnected = DesktopStatus(connection: .disconnected, focus: nil, switching: false, edge: nil, typing: false, transfer: nil)
        precondition(disconnected.title(besidePet: true) == mrText("暂时联系不上另一台电脑了。"))
        precondition(disconnected.title(besidePet: false) == mrText("设备连接已断开"))
        var paused = DesktopStatus(connection: .online, focus: .local, switching: false, edge: nil, typing: false, transfer: nil)
        paused.paused = true
        precondition(paused.title(besidePet: true) == mrText("我先歇会儿。"))
        precondition(paused.title(besidePet: false) == mrText("已暂停共享"))
        paused.paused = false
        paused.peerPaused = true
        for shown in [false, true] {
            precondition(paused.title(besidePet: shown) == mrText("对侧已暂停键鼠共享"))
        }
        print("PASS: Mac attachment and tray wording follows the visible pet and distinguishes a paused peer")
        let testRoot = URL(fileURLWithPath:ProcessInfo.processInfo.environment["TMPDIR"]!,isDirectory:true)
        let hold = testRoot.appendingPathComponent("hold-response")
        func requestCount() -> Int {
            Int((try? String(contentsOf:testRoot.appendingPathComponent("request-count"),encoding:.utf8)) ?? "") ?? -1
        }
        let port = UInt16(CommandLine.arguments[1])!
        let files = Array(CommandLine.arguments.dropFirst(2))
        let malformed = ["", "relative", files[0] + "\0", files[0] + "\0" + files[0],
                         (files[0] as NSString).deletingLastPathComponent,
                         Array(repeating: files[0], count: 17).joined(separator: "\0")]
        for text in malformed { precondition((try? AttachmentClient.paths(Data(text.utf8))) == nil) }
        precondition((try? AttachmentClient.paths(Data([0xff]))) == nil)
        precondition((try? AttachmentClient.paths(Data(repeating: 65, count: 128*1024 + 1))) == nil)
        let urls = try AttachmentClient.paths(Data(files.joined(separator:"\0").utf8))
        precondition(urls.map(\.path) == files)
        let board = NSPasteboard.withUniqueName()
        let client = AttachmentClient(port:port, session:UUID().uuidString)
        let id = String(repeating:"a",count:32)
        var notices: [String] = []
        var bundle = "com.openai.codex"
        var checks = 0
        func makeHandler() -> AttachmentPaste {
            AttachmentPaste(client:client,board:board,allowed:{
                checks += 1
                return AttachmentPaste.allowsPreparation(bundle)
            },notice:{notices.append($0)})
        }
        func assertReady(_ initial: Int) {
            precondition(board.changeCount != initial)
            precondition(notices == ["preparing \(initial)","ready \(board.changeCount)"])
            precondition(board.pasteboardItems?.compactMap { $0.string(forType:.fileURL) } == urls.map(\.absoluteString))
            for item in board.pasteboardItems! {
                precondition(item.types.contains(.init("org.nspasteboard.TransientType")))
            }
        }
        func block(_ held: Bool) throws {
            try (held ? "1" : "0").write(to:hold,atomically:true,encoding:.utf8)
        }
        precondition(!AttachmentPaste.allowsPreparation("com.apple.Finder"))
        precondition(!AttachmentPaste.allowsPreparation("local.mouseroam.desktop"))
        precondition(!AttachmentPaste.allowsPreparation("com.apple.Terminal"))
        precondition(!AttachmentPaste.allowsPreparation("org.example.Passwords"))
        precondition(!AttachmentPaste.allowsPreparation("org.example.RemoteDesktop"))
        precondition(AttachmentPaste.allowsPreparation(nil))
        precondition(AttachmentPaste.allowsPreparation(""))
        precondition(AttachmentPaste.allowsPreparation("org.example.Unknown"))
        print("PASS: attachment path, size and application exclusions")

        var inFinder = false
        let finder = FinderFilePaste(port:port,board:board,locate:{_ in nil},foreground:{inFinder ? 800001 : nil})
        for origin in [FinderFilePaste.KeyOrigin.local,.peer] {
            for app in ["com.openai.codex","com.alibaba.dingtalkmac","org.example.Editor"] {
                // Let the actual dispatcher consume one down/up pair. Physical
                // repeats are suppressed even if the file becomes ready mid-key.
                let held = app == "com.openai.codex"
                inFinder = false
                bundle = app
                notices = []
                checks = 0
                let handler = makeHandler()
                var armed = false
                finder.attachmentSelection = { handler.update($0); armed = $0 == id }
                finder.preparingAttachment = { handler.isPreparing }
                finder.beginAttachment = { handler.begin($0,clipboard:$1) }
                let start = board.changeCount
                let previous = requestCount()
                finder.setOnline(true)
                await waitFor("received synthetic selection") { armed }
                var keys = EditingKeys()
                let stroke = keys.stroke(25,down:true,flags:.maskControl,convert:true)!
                precondition(stroke.flags == .maskCommand)
                let flags: CGEventFlags = origin == .peer ? stroke.flags : .maskCommand
                let other: FinderFilePaste.KeyOrigin = origin == .peer ? .local : .peer
                func key(_ down: Bool) -> Bool {
                    let consumed = finder.handlesPasteKey(down:down,flags:down ? flags : [],origin:origin,allow:true)
                    if !consumed && down { handler.passedPaste() }
                    return consumed
                }
                precondition(!finder.handlesPasteKey(down:true,flags:.maskControl,origin:.local,allow:true))
                precondition(!finder.handlesPasteKey(down:true,flags:[.maskCommand,.maskShift],origin:origin,allow:true))
                precondition(!finder.handlesPasteKey(down:true,flags:flags,origin:origin,allow:false))
                precondition(board.changeCount == start && requestCount() == previous && notices.isEmpty && checks == 0)
                try block(true)
                precondition(key(true))
                for _ in 0..<5 { precondition(key(true)) }
                precondition(!finder.handlesPasteKey(down:false,flags:[],origin:other,allow:true))
                if !held {
                    precondition(key(false))
                    for _ in 0..<3 { precondition(key(true) && key(false)) }
                }
                await waitFor("preparing once") { requestCount() == previous + 1 }
                precondition(notices == ["preparing \(start)"] && board.changeCount == start)
                if app == "org.example.Editor" {
                    inFinder = true
                    precondition(key(true) && key(false))
                }
                bundle = "org.example.Other"
                try block(false)
                await waitFor("files ready") { notices.count == 2 }
                assertReady(start)
                let published = board.changeCount
                if held { precondition(key(true) && key(false)) }
                precondition(notices.count == 2)
                // The second press and subsequent presses go directly to
                // macOS, including before the Finder poll sees new ownership.
                precondition(!key(true) && !key(false))
                precondition(notices == ["preparing \(start)","ready \(published)","dismiss"])
                await waitFor("published offer disarmed") { !armed }
                precondition(!key(true) && !key(false))
                precondition(board.changeCount == published && requestCount() == previous + 1)
                precondition(notices.count == 3 && checks == 1)
                finder.setOnline(false)
            }
            print("PASS: \(origin) shortcut, held key, repeats, release, Finder switch, one preparation, native re-paste")
        }

        let blocked = makeHandler()
        notices = []
        let before = board.changeCount
        precondition(!blocked.begin(id,clipboard:before))
        blocked.update(id)
        bundle = "com.apple.Terminal"
        precondition(!blocked.begin(id,clipboard:before) && notices == ["excluded"])
        bundle = "com.openai.codex"
        board.clearContents()
        board.setString("a newer local selection",forType:.string)
        precondition(!blocked.begin(id,clipboard:before))
        precondition(board.string(forType:.string) == "a newer local selection" && notices.last == "changed")
        blocked.update(nil)
        print("PASS: excluded apps, no valid offer and newer local copy keep native paste")

        for test in ["replacement","new-copy","revocation","failure","wrong-id"] {
            notices = []
            let count = board.changeCount
            let key = test == "failure" ? String(repeating:"f",count:32)
                    : test == "wrong-id" ? String(repeating:"c",count:32) : id
            let job = makeHandler()
            job.update(key)
            try block(true)
            let previous = requestCount()
            precondition(job.begin(key,clipboard:count))
            await waitFor("request for " + test) { requestCount() == previous + 1 }
            if test == "replacement" { job.update(String(repeating:"b",count:32)); job.update(id) }
            if test == "revocation" { job.update(nil) }
            if test == "new-copy" { board.clearContents(); board.setString("local",forType:.string) }
            try block(false)
            await waitFor("terminal state " + test) { notices.count == 2 }
            if test == "replacement" || test == "revocation" { await wait(270) }
            let result = test == "failure" ? "failed \(count)" : "changed"
            precondition(notices == ["preparing \(count)",result],test)
            if test == "new-copy" {
                precondition(board.string(forType:.string) == "local")
            } else {
                precondition(board.changeCount == count)
            }
            job.passedPaste()
            precondition(notices.count == 2)
        }
        print("PASS: replacement, local overwrite, revocation, refused request and stale response")

        let online = DesktopStatus(connection:.online,focus:.local,switching:false,edge:"left",typing:false,transfer:nil)
        func menuClient() -> FileClipboard {
            let item = FileClipboard(port:port,board:board) { _,_,_,_ in }
            item.attachmentNotice = { notices.append($0) }
            item.update(online)
            return item
        }
        notices = []
        let monitor = menuClient()
        await waitFor("clipboard watcher armed") { monitor.canPrepare }
        let manual = makeHandler()
        manual.update(id)
        let current = board.changeCount
        precondition(manual.begin(id,clipboard:current))
        await waitFor("local files ready") { notices.count == 2 }
        assertReady(current)
        await waitFor("transient files suppressed") {
            FileManager.default.fileExists(atPath:testRoot.appendingPathComponent("remote-skipped").path)
        }
        precondition(!monitor.canPrepare)
        let original = testRoot.appendingPathComponent("original.txt")
        board.clearContents()
        precondition(board.writeObjects([original as NSURL]))
        manual.passedPaste()
        precondition(notices.count == 2)
        await waitFor("new local file shareable") {
            FileManager.default.fileExists(atPath:testRoot.appendingPathComponent("local-shared").path)
        }
        monitor.stop()
        print("PASS: no re-export of received attachments, genuine new file copy shared, no stale dismissal")

        for delayed in [false,true] {
            notices = []
            let menu = menuClient()
            await waitFor("menu can prepare") { menu.canPrepare }
            let previous = requestCount()
            if delayed { try block(true) }
            let start = ProcessInfo.processInfo.systemUptime
            menu.prepareAttachment()
            menu.prepareAttachment()
            if delayed {
                await waitFor("slow menu request progress") { notices == ["preparing"] }
                precondition(ProcessInfo.processInfo.systemUptime - start >= 0.99)
                try block(false)
            }
            await waitFor("menu ready") { notices.last == "ready" }
            precondition(notices == (delayed ? ["preparing","ready"] : ["ready"]))
            precondition(board.pasteboardItems?.count == 2 && !menu.canPrepare)
            menu.prepareAttachment()
            menu.stop()
            precondition(requestCount() == previous + 1)
        }
        print("PASS: manual menu, generation and request deduplication, progress only after one second")
        notices = []
        let cancelled = menuClient()
        await waitFor("menu cancellation ready") { cancelled.canPrepare }
        let beforeCancel = requestCount()
        try block(true)
        cancelled.prepareAttachment()
        await waitFor("menu in flight") { requestCount() == beforeCancel + 1 }
        cancelled.stop()
        try block(false)
        let final = board.changeCount
        await wait(320)
        precondition(board.changeCount == final && notices.last == "clear")
        print("PASS: cancelled menu preparation cannot publish a delayed response")

        let slowID = String(repeating:"d",count:32)
        notices = []
        checks = 0
        let slow = makeHandler()
        slow.update(slowID)
        let start = ProcessInfo.processInfo.systemUptime
        let initial = board.changeCount
        precondition(slow.begin(slowID,clipboard:initial))
        await wait(1350)
        bundle = "org.example.Other"
        precondition(slow.begin(slowID,clipboard:initial))
        precondition(board.changeCount == initial && notices == ["preparing \(initial)"])
        while notices.count == 1 && ProcessInfo.processInfo.systemUptime - start < 16 { await wait(50) }
        assertReady(initial)
        precondition(checks == 1 && ProcessInfo.processInfo.systemUptime - start >= 10)
        precondition(!slow.begin(slowID,clipboard:initial))
        slow.passedPaste()
        precondition(notices.last == "dismiss")
        print("PASS: transfer exceeding ten seconds survives app switch, waits for user's next press")
    }
}
