// SPDX-License-Identifier: MPL-2.0
import AppKit
import ApplicationServices
import Carbon.HIToolbox
import UniformTypeIdentifiers
import OSLog

private let edgeLog = Logger(subsystem: "local.mouseroam.desktop", category: "file-edge")
private enum PreviewError: Error { case busy }

struct DragEntry: Decodable, Equatable, Sendable {
    let name: String
    let size: Int
    let folder: Bool?
}

struct DragDescriptor: Decodable, Equatable, Sendable {
    let id: String
    let name: String
    let size: Int
    let handoff: Bool?
    let folder: Bool?
    let files: [DragEntry]?
    var release: String? = nil
    var releaseX: Int? = nil
    var releaseY: Int? = nil
}

enum DragOutcome: String {
    case direct, preparing, cancelled, partial, unavailable, full, rejected, accepted
    case noRelease = "no-release", unknownTarget = "unknown-target"
}

private struct DragTicket: Decodable { let id: String }
private struct PromiseTarget: Encodable { let id: String; let path: String; let index: Int? }

private final class PromiseWriteReply: @unchecked Sendable {
    let completed = DispatchSemaphore(value: 0)
    // The URLSession callback writes the result before signaling the file-promise queue.
    var failure: Error?
}

final class LocalFileCommands: Sendable {
    // The request stays open through transfer and verification, including slow links.
    static let transferTimeout: TimeInterval = 24 * 60 * 60
    enum FileFailure: Error { case limit, source, space }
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
        if let reply = response as? HTTPURLResponse, reply.url == request.url, payload != nil {
            switch (route, reply.statusCode) {
            case ("copy-file-clipboard", 413): throw FileFailure.limit
            case ("copy-file-clipboard", 422): throw FileFailure.source
            case ("paste-file-clipboard", 507): throw FileFailure.space
            default: break
            }
        }
        // A cancelled direct paste has no result. The cancel command itself still requires 202.
        if route == "paste-file-clipboard", payload != nil, let reply = response as? HTTPURLResponse,
           reply.url == request.url, reply.statusCode == 204 { return (data, generation) }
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
        let request = try makeRequest("commit-drag", body: body, timeout: Self.transferTimeout)
        let reply = PromiseWriteReply()
        let task = http.dataTask(with: request) { [self] _, response, error in
            do {
                if let error { throw error }
                try check(response, request: request, status: 202)
            } catch { reply.failure = error }
            reply.completed.signal()
        }
        task.resume()
        guard reply.completed.wait(timeout: .now() + Self.transferTimeout + 5) == .success else {
            task.cancel()
            throw URLError(.timedOut)
        }
        if let failure = reply.failure { throw failure }
    }

    func cancel(_ id: String, generation: String? = nil) async {
        _ = try? await run("cancel-drag", body: ["id": id], generation: generation)
    }
    func reportDrop(_ outcome: DragOutcome, generation: String?) {
        Task {
            _ = try? await run("native-drag-diagnostic", body: ["reason": outcome.rawValue], generation: generation)
        }
    }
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
              (1...64).contains(files.count), files.count == board.pasteboardItems?.count,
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

// File-promise callbacks can arrive on a background queue after the drag session
// ends. All items share one claim. Even a single requested item rules out relay.
final class DragClaim: @unchecked Sendable {
    private enum State { case open, writing, closed }
    private let lock = NSLock()
    private var state = State.open
    var available: Bool { lock.withLock { state == .open } }
    func write() -> Bool {
        lock.withLock {
            guard state != .closed else { return false }
            state = .writing
            return true
        }
    }
    func closeIfUnclaimed() -> Bool {
        lock.withLock {
            guard state == .open else { return false }
            state = .closed
            return true
        }
    }
}

struct ReleasedDrop {
    let descriptor: DragDescriptor
    let workspace: String?
    let claim: DragClaim

    fileprivate init(_ descriptor: DragDescriptor, workspace: String?, claim: DragClaim) {
        self.descriptor = descriptor
        self.workspace = workspace
        self.claim = claim
    }
}

typealias UnclaimedDrop = (ReleasedDrop, NSPoint) -> DragOutcome

// Use the first window under the cursor, not the foreground app. A covered
// window must not inherit the drop. Only geometry and ownership are needed.
struct RelayTarget: Equatable {
    let pid: pid_t
    let window: Int
    let bounds: CGRect

    static func quartz(_ point: CGPoint, primaryHeight: CGFloat) -> CGPoint {
        CGPoint(x: point.x, y: primaryHeight - point.y)
    }

