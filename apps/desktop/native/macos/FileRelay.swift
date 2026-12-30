// SPDX-License-Identifier: MPL-2.0
import AppKit
import UniformTypeIdentifiers

/// The input adapter forwards only an explicit paste press. The menu, keyboard
/// and drag fallback all rendezvous here, in the nonactivating desktop UI.
@MainActor
final class FileRelay {
    struct Press: Decodable {
        let id: String
        let sequence: Int
        let name: String
        let count: Int?
        let folder: Bool?
        let size: Int64?
        var full: Bool? = nil
    }

    enum Phase { case queued, preparing, ready, failed }

    // Pin the committed top-level entries. No directory walk or file-content
    // reads are allowed on the drag loop.
    struct Stamp: Equatable {
        private let device: dev_t
        private let inode: ino_t
        private let size: off_t
        private let modified: [Int]
        private let changed: [Int]

        init(_ url: URL) throws {
            var info = stat()
            let valid = url.withUnsafeFileSystemRepresentation { path -> Bool in
                guard let path else { return false }
                return lstat(path, &info) == 0
            }
            let type = info.st_mode & S_IFMT
            guard valid, url.hasDirectoryPath ? type == S_IFDIR : (type == S_IFREG && info.st_nlink == 1)
                else { throw URLError(.fileDoesNotExist) }
            device = info.st_dev
            inode = info.st_ino
            size = info.st_size
            modified = [info.st_mtimespec.tv_sec, info.st_mtimespec.tv_nsec]
            changed = [info.st_ctimespec.tv_sec, info.st_ctimespec.tv_nsec]
        }
    }

    @MainActor
    final class Batch {
        let offer: Press
        let source: AttachmentClient.Source
        let generation: String?
        var phase: Phase = .preparing
        var rejectedUntil: TimeInterval = 0
        var progress = -1
        var files: [URL] = []
        var stamps: [Stamp] = []
        var request: Task<Void, Never>?
        var observed = false
        var missed = 0
        var id: String { offer.id }
        var count: Int { offer.count ?? 1 }
        var folder: Bool { offer.folder == true || files.contains(where: \.hasDirectoryPath) }
        var busy: Bool { phase == .preparing || phase == .queued }

        init(_ offer: Press, generation: String?, source: AttachmentClient.Source) {
            self.offer = offer
            self.generation = generation
            self.source = source
        }
    }

    private struct Selection: Decodable {
        let id: String?
        let enabled: Bool
        let blocked: Bool
    }

    private let client: AttachmentClient
    private let commands: LocalFileCommands
    private let board: NSPasteboard
    private var poll: Task<Void, Never>?
    private var online = false
    private var initialized = false
    private var generation: String?
    private var candidate: String?
    private var owner: (id: String, revision: Int)?
    private var lastTick: TimeInterval?
    private var remaining: TimeInterval = 30
    private var warningUntil: TimeInterval = 0
    private(set) var batches: [Batch] = []
    private(set) var hidden = true
    private(set) var expanded = false
    private(set) var anchor = NSPoint.zero
    var published: ((Int, String?) -> Void)?
    var overLimit: (() -> Void)?
    var capacityWarning: Bool { ProcessInfo.processInfo.systemUptime < warningUntil }
    var ready: [Batch] { batches.reversed().filter { $0.phase == .ready } }
    var summary: String {
        let groups: [(Phase, (Int) -> String)] = [
            (.ready, { mrText("{0} 批已就绪", $0) }),
            (.preparing, { mrText("{0} 批准备中", $0) }),
            (.queued, { mrText("{0} 批排队中", $0) }),
            (.failed, { mrText("{0} 批失败", $0) })
        ]
        return groups.compactMap { phase, text in
            let count = batches.filter { $0.phase == phase }.count
            return count == 0 ? nil : text(count)
        }.joined(separator: " · ")
    }

