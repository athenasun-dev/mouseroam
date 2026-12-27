// SPDX-License-Identifier: MPL-2.0
import AppKit
import UniformTypeIdentifiers
import OSLog

private let edgeLog = Logger(subsystem: "local.mouseroam.desktop", category: "file-edge")
private enum PreviewError: Error { case busy }

private struct DragEntry: Decodable, Equatable, Sendable {
    let name: String
    let size: Int
    let folder: Bool?
}

private struct DragDescriptor: Decodable, Equatable, Sendable {
    let id: String
    let name: String
    let size: Int
    let handoff: Bool?
    let folder: Bool?
    let files: [DragEntry]?
}

private struct DragTicket: Decodable { let id: String }
private struct PromiseTarget: Encodable { let id: String; let path: String; let index: Int? }

private final class PromiseWriteReply: @unchecked Sendable {
    let completed = DispatchSemaphore(value: 0)
    // The URLSession callback writes the result before signaling the file-promise queue.
    var failure: Error?
}

final class LocalFileCommands: Sendable {
    private let port: UInt16
    private let http = URLSession(configuration: .ephemeral, delegate: LocalCommandSession(), delegateQueue: nil)

    init(port: UInt16) { self.port = port }
    deinit { http.invalidateAndCancel() }

    func run(_ route: String, body: [String: String]? = nil, timeout: TimeInterval = 5, generation: String? = nil) async throws -> Data {
        try await run(route, json: body.map { try JSONEncoder().encode($0) }, timeout: timeout, generation: generation)
    }

    func run(_ route: String, json: Data?, timeout: TimeInterval = 5, generation: String? = nil) async throws -> Data {
        try await perform(route, payload: json, type: "application/json", timeout: timeout, generation: generation).data
    }

    func text(_ route: String, body: Data? = nil, generation: String? = nil) async throws -> Data {
        try await perform(route, payload: body, type: "text/plain; charset=utf-8", timeout: 2, generation: generation).data
    }

    func image(_ route: String, body: Data? = nil, generation: String? = nil) async throws -> Data {
        try await perform(route, payload: body, type: "image/png", timeout: 5, generation: generation).data
    }

    func readClipboard(_ route: String) async throws -> (data: Data, generation: String?) {
        try await perform(route, payload: nil, type: "application/json", timeout: 2, generation: nil)
    }

    func stillCurrent(_ generation: String?) async -> Bool {
        guard let generation else { return true } // Standalone single-workspace worker.
        return (try? await run("native-file-clipboard", timeout: 2, generation: generation)) != nil
    }

    private func perform(_ route: String, payload: Data?, type: String, timeout: TimeInterval,
                         generation: String?) async throws -> (data: Data, generation: String?) {
        var request = try makeRequest(route, body: payload, timeout: timeout, type: type)
        if let generation { request.setValue(generation, forHTTPHeaderField: "X-MR-Generation") }
        let (data, response) = try await http.data(for: request)
        if route == "preview-edge-drag", let reply = response as? HTTPURLResponse,
           reply.url == request.url, reply.statusCode == 409 { throw PreviewError.busy }
        try check(response, request: request, status: payload == nil ? 200 : 202)
        return (data, (response as? HTTPURLResponse)?.value(forHTTPHeaderField: "X-MR-Generation"))
    }

    private func makeRequest(_ route: String, body: Data?, timeout: TimeInterval, type: String = "application/json") throws -> URLRequest {
        guard let url = URL(string: "http://127.0.0.1:\(port)/\(route)") else { throw URLError(.badURL) }
        var request = URLRequest(url: url, timeoutInterval: timeout)
        request.setValue(LocalAccess.session, forHTTPHeaderField: "X-CrossScreen-Session")
        request.setValue("1", forHTTPHeaderField: "X-CrossScreen-Native")
        if let body {
            request.httpMethod = "POST"
            request.setValue(type, forHTTPHeaderField: "Content-Type")
            request.httpBody = body
        }
        return request
    }

    private func check(_ response: URLResponse?, request: URLRequest, status: Int) throws {
        guard let response = response as? HTTPURLResponse, response.url == request.url,
              response.statusCode == status else { throw URLError(.badServerResponse) }
    }