    static func ordinary(_ bundle: String?, secure: Bool) -> Bool {
        guard !secure, let bundle = bundle?.lowercased(), !bundle.isEmpty,
              AttachmentPaste.allowsPreparation(bundle) else { return false }
        let excluded = ["com.apple.dock", "com.apple.controlcenter", "com.apple.systemuiserver",
                        "com.apple.securityagent", "com.apple.security.", "com.apple.systemsettings",
                        "com.apple.notificationcenter", "com.apple.loginwindow", "com.apple.windowmanager",
                        "com.apple.appstore", "com.apple.wallet", "com.apple.mobilekeychain",
                        "com.apple.authentication", "com.apple.diskutility", "com.apple.finder",
                        "local.mouseroam.", "com.apple.passwords"]
        return !excluded.contains(where: bundle.hasPrefix)
            && !["password", "dashlane", "lastpass", "authenticator", "teamviewer", "anydesk",
                 "rustdesk", "parsec", "vncviewer"].contains(where: bundle.contains)
    }

    func contains(_ point: CGPoint) -> Bool {
        // Preserve the title bar, resize handles and window chrome.
        bounds.width >= 100 && bounds.height >= 80 && point.y >= bounds.minY + 36
            && bounds.insetBy(dx: 6, dy: 6).contains(point)
    }

    @MainActor static func at(_ point: NSPoint, ignoring hint: Int?) -> RelayTarget? {
        guard let primary = NSScreen.screens.first,
              NSScreen.screens.contains(where: { $0.visibleFrame.insetBy(dx: 10, dy: 10).contains(point) }),
              let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                       kCGNullWindowID) as? [[String: Any]] else { return nil }
        let cursor = quartz(point, primaryHeight: primary.frame.maxY)
        return first(at: cursor, windows: windows, ignoring: hint,
                     confirmOverlay: { verifiesMainWindow($0, at: cursor) }) { pid in
            guard let app = NSRunningApplication(processIdentifier: pid), app.activationPolicy == .regular,
                  !app.isHidden, !app.isTerminated else { return false }
            return ordinary(app.bundleIdentifier, secure: IsSecureEventInputEnabled())
        }
    }

    // A transparent floating surface can cover the chat's standard window.
    // Require the actual accessibility hit to lead to that same main window.
    // Never query a title, document, text or value.
    static func verifiesMainWindow(_ target: RelayTarget, at point: CGPoint) -> Bool {
        guard AXIsProcessTrusted() else { return false }
        let app = AXUIElementCreateApplication(target.pid)
        var hit: AXUIElement?
        func attribute(_ node: AXUIElement, _ name: String) -> CFTypeRef? {
            var result: CFTypeRef?
            guard AXUIElementCopyAttributeValue(node, name as CFString, &result) == .success else { return nil }
            return result
        }
        guard AXUIElementSetMessagingTimeout(app, 0.04) == .success,
              AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &hit) == .success,
              let hit, AXUIElementSetMessagingTimeout(hit, 0.04) == .success,
              let role = attribute(hit, kAXRoleAttribute) as? String,
              !["AXSheet", "AXPopover", "AXMenu", "AXMenuItem", "AXDialog"].contains(role),
              attribute(hit, kAXSubroleAttribute) as? String != "AXSecureTextField",
              let owner = attribute(hit, kAXWindowAttribute), CFGetTypeID(owner) == AXUIElementGetTypeID(),
              let main = attribute(app, kAXMainWindowAttribute), CFEqual(owner, main) else { return false }
        let window = owner as! AXUIElement
        var pid: pid_t = 0, origin = CGPoint.zero, size = CGSize.zero
        guard AXUIElementGetPid(window, &pid) == .success, pid == target.pid,
              AXUIElementSetMessagingTimeout(window, 0.04) == .success,
              attribute(window, kAXSubroleAttribute) as? String == "AXStandardWindow",
              attribute(window, kAXMainAttribute) as? Bool == true,
              attribute(window, kAXModalAttribute) as? Bool != true,
              let position = attribute(window, kAXPositionAttribute), CFGetTypeID(position) == AXValueGetTypeID(),
              let dimensions = attribute(window, kAXSizeAttribute), CFGetTypeID(dimensions) == AXValueGetTypeID(),
              AXValueGetValue(position as! AXValue, .cgPoint, &origin),
              AXValueGetValue(dimensions as! AXValue, .cgSize, &size) else { return false }
        return abs(origin.x - target.bounds.minX) <= 1 && abs(origin.y - target.bounds.minY) <= 1
            && abs(size.width - target.bounds.width) <= 1 && abs(size.height - target.bounds.height) <= 1
    }

    static func first(at cursor: CGPoint, windows: [[String: Any]], ignoring hint: Int?,
                      confirmOverlay: (RelayTarget) -> Bool = { _ in false },
                      eligible: (pid_t) -> Bool) -> RelayTarget? {
        var overlayOwner: pid_t?
        for info in windows {
            guard let box = info[kCGWindowBounds as String] as? [String: Any],
                  let frame = CGRect(dictionaryRepresentation: box as CFDictionary) else { return nil }
            guard frame.contains(cursor) else { continue }
            guard let layer = info[kCGWindowLayer as String] as? Int,
                  let pid = info[kCGWindowOwnerPID as String] as? pid_t,
                  let number = info[kCGWindowNumber as String] as? Int,
                  let alpha = info[kCGWindowAlpha as String] as? Double else { return nil }
            if alpha == 0 || layer == Int(CGWindowLevelForKey(.draggingWindow)) { continue }
            if pid == getpid(), number == hint { continue }
            guard pid > 0, pid != getpid(), number > 0 else { return nil }
            if layer == Int(CGWindowLevelForKey(.floatingWindow)), overlayOwner == nil {
                overlayOwner = pid
                continue
            }
            guard layer == 0, eligible(pid) else { return nil }
            let target = RelayTarget(pid: pid, window: number, bounds: frame)
            guard target.contains(cursor) else { return nil }
            if let overlayOwner, overlayOwner != pid || !confirmOverlay(target) { return nil }
            return target
        }
        return nil
    }
}