    init(port: UInt16, board: NSPasteboard = .general) {
        self.board = board
        commands = LocalFileCommands(port: port)
        client = AttachmentClient(port: port, session: LocalAccess.session)
    }

    func setOnline(_ connected: Bool) {
        guard online != connected else { return }
        online = connected
        poll?.cancel()
        poll = nil
        reset()
        initialized = false
        guard connected else { return }
        poll = Task { [weak self] in
            while !Task.isCancelled {
                await self?.refresh()
                try? await Task.sleep(for: .milliseconds(100))
            }
        }
    }

    private func reset() {
        for batch in batches { batch.request?.cancel() }
        batches.removeAll()
        candidate = nil
        clearOwnership()
        warningUntil = 0
        dismiss()
    }

    // Only revoke a file pasteboard revision we still own. A newer local
    // copy, including text, must survive cancellation, reconnect and logout.
    private func clearOwnership() {
        if let owner, board.changeCount == owner.revision,
           board.types?.contains(.init("org.nspasteboard.TransientType")) == true,
           board.changeCount == owner.revision { _ = board.clearContents() }
        owner = nil
    }

    private func refresh() async {
        guard let incoming = try? await commands.readClipboard("native-relay-press"), online, !Task.isCancelled else { return }
        if initialized && generation != incoming.generation { reset() }
        initialized = true
        generation = incoming.generation
        if let presses = try? JSONDecoder().decode([Press].self, from: incoming.data) {
            for press in presses { begin(press, at: NSEvent.mouseLocation, generation: generation) }
        }
        guard !batches.isEmpty || owner != nil else { return }
        guard let state = try? await commands.readClipboard("native-relay-state"), online, !Task.isCancelled else { return }
        guard generation == state.generation else { reset(); initialized = false; return }
        var states = [String: (String, Int)]()
        for line in String(decoding: state.data, as: UTF8.self).split(separator: "\n") {
            let parts = line.split(separator: " ")
            guard parts.count == 3, let progress = Int(parts[2]), (-1...100).contains(progress) else { continue }
            states[String(parts[0])] = (String(parts[1]), progress)
        }
        for batch in batches {
            guard let (phase, progress) = states[batch.id] else {
                if batch.observed {
                    batch.missed += 1
                    if batch.missed >= 2 { expire(batch) }
                }
                continue
            }
            batch.observed = true
            batch.missed = 0
            if phase == "expired" { expire(batch); continue }
            guard batch.busy else { continue }
            if phase == "queued" || phase == "preparing" {
                batch.phase = phase == "queued" ? .queued : .preparing
                batch.progress = progress
            }
            // Even a 100% snapshot is not a receipt. Only the POST can supply
            // verified URLs, in the original order and with the full count.
        }
        if let owner, states[owner.id]?.0 == "expired" { clearOwnership() }
    }

    private func expire(_ batch: Batch) {
        if owner?.id == batch.id { clearOwnership() }
        remove(batch, notify: false)
    }

    @discardableResult
    func begin(_ offer: Press, at point: NSPoint, generation: String?) -> Bool {
        enqueue(offer, at: point, generation: generation, claim: nil) == .preparing
    }

