// SPDX-License-Identifier: MPL-2.0
import AppKit
import ApplicationServices
import Foundation

struct FinderPasteTarget: Equatable, @unchecked Sendable {
    let process: pid_t
    let window: AXUIElement
    let view: AXUIElement
    let directory: URL

    static func == (left: Self, right: Self) -> Bool {
        left.process == right.process && left.directory == right.directory && CFEqual(left.window, right.window)
            && CFEqual(left.view, right.view)
    }
}

enum FinderPasteLocation {
    private static let fileViews = Set(["ListView", "IconView", "ColumnView", "GalleryView"])
    private static let editableRoles = Set(["AXTextField", "AXTextArea", "AXSearchField", "AXComboBox"])

    private static func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
        var value: CFTypeRef?
        return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
    }

    private static func element(_ value: CFTypeRef?) -> AXUIElement? {
        guard let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        return unsafeDowncast(value, to: AXUIElement.self)
    }

    private static func directoryURL(_ value: CFTypeRef?) -> URL? {
        let url = (value as? URL) ?? (value as? String).flatMap { URL(string: $0) }
        guard let url, url.isFileURL, let file = (url as NSURL).filePathURL?.standardizedFileURL,
              let attributes = try? file.resourceValues(forKeys: [.isDirectoryKey, .isPackageKey]),
              attributes.isDirectory == true, attributes.isPackage != true else { return nil }
        return file
    }

    private static func fileView(from focused: AXUIElement) -> AXUIElement? {
        var next: AXUIElement? = focused
        for _ in 0..<7 {
            guard let current = next, let role = attribute(current, kAXRoleAttribute) as? String,
                  !editableRoles.contains(role), role != kAXWindowRole else { return nil }
            if let identifier = attribute(current, kAXIdentifierAttribute) as? String,
               fileViews.contains(identifier) { return current }
            next = element(attribute(current, kAXParentAttribute))
        }
        return nil
    }

    private static func pathBar(above view: AXUIElement) -> AXUIElement? {
        var parent = element(attribute(view, kAXParentAttribute))
        for _ in 0..<4 {
            guard let container = parent, let role = attribute(container, kAXRoleAttribute) as? String,
                  role != kAXWindowRole else { return nil }
            if role == kAXSplitGroupRole,
               let children = attribute(container, kAXChildrenAttribute) as? [AXUIElement] {
                // Finder's path bar is a list next to the file view. Each component has its own file-reference URL.
                for child in children where attribute(child, kAXRoleAttribute) as? String == kAXListRole {
                    guard let components = attribute(child, kAXChildrenAttribute) as? [AXUIElement], !components.isEmpty,
                          components.allSatisfy({ attribute($0, kAXRoleAttribute) as? String == kAXStaticTextRole
                              && attribute($0, kAXURLAttribute) != nil }) else { continue }
                    return child
                }
            }
            parent = element(attribute(container, kAXParentAttribute))
        }
        return nil
    }

    private static func selectionIsEmpty(_ view: AXUIElement) -> Bool {
        if let rows = attribute(view, kAXSelectedRowsAttribute) as? [AXUIElement] { return rows.isEmpty }
        if let items = attribute(view, kAXSelectedChildrenAttribute) as? [AXUIElement] { return items.isEmpty }
        return false
    }

    private static func desktopSurface(_ desktop: AXUIElement, contains focused: AXUIElement) -> Bool {
        var ancestor: AXUIElement? = focused
        for _ in 0..<7 {
            guard let current = ancestor, let role = attribute(current, kAXRoleAttribute) as? String,
                  !editableRoles.contains(role), role != kAXWindowRole else { return false }
            if CFEqual(current, desktop) { return true }
            ancestor = element(attribute(current, kAXParentAttribute))
        }
        return false
    }

    private static func desktopTarget(process: pid_t, finder: AXUIElement, window: AXUIElement?,
                                      focused: AXUIElement?) -> FinderPasteTarget? {
        // Finder exposes its desktop as an AXScrollArea directly under the application,
        // separate from the regular AXWindow entries and their file views.
        let windows = attribute(finder, kAXWindowsAttribute) as? [AXUIElement] ?? []
        let desktops = windows.filter {
            attribute($0, kAXRoleAttribute) as? String == kAXScrollAreaRole
                && element(attribute($0, kAXParentAttribute)).map { CFEqual($0, finder) } == true
        }
        guard desktops.count == 1, let desktop = desktops.first else { return nil }
        let desktopIsKey = window.map { CFEqual($0, desktop) } == true
        let focusInDesktop = focused.map { desktopSurface(desktop, contains: $0) } == true
        guard focusInDesktop || (desktopIsKey && (focused == nil || focused.map { CFEqual($0, finder) } == true))
            else { return nil }
        guard let desktopURL = FileManager.default.urls(for: .desktopDirectory, in: .userDomainMask).first,
              let directory = directoryURL(desktopURL as CFURL) else { return nil }
        return FinderPasteTarget(process: process, window: desktop, view: desktop, directory: directory)
    }

    static func resolve(process: pid_t) -> FinderPasteTarget? {
        guard AXIsProcessTrusted(), NSRunningApplication(processIdentifier: process)?.bundleIdentifier == "com.apple.finder"
            else { return nil }
        let finder = AXUIElementCreateApplication(process)
        AXUIElementSetMessagingTimeout(finder, 0.12)
        let activeWindow = element(attribute(finder, kAXFocusedWindowAttribute))
        let focused = element(attribute(finder, kAXFocusedUIElementAttribute))
        guard let window = activeWindow,
              attribute(window, kAXIdentifierAttribute) as? String == "FinderWindow",
              attribute(window, kAXSubroleAttribute) as? String == kAXStandardWindowSubrole,
              attribute(window, kAXModalAttribute) as? Bool != true,
              let focused,
              let view = fileView(from: focused), let viewWindow = element(attribute(view, kAXWindowAttribute)),
              CFEqual(viewWindow, window) else {
            return desktopTarget(process: process, finder: finder, window: activeWindow, focused: focused)
        }
        if let directory = directoryURL(attribute(window, kAXDocumentAttribute)) {
            return FinderPasteTarget(process: process, window: window, view: view, directory: directory)
        }
        // With a selection, the path bar describes the selected item. Only use it to identify the folder when the selection is empty.
        guard selectionIsEmpty(view), let bar = pathBar(above: view),
              let components = attribute(bar, kAXChildrenAttribute) as? [AXUIElement], let current = components.last,
              let windowTitle = attribute(window, kAXTitleAttribute) as? String,
              attribute(current, kAXValueAttribute) as? String == windowTitle,
              let directory = directoryURL(attribute(current, kAXURLAttribute)) else { return nil }
        return FinderPasteTarget(process: process, window: window, view: view, directory: directory)
    }
}