    func writePromise(_ id: String, index: Int?, to url: URL) throws {
        let body = try JSONEncoder().encode(PromiseTarget(id: id, path: url.path, index: index))
        let request = try makeRequest("commit-drag", body: body, timeout: 310)
        let reply = PromiseWriteReply()
        let task = http.dataTask(with: request) { [self] _, response, error in
            do {
                if let error { throw error }
                try check(response, request: request, status: 202)
            } catch { reply.failure = error }
            reply.completed.signal()
        }
        task.resume()
        guard reply.completed.wait(timeout: .now() + 315) == .success else {
            task.cancel()
            throw URLError(.timedOut)
        }
        if let failure = reply.failure { throw failure }
    }

    func cancel(_ id: String) async { _ = try? await run("cancel-drag", body: ["id": id]) }
    func leaveEdge(_ id: String) async { _ = try? await run("leave-drag-edge", body: ["id": id]) }
}

@MainActor
final class SourceEdgeView: NSView {
    private var pending = false
    private var leaving: Task<Void, Never>?
    private var finderStart: Int?
    private var sampled: Int?
    var stillHeld: () -> Bool = { NSEvent.pressedMouseButtons & 1 != 0 }
    private let commands: LocalFileCommands
    private var generation = 0
    private var ticket: String?

    init(commands: LocalFileCommands) {
        self.commands = commands
        super.init(frame: .zero)
        wantsLayer = true
        layer?.backgroundColor = NSColor.controlAccentColor.withAlphaComponent(0.13).cgColor
        registerForDraggedTypes([.fileURL])
    }

    required init?(coder: NSCoder) { nil }

    func beginPress(finderChange: Int?) {
        clear()
        finderStart = finderChange
    }

    func endPress() {
        finderStart = nil
        clear()
    }

    // Finder can reach a newly ordered panel before AppKit delivers draggingEntered.
    // Only inspect a new drag pasteboard from this press, never the general clipboard.
    func sampleFinder(_ board: NSPasteboard) {
        guard let finderStart, !pending, ticket == nil, stillHeld() else { return }
        let change = board.changeCount
        guard change > finderStart, sampled != change,
              board.availableType(from: [.fileURL]) != nil else { return }
        if preview(board) {
            edgeLog.notice("finder preview fallback")
        }
    }

    @discardableResult
    func preview(_ board: NSPasteboard) -> Bool {
        guard stillHeld() else { return false }
        if pending || ticket != nil { return true }
        guard sampled != board.changeCount else { return false }
        let options: [NSPasteboard.ReadingOptionKey: Any] = [.urlReadingFileURLsOnly: true]
        guard let files = board.readObjects(forClasses: [NSURL.self], options: options) as? [URL],
              (1...16).contains(files.count), files.count == board.pasteboardItems?.count,
              let payload = try? JSONEncoder().encode(["paths": files.map(\.path)]) else { return false }
        sampled = board.changeCount
        let attempt = generation
        let commands = self.commands
        pending = true
        let previous = leaving
        Task { [weak self] in
            await previous?.value
            // A previous armed preview can occupy the slot for 120 ms after exit.
            for delay in [0, 60, 100, 160] {
                if delay > 0 { try? await Task.sleep(for: .milliseconds(delay)) }
                guard let self, self.generation == attempt else { return }
                guard self.stillHeld() else { self.endPress(); return }
                do {
                    let data = try await commands.run("preview-edge-drag", json: payload)
                    let result = try JSONDecoder().decode(DragTicket.self, from: data)
                    guard self.generation == attempt, self.stillHeld() else {
                        await commands.leaveEdge(result.id)
                        return
                    }
                    self.ticket = result.id
                    self.pending = false
                    edgeLog.notice("preview accepted")
                    return
                } catch PreviewError.busy { continue }
                catch { break }
            }
            guard let self, self.generation == attempt else { return }
            self.pending = false
            edgeLog.notice("preview unavailable")
        }
        return true
    }

    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        edgeLog.notice("native drag entered")
        return preview(sender.draggingPasteboard) ? .copy : []
    }

    override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {
        preview(sender.draggingPasteboard) ? .copy : []
    }

    override func prepareForDragOperation(_ sender: NSDraggingInfo) -> Bool { endPress(); return false }
    override func draggingExited(_ sender: NSDraggingInfo?) { clear() }
    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool { clear(); return false }

    func clear() {
        pending = false
        sampled = nil
        generation += 1
        guard let ticket else { return }
        self.ticket = nil
        leaving = Task { [commands] in await commands.leaveEdge(ticket) }
    }
}