    private func enqueue(_ offer: Press, at point: NSPoint, generation: String?, claim: DragClaim?) -> DragOutcome {
        guard online, !initialized || self.generation == generation,
              offer.id.utf8.count == 32, offer.id.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }),
              (offer.count ?? 1) > 0 else { return .unavailable }
        if claim?.available == false { return .partial }
        guard (offer.count ?? 1) <= 16, (offer.size ?? 0) <= 1_073_741_824 else {
            overLimit?()
            return .unavailable
        }
        self.generation = generation
        initialized = true
        anchor = point
        reopen()
        if batches.contains(where: { $0.id == offer.id }) { return claim == nil ? .preparing : .unavailable }
        guard offer.full != true, batches.count < 10 else {
            warningUntil = ProcessInfo.processInfo.systemUptime + 5
            expanded = true
            return .full
        }
        // Atomic against a late file-promise callback for any item. No
        // unverified drop is added to the bubble, even temporarily.
        if let claim, !claim.closeIfUnclaimed() { return .partial }
        let batch = Batch(offer, generation: generation, source: claim == nil ? .clipboard : .drag)
        batches.insert(batch, at: 0)
        if claim == nil || board.types?.isEmpty != false || owner?.revision == board.changeCount {
            candidate = batch.id
        }
        prepare(batch)
        return .preparing
    }

    func offer(_ drop: ReleasedDrop, at point: NSPoint) -> DragOutcome {
        let drag = drop.descriptor
        let folder = drag.folder == true || drag.files?.contains(where: { $0.folder == true }) == true
        let press = Press(id: drag.id, sequence: board.changeCount, name: drag.name,
                          count: drag.files?.count, folder: folder, size: Int64(drag.size))
        return enqueue(press, at: point, generation: drop.workspace, claim: drop.claim)
    }

    func activate(_ batch: Batch) {
        guard batch.phase == .failed, batches.contains(where: { $0 === batch }) else { return }
        prepare(batch)
        reopen()
    }

    private func prepare(_ batch: Batch) {
        batch.phase = .preparing
        batch.progress = -1
        batch.missed = 0
        batch.observed = false
        batch.request = Task { [weak self, client, commands] in
            defer { batch.request = nil }
            do {
                try Task.checkCancellation()
                let files = try await client.prepare(id: batch.id, generation: batch.generation, source: batch.source)
                let stamps = try files.map(Stamp.init)
                guard files.count == batch.count, !batch.folder || files.contains(where: \.hasDirectoryPath),
                      await commands.stillCurrent(batch.generation) else { throw URLError(.badServerResponse) }
                guard let self, self.active(batch) else { return }
                batch.files = files
                batch.stamps = stamps
                batch.phase = .ready
                self.remaining = 30
                await self.publishIfCurrent(batch)
            } catch AttachmentClient.Failure.limit {
                guard let self, self.active(batch) else { return }
                self.remove(batch)
                self.overLimit?()
            } catch {
                guard let self, self.active(batch) else { return }
                batch.phase = .failed
            }
        }
    }

    private func active(_ batch: Batch) -> Bool {
        !Task.isCancelled && online && generation == batch.generation && batches.contains { $0 === batch }
    }

    private func publishIfCurrent(_ batch: Batch) async {
        guard candidate == batch.id, batch.offer.sequence == board.changeCount,
              let result = try? await commands.readClipboard("native-finder-paste"),
              let selection = try? JSONDecoder().decode(Selection.self, from: result.data),
              result.generation == batch.generation, !selection.blocked, active(batch), candidate == batch.id,
              batch.source == .drag ? selection.id == nil : (selection.enabled && selection.id == batch.id),
              let files = files(for: [batch]),
              let revision = AttachmentClient.publish(files, on: board, expecting: batch.offer.sequence) else { return }
        owner = (batch.id, revision)
        published?(revision, batch.generation)
    }

    func pasteAvailable(_ batch: Batch) -> Bool {
        owner?.id == batch.id && owner?.revision == board.changeCount
    }

    func remove(_ batch: Batch, notify: Bool = true) {
        guard let index = batches.firstIndex(where: { $0 === batch }) else { return }
        batches.remove(at: index)
        if candidate == batch.id { candidate = nil }
        batch.request?.cancel()
        if batches.count <= 1 { expanded = false }
        if batches.isEmpty { dismiss() }
        remaining = 30
        warningUntil = 0
        guard notify else { return }
        Task { [commands] in
            _ = try? await commands.run("cancel-relay", body: ["id": batch.id], generation: batch.generation)
        }
    }

    func finishDrag(_ selection: [Batch], copied: Bool) {
        guard let first = selection.first, selection.allSatisfy({ active($0) }) else { return }
        commands.reportDrop(copied ? .accepted : .rejected, generation: first.generation)
        if copied {
            for batch in selection { remove(batch) }
        } else {
            let until = ProcessInfo.processInfo.systemUptime + 6
            for batch in selection { batch.rejectedUntil = until }
            reopen()
        }
    }

    // Recheck each entire batch after mouse-down. Never hand out the subset
    // that happens still to exist if a task expired or a path was replaced.
    func files(for selection: [Batch]) -> [URL]? {
        guard !selection.isEmpty, Set(selection.map(\.id)).count == selection.count else { return nil }
        var result: [URL] = []
        for batch in selection {
            guard active(batch), batch.phase == .ready, batch.count == batch.files.count else { return nil }
            let raw = Data(batch.files.map(\.path).joined(separator: "\0").utf8)
            guard let paths = try? AttachmentClient.paths(raw, allowingFolders: true), paths == batch.files,
                  (try? paths.map(Stamp.init)) == batch.stamps else {
                Task { [commands] in
                    _ = try? await commands.run("cancel-relay", body: ["id": batch.id], generation: batch.generation)
                }
                expire(batch)
                return nil
            }
            result += paths
        }
        return result
    }

    func toggleList() { expanded.toggle() }
    func dismiss() { hidden = true; expanded = false }
    func reopen() { hidden = false; remaining = 30; lastTick = nil }

    func tick(now: TimeInterval, held: Bool) {
        defer { lastTick = now }
        if let owner, board.changeCount != owner.revision { self.owner = nil }
        guard !hidden, !held, !batches.isEmpty, batches.allSatisfy({ $0.phase == .ready }), let lastTick else { return }
        remaining -= max(0, now - lastTick)
        if remaining <= 0 { dismiss() }
    }
}