private final class FinderPasteLocalSession: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

final class FinderFilePaste: @unchecked Sendable {
    enum KeyOrigin: Hashable { case local, peer }

    private struct Selection: Decodable {
        let enabled: Bool
        let id: String?
        let blocked: Bool
        let folder: Bool?
    }

    // Optional so the Finder-only integration fixture has no desktop dependencies.
    var attachmentSelection: ((String?) -> Void)?
    var preparingAttachment: (() -> Bool)?
    var beginAttachment: ((String, Int) -> Bool)?
    private var eligibleAttachment: String?

    private struct Binding {
        let id: String
        let clipboard: Int
        let target: FinderPasteTarget
        let sampledAt: TimeInterval
    }

    private let port: UInt16
    private let board: NSPasteboard
    private let resolverQueue = DispatchQueue(label: "cross-screen.finder-location", qos: .utility)
    private let locate: @Sendable (pid_t) -> FinderPasteTarget?
    private let foreground: () -> pid_t?
    private let http = URLSession(configuration: .ephemeral, delegate: FinderPasteLocalSession(), delegateQueue: nil)
    private var timer: Timer?
    private var inFlight = false
    private var online = false
    private var generation = 0
    private var lastClipboard: Int?
    private var lastSelection: String?
    private var eligibleClipboard: Int?
    private var clipboardEnabled = false
    private var binding: Binding?
    private var pasting = false
    private var swallowed: Set<KeyOrigin> = []

    init(port: UInt16, board: NSPasteboard = .general,
         locate: @escaping @Sendable (pid_t) -> FinderPasteTarget? = { FinderPasteLocation.resolve(process: $0) },
         foreground: @escaping () -> pid_t? = {
             guard let app = NSWorkspace.shared.frontmostApplication, app.bundleIdentifier == "com.apple.finder" else { return nil }
             return app.processIdentifier
         }) {
        self.port = port
        self.board = board
        self.locate = locate
        self.foreground = foreground
    }

    deinit { http.invalidateAndCancel() }

    func setOnline(_ ready: Bool) {
        guard online != ready else { return }
        online = ready
        generation += 1
        clipboardEnabled = false
        inFlight = false
        binding = nil
        lastClipboard = ready ? board.changeCount : nil
        lastSelection = nil
        eligibleClipboard = nil
        eligibleAttachment = nil
        attachmentSelection?(nil)
        timer?.invalidate()
        timer = nil
        guard ready else { swallowed.removeAll(); pasting = false; return }
        let timer = Timer(timeInterval: 0.16, repeats: true) { [weak self] _ in self?.refresh() }
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
        refresh()
    }

    private func request(_ route: String, body: Data? = nil) -> URLRequest {
        var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/\(route)")!, timeoutInterval: body == nil ? 1 : 310)
        request.setValue(ProcessInfo.processInfo.environment["CROSSSCREEN_APP_SESSION"], forHTTPHeaderField: "X-CrossScreen-Session")
        request.setValue("1", forHTTPHeaderField: "X-CrossScreen-Native")
        if let body {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = body
        }
        return request
    }