private final class ReceivedPromise: NSObject, NSFilePromiseProviderDelegate {
    let id: String
    let name: String
    private let index: Int?
    private let commands: LocalFileCommands
    private let queue: OperationQueue

    init(id: String, name: String, index: Int?, commands: LocalFileCommands, queue: OperationQueue) {
        self.id = id
        self.name = name
        self.index = index
        self.commands = commands
        self.queue = queue
    }

    func filePromiseProvider(_ provider: NSFilePromiseProvider, fileNameForType fileType: String) -> String {
        name
    }

    func operationQueue(for provider: NSFilePromiseProvider) -> OperationQueue { queue }

    func filePromiseProvider(_ provider: NSFilePromiseProvider, writePromiseTo url: URL,
                             completionHandler: @escaping (Error?) -> Void) {
        // AppKit supplies the receiver's coordinated destination for the file promise.
        do {
            try commands.writePromise(id, index: index, to: url)
            completionHandler(nil)
        } catch {
            completionHandler(error)
        }
    }
}

@MainActor
private final class IncomingDragView: NSView, NSDraggingSource {
    private let commands: LocalFileCommands
    private let label = NSTextField(wrappingLabelWithString: mrText("等待来自 Windows 的拖拽描述。"))
    private var descriptor: DragDescriptor?
    private var startEvent: NSEvent?
    private var promises: [ReceivedPromise] = []
    private let automatic: Bool
    var started: (() -> Void)?

    init(commands: LocalFileCommands, automatic: Bool = false) {
        self.commands = commands
        self.automatic = automatic
        super.init(frame: NSRect(x: 0, y: 0, width: 317, height: 122))
        if automatic {
            wantsLayer = true
            layer?.backgroundColor = NSColor.controlAccentColor.withAlphaComponent(0.08).cgColor
            return
        }
        label.translatesAutoresizingMaskIntoConstraints = false
        addSubview(label)
        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 16),
            label.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -16),
            label.topAnchor.constraint(equalTo: topAnchor, constant: 18),
        ])
    }

    required init?(coder: NSCoder) { nil }

    func update(_ new: DragDescriptor?) {
        guard descriptor != new else { return }
        descriptor = new
        label.stringValue = new.map { descriptor in
            let summary = descriptor.files.map { mrText("{0} 个文件", $0.count) } ?? descriptor.name
            return mrText("按住此处拖到 Finder：{0}", summary)
        } ?? mrText("等待来自 Windows 的拖拽描述。")
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) {
        if automatic {
            if event.cgEvent?.getIntegerValueField(.eventSourceUserData) == 0x43535052 { startDrag(event) }
        }
        else { startEvent = event }
    }
    override func mouseUp(with event: NSEvent) { startEvent = nil }

    override func mouseDragged(with event: NSEvent) {
        guard let startEvent else { return }
        let point = event.locationInWindow
        let start = startEvent.locationInWindow
        guard hypot(point.x - start.x, point.y - start.y) >= 5 else { return }
        self.startEvent = nil
        startDrag(startEvent)
    }

    private func startDrag(_ event: NSEvent) {
        guard let descriptor, promises.isEmpty else { return }
        let point = convert(event.locationInWindow, from: nil)
        let files = descriptor.files ?? [DragEntry(name: descriptor.name, size: descriptor.size, folder: descriptor.folder)]
        guard (1...16).contains(files.count) else { return }
        let queue = OperationQueue()
        queue.maxConcurrentOperationCount = 1
        queue.qualityOfService = .userInitiated
        let items = files.enumerated().map { index, file in
            let promise = ReceivedPromise(id: descriptor.id, name: file.name, index: descriptor.files == nil ? nil : index,
                                          commands: commands, queue: queue)
            promises.append(promise)
            let fileExtension = URL(fileURLWithPath: file.name).pathExtension
            let type = file.folder == true ? UTType.folder : (UTType(filenameExtension: fileExtension) ?? .data)
            let provider = NSFilePromiseProvider(fileType: type.identifier, delegate: promise)
            provider.userInfo = promise
            let item = NSDraggingItem(pasteboardWriter: provider)
            let offset = CGFloat(min(index, 3) * 3)
            item.setDraggingFrame(NSRect(x: point.x - 22 + offset, y: point.y - 22 - offset, width: 44, height: 44),
                                  contents: NSWorkspace.shared.icon(for: type))
            return item
        }
        let session = beginDraggingSession(with: items, event: event, source: self)
        if automatic { session.animatesToStartingPositionsOnCancelOrFail = false }
    }

    func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation { .copy }

    func draggingSession(_ session: NSDraggingSession, willBeginAt point: NSPoint) { started?() }

    func draggingSession(_ session: NSDraggingSession, endedAt point: NSPoint, operation: NSDragOperation) {
        if operation.isEmpty, let id = promises.first?.id {
            Task { [commands] in await commands.cancel(id) }
        }
        promises.removeAll()
    }
}