/// A single nonactivating surface keeps the receiving app focused while
/// the user browses, retries or starts an ordinary copy-only file drag.
@MainActor
final class FileRelayBubble: NSView, NSDraggingSource {
    private typealias Batch = FileRelay.Batch
    private enum Action {
        case dismiss, toggle, remove(Batch), activate(Batch), take([Batch]), all
    }
    private struct Hit {
        let rect: NSRect
        let action: Action
        let label: String
    }
    private let relay: FileRelay
    private var panel: PetPanel?
    private var targets: [Hit] = []
    private var pressed: (Hit, NSEvent)?
    private var dragging: [Batch]?
    private var scroll = 0
    private var rows = 0
    private var petTip: CGFloat?
    private var startY: CGFloat = 0
    private var hover = NSPoint(x: -1, y: -1)
    private var refreshAt: TimeInterval = 0
    private var iconCache: [UTType: NSImage] = [:]
    private let ink = NSColor(srgbRed: 0.14, green: 0.15, blue: 0.27, alpha: 1)
    private let muted = NSColor(srgbRed: 0.36, green: 0.39, blue: 0.51, alpha: 1)
    private let accent = NSColor(srgbRed: 0.29, green: 0.30, blue: 0.79, alpha: 1)
    private let tint = NSColor(srgbRed: 0.92, green: 0.93, blue: 1.00, alpha: 1)
    private let success = NSColor(srgbRed: 0.04, green: 0.46, blue: 0.35, alpha: 1)
    private let failure = NSColor(srgbRed: 0.65, green: 0.21, blue: 0.19, alpha: 1)

    init(_ relay: FileRelay) {
        self.relay = relay
        super.init(frame: .zero)
        setAccessibilityLabel(mrText("文件接力"))
    }
    required init?(coder: NSCoder) { nil }
    override var isFlipped: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override var mouseDownCanMoveWindow: Bool { false }