// The preview alone cannot authorize a transfer. Match the adapter's actual
// release with this AppKit session and the window that showed the hint.
struct DropEvidence {
    let id: String
    let workspace: String?
    let origin: DragOrigin
    let shown: RelayTarget
    let end: CGPoint

    func check(_ current: DragDescriptor?, generation: String?, target: RelayTarget?) -> DragOutcome {
        guard workspace == generation, let current, current.handoff == true, id == current.id else { return .unavailable }
        if current.release == "cancelled" { return .cancelled }
        guard current.release == origin.rawValue, let x = current.releaseX, let y = current.releaseY else { return .noRelease }
        let up = CGPoint(x: x, y: y)
        guard abs(end.x - up.x) <= 3, abs(end.y - up.y) <= 3,
              shown.contains(up), shown.contains(end), shown == target else { return .unknownTarget }
        return .preparing
    }

    @MainActor func resolve(commands: LocalFileCommands, claim: DragClaim,
                            currentTarget: (CGPoint) -> RelayTarget?, accept: (ReleasedDrop) -> DragOutcome) async -> DragOutcome {
        // Let a file-promise request already dispatched on the serial
        // delegate queue win before trying to claim the entire selection.
        let limit = ProcessInfo.processInfo.systemUptime + 0.5
        for wait in [120, 50, 80] {
            do { try await Task.sleep(for: .milliseconds(wait)) }
            catch { return .cancelled }
            guard claim.available else { return .partial }
            guard let reply = try? await commands.readClipboard("native-drag"),
                  let current = try? JSONDecoder().decode(DragDescriptor.self, from: reply.data),
                  ProcessInfo.processInfo.systemUptime < limit else { return .unavailable }
            guard claim.available else { return .partial }
            let target = current.releaseX.flatMap { x in current.releaseY.flatMap { y in currentTarget(CGPoint(x: x, y: y)) } }
            let result = check(current, generation: reply.generation, target: target)
            if result == .preparing { return accept(ReleasedDrop(current, workspace: workspace, claim: claim)) }
            if result != .noRelease || current.release != nil { return result }
        }
        return .noRelease
    }
}

private final class ReceivedPromise: NSObject, NSFilePromiseProviderDelegate {
    let id: String
    let name: String
    private let index: Int?
    private let commands: LocalFileCommands
    private let queue: OperationQueue
    let claim: DragClaim