    private func refresh() {
        guard online, !inFlight else { return }
        inFlight = true
        let request = request("native-finder-paste")
        let epoch = generation
        http.dataTask(with: request) { [weak self] data, response, _ in
            let reply = response as? HTTPURLResponse
            let selection = reply?.statusCode == 200 && reply?.url == request.url
                ? data.flatMap { try? JSONDecoder().decode(Selection.self, from: $0) } : nil
            DispatchQueue.main.async { self?.received(selection, epoch: epoch) }
        }.resume()
    }

    private func received(_ selection: Selection?, epoch: Int) {
        guard epoch == generation, online else { return }
        clipboardEnabled = selection?.enabled == true
        guard let selection, selection.enabled else {
            binding = nil
            eligibleAttachment = nil
            attachmentSelection?(nil)
            if selection != nil { lastSelection = nil; lastClipboard = nil; eligibleClipboard = nil }
            inFlight = false
            return
        }
        let count = board.changeCount
        let previous = lastClipboard
        lastClipboard = count
        if selection.id != lastSelection {
            eligibleClipboard = selection.id != nil && (previous == nil || previous == count) ? count : nil
        }
        lastSelection = selection.id
        if eligibleClipboard != count || selection.blocked { eligibleClipboard = nil }
        eligibleAttachment = eligibleClipboard == count && selection.folder != true ? selection.id : nil
        attachmentSelection?(eligibleAttachment)
        guard !pasting, let id = selection.id, eligibleClipboard == count, let process = foreground() else {
            binding = nil
            inFlight = false
            return
        }
        resolverQueue.async { [weak self, locate] in
            let target = locate(process)
            DispatchQueue.main.async {
                guard let self, self.generation == epoch else { return }
                self.inFlight = false
                self.binding = target.map {
                    Binding(id: id, clipboard: count, target: $0, sampledAt: ProcessInfo.processInfo.systemUptime)
                }
            }
        }
    }

    func peerCopyFlags(_ flags: CGEventFlags) -> CGEventFlags {
        let modifiers = flags.intersection([.maskCommand, .maskControl, .maskAlternate, .maskShift])
        guard clipboardEnabled, modifiers == .maskControl, foreground() != nil else { return flags }
        return flags.subtracting(.maskControl).union(.maskCommand)
    }

    func handlesPasteKey(down: Bool, flags: CGEventFlags, origin: KeyOrigin, allow: Bool) -> Bool {
        if !down { return swallowed.remove(origin) != nil }
        if swallowed.contains(origin) { return true }
        let modifiers = flags.intersection([.maskCommand, .maskControl, .maskAlternate, .maskShift])
        guard allow, online, !pasting,
              modifiers == .maskCommand || (origin == .peer && modifiers == .maskControl) else { return false }
        if let id = eligibleAttachment, let count = eligibleClipboard {
            // A repeat while waiting must not start a second transfer, even
            // if the user just switched from a chat to a Finder window.
            let busy = preparingAttachment?() == true && board.changeCount == count
            if busy || (foreground() == nil && beginAttachment?(id, count) == true) {
                swallowed.insert(origin)
                return true
            }
        }
        guard let binding, ProcessInfo.processInfo.systemUptime - binding.sampledAt < 0.40,
              board.changeCount == binding.clipboard, foreground() == binding.target.process else { return false }
        swallowed.insert(origin)
        pasting = true
        self.binding = nil
        let epoch = generation
        resolverQueue.async { [weak self, locate] in
            let current = locate(binding.target.process)
            DispatchQueue.main.async { self?.commit(binding, current: current, epoch: epoch) }
        }
        return true
    }

    func pasteHistorical(_ id: String, in process: pid_t) {
        guard online, !pasting, clipboardEnabled, foreground() == process else { return }
        let epoch = generation
        let count = board.changeCount
        pasting = true
        resolverQueue.async { [weak self, locate] in
            let target = locate(process)
            DispatchQueue.main.async {
                guard let self, self.generation == epoch else { return }
                guard let target else { self.pasting = false; return }
                let binding = Binding(id: id, clipboard: count, target: target, sampledAt: ProcessInfo.processInfo.systemUptime)
                self.commit(binding, current: target, epoch: epoch, historical: true)
            }
        }
    }

    private func commit(_ binding: Binding, current: FinderPasteTarget?, epoch: Int, historical: Bool = false) {
        guard epoch == generation else { return }
        guard online, (historical || lastSelection == binding.id), board.changeCount == binding.clipboard,
              foreground() == binding.target.process, binding.target == current,
              let body = try? JSONEncoder().encode(["id": binding.id, "directory": binding.target.directory.path]) else {
            pasting = false
            report("Finder 的保存位置或剪贴板已变化，请重新粘贴")
            return
        }
        let request = request("paste-file-clipboard", body: body)
        http.dataTask(with: request) { [weak self] _, response, _ in
            let reply = response as? HTTPURLResponse
            DispatchQueue.main.async {
                guard let self, self.generation == epoch else { return }
                self.pasting = false
                if reply?.statusCode != 202 { report("Finder 粘贴未保存，详情见状态页") }
            }
        }.resume()
    }
}