    func update(pet: (NSScreen) -> NSRect?) {
        let now = ProcessInfo.processInfo.systemUptime
        let mouse = NSEvent.mouseLocation
        let hovered = panel?.isVisible == true && panel?.frame.contains(mouse) == true
        relay.tick(now: now, held: hovered || pressed != nil || dragging != nil)
        guard !relay.hidden, !relay.batches.isEmpty,
              let screen = NSScreen.screens.first(where: { $0.frame.contains(relay.anchor) }) ?? NSScreen.screens.first else {
            panel?.orderOut(nil)
            pressed = nil
            return
        }
        if pressed != nil || dragging != nil { return }
        let rect = placement(in: screen.visibleFrame.insetBy(dx: 8, dy: 8), anchor: pet(screen))
        place(rect, mouse: mouse, hovered: hovered, now: now)
    }

    func placement(in area: NSRect, anchor: NSRect?) -> NSRect {
        let expanded = relay.expanded && relay.batches.count > 1
        let width = min(area.width, expanded ? 420 : relay.batches.count > 1 ? 380 : 318)
        rows = min(relay.batches.count, max(1, min(7, Int((area.height - 110) / 54))))
        scroll = min(scroll, relay.batches.count - rows)
        if !expanded { scroll = 0 }
        let height: CGFloat = expanded ? 92 + CGFloat(rows) * 54 : 62
        let x = min(area.maxX - width, max(area.minX, (anchor?.midX ?? area.midX) - width / 2)).rounded()
        var y = area.maxY - height
        var tail: CGFloat = 0
        petTip = nil
        startY = 0
        if let anchor {
            let above = anchor.maxY - floor(anchor.height * 0.16)
            let below = anchor.minY + floor(anchor.height * 0.08) - height - 9
            if above + height + 9 <= area.maxY || below >= area.minY {
                tail = 9
                petTip = min(width - 24, max(24, anchor.midX - x))
                if above + height + 9 <= area.maxY { y = above } else { y = below; startY = tail }
            }
        }
        return NSRect(x: x, y: y.rounded(), width: width, height: height + tail)
    }

    private func place(_ rect: NSRect, mouse: NSPoint, hovered: Bool, now: TimeInterval) {
        if panel == nil {
            let bubble = PetPanel(contentRect: rect, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
            bubble.isOpaque = false
            bubble.backgroundColor = .clear
            bubble.hasShadow = true
            bubble.hidesOnDeactivate = false
            bubble.level = .floating
            bubble.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
            bubble.contentView = self
            panel = bubble
        }
        guard let panel else { return }
        if panel.frame != rect { panel.setFrame(rect, display: false); refreshAt = 0 }
        if !panel.isVisible { panel.orderFrontRegardless(); refreshAt = 0 }
        let point = hovered ? convert(panel.convertPoint(fromScreen: mouse), from: nil) : NSPoint(x: -1, y: -1)
        if point != hover || now >= refreshAt {
            hover = point
            needsDisplay = true
            refreshAt = now + (relay.batches.contains(where: \.busy) ? 0.06 : 0.25)
        }
    }

    private func label(_ text: String, in rect: NSRect, size: CGFloat = 13, color: NSColor? = nil,
                       bold: Bool = false, align: NSTextAlignment = .left) {
        let style = NSMutableParagraphStyle()
        style.lineBreakMode = .byTruncatingMiddle
        style.alignment = align
        let font = NSFont.systemFont(ofSize: size, weight: bold ? .semibold : .regular)
        let attributes: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: color ?? ink, .paragraphStyle: style]
        let h = ceil(font.ascender - font.descender + font.leading)
        let box = NSRect(x: rect.minX, y: floor(rect.midY - h / 2), width: max(1, rect.width), height: h + 2)
        (text as NSString).draw(in: box, withAttributes: attributes)
    }