@MainActor
final class EdgeDragController {
    private let commands: LocalFileCommands
    private let source: SourceEdgeView
    private let edgePanel: PetPanel
    private var handoffPanels: [(PetPanel, IncomingDragView)] = []
    private var monitor: Any?
    private var releaseWatch: Timer?
    private var incomingPanel: NSPanel?
    private weak var incomingView: IncomingDragView?
    private var task: Task<Void, Never>?
    private var edge: Edge?
    private var neighbor: Edge?
    private var incoming: DragDescriptor?
    private var shownHandoff: String?

    init(port: UInt16) {
        commands = LocalFileCommands(port: port)
        source = SourceEdgeView(commands: commands)
        edgePanel = PetPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        edgePanel.contentView = source
        edgePanel.backgroundColor = .clear
        edgePanel.isOpaque = false
        edgePanel.hasShadow = false
        edgePanel.hidesOnDeactivate = false
        edgePanel.level = .floating
        edgePanel.collectionBehavior = [.canJoinAllSpaces, .fullScreenNone, .ignoresCycle]
        monitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .leftMouseDragged, .leftMouseUp, .keyDown]) { [weak self] event in
            MainActor.assumeIsolated {
                guard let self else { return }
                switch event.type {
                case .leftMouseDown:
                    let finder = self.edge != nil && NSWorkspace.shared.frontmostApplication?.bundleIdentifier == "com.apple.finder"
                    self.source.beginPress(finderChange: finder ? NSPasteboard(name: .drag).changeCount : nil)
                case .keyDown:
                    if event.keyCode == 53 { self.updateEdge(dragging: false) }
                default: self.updateEdge(dragging: event.type == .leftMouseDragged)
                }
            }
        }
        let releaseWatch = Timer(timeInterval: 0.05, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, self.edge != nil else { return }
                // Finder may stop delivering global drag events at the screen boundary.
                if NSEvent.pressedMouseButtons & 1 != 0 {
                    self.updateEdge(dragging: true)
                } else if self.edgePanel.isVisible {
                    self.updateEdge(dragging: false)
                }
            }
        }
        RunLoop.main.add(releaseWatch, forMode: .common)
        self.releaseWatch = releaseWatch
        task = Task { [weak self, commands] in
            while !Task.isCancelled {
                let data = try? await commands.run("native-drag", timeout: 1)
                guard let self, !Task.isCancelled else { return }
                self.incoming = data.flatMap { try? JSONDecoder().decode(DragDescriptor.self, from: $0) }
                self.incomingView?.update(self.incoming)
                for (_, view) in self.handoffPanels { view.update(self.incoming) }
                await self.prepareHandoff()
                try? await Task.sleep(for: .milliseconds(self.neighbor == nil ? 250 : 70))
            }
        }
    }

    func update(_ status: DesktopStatus) {
        let previous = neighbor
        let handoffAllowed = status.paused != true && status.peerPaused != true
            && (status.layout == nil || status.layout?.phase == "ready")
        let direction = status.edge.flatMap(Edge.init(rawValue:))
        neighbor = status.connection == .online && handoffAllowed ? direction : nil
        edge = status.showsPet && handoffAllowed ? direction : nil
        if edge == nil { updateEdge(dragging: false) }
        if previous != neighbor { hideHandoff(); shownHandoff = nil; updateEdge(dragging: false) }
    }

    private func hideHandoff() {
        for (panel, _) in handoffPanels { panel.orderOut(nil) }
    }

    private func addHandoffPanel() {
        let panel = PetPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        let view = IncomingDragView(commands: commands, automatic: true)
        panel.contentView = view
        panel.backgroundColor = .clear
        panel.isOpaque = false
        panel.hasShadow = false
        panel.hidesOnDeactivate = false
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenNone, .ignoresCycle]
        view.started = { [weak self] in
            for (window, _) in self?.handoffPanels ?? [] {
                window.ignoresMouseEvents = true
                window.alphaValue = 0
            }
        }
        handoffPanels.append((panel, view))
    }

    private func prepareHandoff() async {
        guard let incoming, incoming.handoff == true, let neighbor else {
            hideHandoff()
            shownHandoff = nil
            return
        }
        guard shownHandoff != incoming.id else { return }
        let screens = NSScreen.screens
        guard !screens.isEmpty else { return }
        while handoffPanels.count < screens.count { addHandoffPanel() }
        hideHandoff()
        for (screen, (panel, view)) in zip(screens, handoffPanels) {
            view.update(incoming)
            panel.setFrame(neighbor.appKitStrip(in: screen.visibleFrame, thickness: 34), display: true)
            panel.ignoresMouseEvents = false
            panel.alphaValue = 1
            panel.orderFrontRegardless()
        }
        do {
            _ = try await commands.run("arm-drag", body: ["id": incoming.id], timeout: 1)
            shownHandoff = incoming.id
        } catch { hideHandoff() }
    }

    private func updateEdge(dragging: Bool) {
        let point = NSEvent.mouseLocation
        guard dragging, let edge, let screen = NSScreen.screens.first(where: { $0.frame.contains(point) }) else {
            edgePanel.orderOut(nil)
            source.endPress()
            return
        }
        let visible = screen.visibleFrame
        let strip = edge.appKitStrip(in: visible, thickness: 18)
        // Prepare before the cursor reaches the narrow drop target.
        guard edge.appKitStrip(in: visible, thickness: 240).contains(point) else {
            if edgePanel.isVisible { edgePanel.orderOut(nil); source.clear() }
            return
        }
        let near = edge.appKitStrip(in: visible, thickness: 48).contains(point)
        edgePanel.alphaValue = near ? 1 : 0.05
        if !edgePanel.isVisible || edgePanel.frame != strip {
            source.clear()
            edgePanel.setFrame(strip, display: true)
            source.frame = CGRect(origin: .zero, size: strip.size)
            edgePanel.orderFrontRegardless()
            edgeLog.notice("edge ready")
        }
        if !strip.contains(point) {
            source.clear()
        } else if NSWorkspace.shared.frontmostApplication?.bundleIdentifier == "com.apple.finder" {
            source.sampleFinder(NSPasteboard(name: .drag))
        }
    }

    func showIncoming() {
        if let incomingPanel, incomingPanel.isVisible { return }
        let view = IncomingDragView(commands: commands)
        let panel = NSPanel(contentRect: view.frame, styleMask: [.titled, .closable, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.contentView = view
        panel.title = mrText("跨屏来件")
        panel.isReleasedWhenClosed = false
        panel.hidesOnDeactivate = false
        panel.center()
        panel.orderFrontRegardless()
        incomingPanel = panel
        incomingView = view
        view.update(incoming)
    }

    func stop() {
        task?.cancel()
        releaseWatch?.invalidate()
        if let monitor { NSEvent.removeMonitor(monitor) }
        updateEdge(dragging: false)
        hideHandoff()
    }
}