    init(id: String, name: String, index: Int?, commands: LocalFileCommands, queue: OperationQueue, claim: DragClaim) {
        self.claim = claim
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
        guard claim.write() else { completionHandler(URLError(.cancelled)); return }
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
    private var workspace: String?
    private var active: (descriptor: DragDescriptor, workspace: String?, origin: DragOrigin?)?
    private var hint: PetPanel?
    private var shown: RelayTarget?
    private var nextHint: TimeInterval = 0
    private var pendingHint: Timer?
    private var hintPoint: NSPoint = .zero
    private var attempt = 0
    private var escape: Any?
    private var escaped = false
    var unclaimedDrop: UnclaimedDrop?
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

    func update(_ new: DragDescriptor?, generation: String? = nil) {
        if workspace != generation || descriptor?.id != new?.id || new?.release == "cancelled" { invalidateDrop() }
        workspace = generation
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
            guard let descriptor, descriptor.handoff == true, descriptor.release == nil,
                  let tag = event.cgEvent?.getIntegerValueField(.eventSourceUserData),
                  let origin = DragOrigin.allCases.first(where: { $0.downTag(descriptor.id) == tag }) else { return }
            startDrag(event, origin: origin)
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

    private func startDrag(_ event: NSEvent, origin: DragOrigin? = nil) {
        guard let descriptor, promises.isEmpty else { return }
        let point = convert(event.locationInWindow, from: nil)
        let files = descriptor.files ?? [DragEntry(name: descriptor.name, size: descriptor.size, folder: descriptor.folder)]
        guard (1...64).contains(files.count) else { return }
        let queue = OperationQueue()
        queue.maxConcurrentOperationCount = 1
        queue.qualityOfService = .userInitiated
        let claim = DragClaim()
        attempt &+= 1
        active = (descriptor, workspace, origin)
        nextHint = 0
        escaped = false
        escape = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] key in
            if key.keyCode == 53 { MainActor.assumeIsolated { self?.invalidateDrop() } }
            return key
        }
        let items = files.enumerated().map { index, file in
            let promise = ReceivedPromise(id: descriptor.id, name: file.name, index: descriptor.files == nil ? nil : index,
                                          commands: commands, queue: queue, claim: claim)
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

    func invalidateDrop() {
        attempt &+= 1
        escaped = true
        shown = nil
        pendingHint?.invalidate()
        pendingHint = nil
        hint?.orderOut(nil)
    }

    func draggingSession(_ session: NSDraggingSession, movedTo point: NSPoint) {
        hintPoint = session.draggingLocation
        showHint()
    }

    private func showHint() {
        guard !escaped, active?.origin != nil else { return }
        let now = ProcessInfo.processInfo.systemUptime
        // Sample the final cursor position even if motion stops during the
        // throttle interval. A stationary drag needs no ongoing polling.
        if now < nextHint {
            guard pendingHint == nil else { return }
            let timer = Timer(timeInterval: nextHint - now, repeats: false) { [weak self] _ in
                MainActor.assumeIsolated {
                    self?.pendingHint = nil
                    self?.showHint()
                }
            }
            RunLoop.main.add(timer, forMode: .common)
            pendingHint = timer
            return
        }
        pendingHint?.invalidate()
        pendingHint = nil
        nextHint = now + 0.04
        let cursor = hintPoint
        guard let screen = NSScreen.screens.first(where: { $0.visibleFrame.contains(cursor) }),
              let target = RelayTarget.at(cursor, ignoring: hint?.windowNumber), promises.first?.claim.available == true else {
            shown = nil
            hint?.orderOut(nil)
            return
        }
        if hint == nil {
            let label = NSTextField(labelWithString: mrText("松开准备文件"))
            label.font = .systemFont(ofSize: 13, weight: .medium)
            label.textColor = .white
            label.sizeToFit()
            let rect = NSRect(x: 0, y: 0, width: ceil(label.frame.width) + 28, height: 34)
            let panel = PetPanel(contentRect: rect, styleMask: [.borderless, .nonactivatingPanel],
                                 backing: .buffered, defer: false)
            panel.isOpaque = false
            panel.ignoresMouseEvents = true
            panel.hidesOnDeactivate = false
            panel.backgroundColor = .clear
            panel.level = .floating
            panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
            let view = NSView(frame: rect)
            view.wantsLayer = true
            view.layer?.cornerRadius = 12
            view.layer?.backgroundColor = NSColor(srgbRed: 0.17, green: 0.18, blue: 0.34, alpha: 0.97).cgColor
            label.setFrameOrigin(NSPoint(x: 14, y: floor((rect.height - label.frame.height) / 2)))
            view.addSubview(label)
            panel.contentView = view
            hint = panel
        }
        guard let hint else { return }
        let area = screen.visibleFrame.insetBy(dx: 8, dy: 8)
        let x = max(area.minX, min(area.maxX - hint.frame.width, cursor.x - hint.frame.width / 2))
        let y = cursor.y + 38 + hint.frame.height < area.maxY ? cursor.y + 38 : cursor.y - 38 - hint.frame.height
        hint.setFrameOrigin(NSPoint(x: x.rounded(), y: y.rounded()))
        if !hint.isVisible { hint.orderFrontRegardless() }
        shown = hint.isVisible ? target : nil
    }

    func draggingSession(_ session: NSDraggingSession, endedAt point: NSPoint, operation: NSDragOperation) {
        if let escape { NSEvent.removeMonitor(escape); self.escape = nil }
        pendingHint?.invalidate()
        pendingHint = nil
        hint?.orderOut(nil)
        defer { promises.removeAll(); active = nil; shown = nil }
        guard let active, let claim = promises.first?.claim else { return }
        let generation = active.workspace
        guard operation.isEmpty else { commands.reportDrop(.direct, generation: generation); return }
        guard claim.available else { commands.reportDrop(.partial, generation: generation); return }
        let cancelEvent = NSApp.currentEvent.map { $0.type == .keyDown && $0.keyCode == 53 } ?? false
        let cursor = session.draggingLocation
        let id = active.descriptor.id
        let ticket = attempt
        func reject(_ why: DragOutcome) {
            guard claim.closeIfUnclaimed() else { commands.reportDrop(.partial, generation: generation); return }
            commands.reportDrop(why, generation: generation)
            Task { [commands] in await commands.cancel(id, generation: generation) }
        }
        guard !escaped, !cancelEvent, NSEvent.pressedMouseButtons & 1 == 0 else { return reject(.cancelled) }
        guard workspace == generation, descriptor?.id == id, let origin = active.origin else { return reject(.noRelease) }
        let hintNumber = hint?.windowNumber
        guard let primary = NSScreen.screens.first, let shown, RelayTarget.at(cursor, ignoring: hintNumber) == shown
            else { return reject(.unknownTarget) }
        let evidence = DropEvidence(id: id, workspace: generation, origin: origin, shown: shown,
                                    end: RelayTarget.quartz(cursor, primaryHeight: primary.frame.maxY))
        Task {
            let outcome = await evidence.resolve(commands: commands, claim: claim,
                currentTarget: { up in
                    let location = RelayTarget.quartz(up, primaryHeight: primary.frame.maxY)
                    return RelayTarget.at(location, ignoring: hintNumber)
                }) { drop in
                guard attempt == ticket, workspace == generation, descriptor?.id == id else { return .unavailable }
                return unclaimedDrop?(drop, cursor) ?? .unavailable
            }
            guard outcome == .preparing else { return reject(outcome) }
            commands.reportDrop(.preparing, generation: generation)
        }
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
    private var generation: String?
    var unclaimedDrop: UnclaimedDrop?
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
                let reply = try? await commands.readClipboard("native-drag")
                guard let self, !Task.isCancelled else { return }
                self.generation = reply?.generation
                self.incoming = reply.flatMap { try? JSONDecoder().decode(DragDescriptor.self, from: $0.data) }
                self.incomingView?.update(self.incoming, generation: self.generation)
                for (_, view) in self.handoffPanels { view.update(self.incoming, generation: self.generation) }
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
        if previous != neighbor {
            for (_, view) in handoffPanels { view.invalidateDrop() }
            hideHandoff(); shownHandoff = nil; updateEdge(dragging: false)
        }
    }

    private func hideHandoff() {
        for (panel, _) in handoffPanels { panel.orderOut(nil) }
    }

    private func addHandoffPanel() {
        let panel = PetPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        let view = IncomingDragView(commands: commands, automatic: true)
        view.unclaimedDrop = unclaimedDrop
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
            view.update(incoming, generation: generation)
            panel.setFrame(neighbor.appKitStrip(in: screen.visibleFrame, thickness: 34), display: true)
            panel.ignoresMouseEvents = false
            panel.alphaValue = 1
            panel.orderFrontRegardless()
        }
        do {
            _ = try await commands.run("arm-drag", body: ["id": incoming.id], timeout: 1, generation: generation)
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
        view.unclaimedDrop = unclaimedDrop
        let panel = NSPanel(contentRect: view.frame, styleMask: [.titled, .closable, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.contentView = view
        panel.title = mrText("跨屏来件")
        panel.isReleasedWhenClosed = false
        panel.hidesOnDeactivate = false
        panel.center()
        panel.orderFrontRegardless()
        incomingPanel = panel
        incomingView = view
        view.update(incoming, generation: generation)
    }

    func stop() {
        task?.cancel()
        releaseWatch?.invalidate()
        if let monitor { NSEvent.removeMonitor(monitor) }
        updateEdge(dragging: false)
        for (_, view) in handoffPanels { view.invalidateDrop() }
        hideHandoff()
    }
}