    private func fill(_ rect: NSRect, _ color: NSColor, _ radius: CGFloat) {
        color.setFill()
        NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius).fill()
    }

    private func icon(for name: String, folder: Bool) -> NSImage {
        let type = folder ? UTType.folder : (UTType(filenameExtension: (name as NSString).pathExtension) ?? .data)
        if let cached = iconCache[type] { return cached }
        let icon = NSWorkspace.shared.icon(for: type)
        if iconCache.count < 64 { iconCache[type] = icon }
        return icon
    }

    private func meter(_ point: NSPoint, progress: Int) {
        let circle = NSBezierPath(ovalIn: NSRect(x: point.x - 18, y: point.y - 18, width: 36, height: 36))
        circle.lineWidth = 2.5
        tint.setStroke()
        circle.stroke()
        let start = progress < 0 && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
            ? CGFloat(ProcessInfo.processInfo.systemUptime.truncatingRemainder(dividingBy: 1.2) * 300) : -90
        let segment = NSBezierPath()
        segment.appendArc(withCenter: point, radius: 18, startAngle: start,
                          endAngle: start + (progress < 0 ? 100 : 3.6 * CGFloat(progress)))
        segment.lineCapStyle = .round
        segment.lineWidth = 2.5
        accent.setStroke()
        segment.stroke()
    }

    private func drawIcon(_ batch: Batch?, center: NSPoint) {
        let busy = batch?.busy ?? relay.batches.contains(where: \.busy)
        if busy { meter(center, progress: batch?.progress ?? -1) }
        let size: CGFloat = busy ? 24 : 34
        let rect = NSRect(x: center.x - size / 2, y: center.y - size / 2, width: size, height: size)
        guard let batch else {
            label("▤", in: rect, size: 22, color: accent, bold: true, align: .center)
            return
        }
        let art = icon(for: batch.offer.name, folder: batch.folder)
        if batch.count > 1 {
            art.draw(in: rect.offsetBy(dx: -3, dy: -3), from: .zero, operation: .sourceOver, fraction: 0.58, respectFlipped: true, hints: nil)
        }
        art.draw(in: rect, from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
        if batch.count > 1 {
            let badge = NSRect(x: center.x + 5, y: center.y + 5, width: 19, height: 15)
            fill(badge, accent, 7.5)
            label(String(batch.count), in: badge, size: 10, color: .white, bold: true, align: .center)
        }
    }

    private func button(_ title: String, rect: NSRect, action: Action, hint: String, size: CGFloat = 17) {
        if rect.contains(hover) { fill(rect, tint, 10) }
        label(title, in: rect, size: size, color: muted, bold: true, align: .center)
        targets.append(Hit(rect: rect, action: action, label: hint))
    }

    private func status(_ batch: Batch) -> String {
        switch batch.phase {
        case .queued: return mrText("排队中")
        case .preparing:
            if batch.progress >= 0 { return "\(batch.progress)%" }
            if batch.folder { return mrText("正在统计…") }
            return petTip != nil ? mrText("正在搬运…") : mrText("正在准备…")
        case .failed: return mrText("准备失败，点击重试")
        case .ready:
            if ProcessInfo.processInfo.systemUptime < batch.rejectedUntil {
                return batch.folder ? mrText("若不支持文件夹，请拖到桌面或文件夹") : mrText("未接收，可换个位置重试")
            }
            if batch.folder { return relay.pasteAvailable(batch) ? mrText("拖动或按 {0}", "⌘V") : mrText("拖动到目标位置") }
            return relay.pasteAvailable(batch) ? mrText("拖到聊天窗口或按 {0}", "⌘V") : mrText("拖到聊天窗口")
        }
    }

    private func row(_ batch: Batch, in rect: NSRect, compact: Bool) {
        let right = rect.maxX
        let take = NSRect(x: rect.minX, y: rect.minY, width: rect.width - 36, height: rect.height)
        let info = status(batch)
        let color = batch.phase == .failed ? failure : batch.phase == .ready ? success : accent
        let count = batch.count > 1 ? " · " + mrText("{0} 项", batch.count) : ""
        let hint = batch.folder && batch.phase == .ready ? mrText("若不支持文件夹，请拖到桌面或文件夹") : info
        if !batch.busy {
            if take.contains(hover) { fill(take.insetBy(dx: 2, dy: 3), tint, 12) }
            targets.append(Hit(rect: take, action: batch.phase == .ready ? .take([batch]) : .activate(batch),
                               label: batch.offer.name + count + " · " + hint))
        }
        drawIcon(batch, center: NSPoint(x: rect.minX + 27, y: rect.midY))
        let left = rect.minX + 55
        let width = take.maxX - left - 6
        let size = batch.offer.size.flatMap { $0 > 0 ? " · " + ByteCountFormatter.string(fromByteCount: $0, countStyle: .file) : nil } ?? ""
        let name = batch.offer.name + count + size
        label(compact ? info : name, in: NSRect(x: left, y: rect.midY - 20, width: width, height: 21),
              size: compact ? 14 : 13, color: compact ? color : ink, bold: true)
        label(compact ? name : info, in: NSRect(x: left, y: rect.midY + 1, width: width, height: 18),
              size: 12, color: compact ? muted : color)
        let close = NSRect(x: right - 33, y: rect.midY - 14, width: 28, height: 28)
        if compact && batch.phase == .ready {
            button("×", rect: close, action: .dismiss, hint: mrText("收起"))
        } else {
            button("×", rect: close, action: .remove(batch),
                   hint: batch.busy ? mrText("取消") : mrText("移除"))
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        targets.removeAll()
        guard !relay.batches.isEmpty else { return }
        let width = bounds.width
        let body = NSRect(x: 0, y: startY, width: width, height: bounds.height - (petTip == nil ? 0 : 9))
        fill(body, .white, 19)
        if let petTip {
            let tail = NSBezierPath()
            let y = startY > 0 ? body.minY + 1 : body.maxY - 1
            tail.move(to: NSPoint(x: petTip - 10, y: y))
            tail.line(to: NSPoint(x: petTip, y: startY > 0 ? 0 : bounds.maxY))
            tail.line(to: NSPoint(x: petTip + 10, y: y))
            tail.close()
            NSColor.white.setFill()
            tail.fill()
        }
        if relay.batches.count == 1, let batch = relay.batches.first {
            row(batch, in: body, compact: true)
        } else if !relay.expanded {
            drawIcon(nil, center: NSPoint(x: 29, y: body.midY))
            let detail = mrText("点击展开，逐批拖出或一起拖动")
            label(relay.summary, in: NSRect(x: 56, y: startY + 9, width: width - 100, height: 22), bold: true)
            label(detail, in: NSRect(x: 56, y: startY + 31, width: width - 100, height: 20), size: 12, color: muted)
            targets.append(Hit(rect: NSRect(x: 0, y: startY, width: width - 36, height: body.height),
                               action: .toggle, label: relay.summary + " · " + detail))
            button("×", rect: NSRect(x: width - 34, y: body.midY - 14, width: 28, height: 28),
                   action: .dismiss, hint: mrText("收起"))
        } else {
            let title = relay.capacityWarning ? mrText("已保留 10 批，请先取走或移除一批") : mrText("文件接力") + "  ·  " + String(relay.batches.count)
            label(title, in: NSRect(x: 16, y: startY + 6, width: width - 88, height: 30),
                  color: relay.capacityWarning ? failure : ink, bold: true)
            button("⌃", rect: NSRect(x: width - 64, y: startY + 7, width: 28, height: 28),
                   action: .toggle, hint: mrText("收起"))
            button("×", rect: NSRect(x: width - 34, y: startY + 7, width: 28, height: 28),
                   action: .dismiss, hint: mrText("收起"))
            for (index, batch) in relay.batches.dropFirst(scroll).prefix(rows).enumerated() {
                let rect = NSRect(x: 8, y: startY + 41 + CGFloat(index * 54), width: width - 16, height: 54)
                fill(NSRect(x: 16, y: rect.minY, width: width - 32, height: 1), tint, 0)
                row(batch, in: rect, compact: false)
            }
            if rows < relay.batches.count {
                let step = CGFloat(rows * 54) / CGFloat(relay.batches.count)
                fill(NSRect(x: width - 6, y: startY + 41 + CGFloat(scroll) * step, width: 3, height: CGFloat(rows) * step), tint, 1.5)
            }
            let bulk = NSRect(x: 12, y: body.maxY - 45, width: width - 24, height: 34)
            let count = relay.ready.reduce(0) { $0 + $1.count }
            let text = count > 0 ? mrText("拖动全部就绪文件 · {0} 项", count) : mrText("正在准备…")
            fill(bulk, tint, 11)
            label(text, in: bulk, color: count > 0 ? accent : muted, bold: true, align: .center)
            if count > 0 { targets.append(Hit(rect: bulk, action: .all, label: text)) }
        }
        toolTip = targets.first(where: { $0.rect.contains(hover) })?.label
        window?.invalidateCursorRects(for: self)
    }

    override func resetCursorRects() {
        for hit in targets {
            switch hit.action {
            case .take, .all: addCursorRect(hit.rect, cursor: .openHand)
            default: addCursorRect(hit.rect, cursor: .pointingHand)
            }
        }
    }

    override func scrollWheel(with event: NSEvent) {
        guard relay.expanded, pressed == nil, dragging == nil, event.scrollingDeltaY != 0 else { return }
        scroll = max(0, min(relay.batches.count - rows, scroll + (event.scrollingDeltaY > 0 ? -1 : 1)))
        needsDisplay = true
    }

    override func mouseDown(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        guard let hit = targets.first(where: { $0.rect.contains(point) }) else { return }
        // The selection belongs to this press, never to a later drag event.
        if case .all = hit.action {
            pressed = (Hit(rect: hit.rect, action: .take(relay.ready), label: hit.label), event)
        } else { pressed = (hit, event) }
    }

    override func mouseUp(with event: NSEvent) {
        defer { pressed = nil; refreshAt = 0 }
        guard let (hit, _) = pressed, hit.rect.contains(convert(event.locationInWindow, from: nil)) else { return }
        switch hit.action {
        case .dismiss: relay.dismiss()
        case .toggle: relay.toggleList()
        case .remove(let batch): relay.remove(batch)
        case .activate(let batch): relay.activate(batch)
        case .take, .all: break
        }
    }

    override func mouseDragged(with event: NSEvent) {
        guard let (hit, start) = pressed, case .take(let batches) = hit.action else { return }
        let point = convert(event.locationInWindow, from: nil)
        let origin = convert(start.locationInWindow, from: nil)
        guard hypot(point.x - origin.x, point.y - origin.y) >= 4 else { return }
        pressed = nil
        guard let files = relay.files(for: batches) else { return }
        let items = files.enumerated().map { index, url in
            let item = NSDraggingItem(pasteboardWriter: url as NSURL)
            let offset = CGFloat(min(index, 3) * 3)
            item.setDraggingFrame(NSRect(x: point.x - 20 + offset, y: point.y - 20 - offset, width: 40, height: 40),
                                  contents: icon(for: url.lastPathComponent, folder: url.hasDirectoryPath))
            return item
        }
        dragging = batches
        let session = beginDraggingSession(with: items, event: event, source: self)
        session.draggingFormation = .stack
    }

    func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation {
        .copy
    }

    func draggingSession(_ session: NSDraggingSession, endedAt point: NSPoint, operation: NSDragOperation) {
        guard let dragging else { return }
        self.dragging = nil
        refreshAt = 0
        relay.finishDrag(dragging, copied: operation.contains(.copy))
    }
}
