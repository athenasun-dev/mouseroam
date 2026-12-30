// SPDX-License-Identifier: MPL-2.0
import AppKit
import Carbon.HIToolbox

// Both the explicit menu command and the keyboard adapter use the same private
// endpoint. Only a successfully received batch may reach the system pasteboard.
private final class AttachmentSession: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

struct AttachmentClient: Sendable {
    let port: UInt16
    let session: String

    private struct Current: Decodable {
        let id: String?
        let enabled: Bool
        let blocked: Bool
        let folder: Bool?
    }

    static func paths(_ data: Data, allowingFolders: Bool = false) throws -> [URL] {
        guard !data.isEmpty, data.count <= 128 * 1024, let raw = String(data: data, encoding: .utf8) else {
            throw URLError(.cannotDecodeContentData)
        }
        let parts = raw.split(separator: "\0", omittingEmptySubsequences: false)
        guard (1...16).contains(parts.count), Set(parts).count == parts.count else { throw URLError(.badServerResponse) }
        let temporary = URL(fileURLWithPath: ProcessInfo.processInfo.environment["TMPDIR"] ?? NSTemporaryDirectory(),
                            isDirectory: true).resolvingSymlinksInPath()
        var directory: URL?
        return try parts.map { part in
            let path = String(part)
            guard path.hasPrefix("/"), !path.hasSuffix("/"), !path.contains("/../"), !path.contains("/./"),
                  !path.contains("//"), !path.hasSuffix("/."), !path.hasSuffix("/.."),
                  let type = try FileManager.default.attributesOfItem(atPath: path)[.type] as? FileAttributeType,
                  type == .typeRegular || (allowingFolders && type == .typeDirectory)
            else { throw URLError(.badServerResponse) }
            let file = URL(fileURLWithPath: path, isDirectory: type == .typeDirectory)
            let task = file.deletingLastPathComponent()
            let cache = task.deletingLastPathComponent()
            guard directory == nil || directory == task,
                  task.lastPathComponent.range(of: "^job-[a-zA-Z0-9]{6}$", options: .regularExpression) != nil,
                  cache.lastPathComponent.range(of: "^mouseroam-attachments-[a-f0-9]{24}$", options: .regularExpression) != nil,
                  cache.deletingLastPathComponent().resolvingSymlinksInPath().path == temporary.path,
                  try FileManager.default.attributesOfItem(atPath: cache.path)[.type] as? FileAttributeType == .typeDirectory,
                  try FileManager.default.attributesOfItem(atPath: task.path)[.type] as? FileAttributeType == .typeDirectory
            else { throw URLError(.badServerResponse) }
            directory = task
            return file
        }
    }

    enum Failure: Error { case limit }
    enum Source: String { case legacy = "paste-attachment-clipboard", clipboard = "relay-clipboard", drag = "relay-drag" }

    func prepare(id: String, generation: String? = nil, source: Source = .legacy) async throws -> [URL] {
        guard id.utf8.count == 32, id.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) })
        else { throw URLError(.badURL) }
        let http = URLSession(configuration: .ephemeral, delegate: AttachmentSession(), delegateQueue: nil)
        defer { http.invalidateAndCancel() }
        func request(_ route: String, paste: Bool) async throws -> Data {
            let address = URL(string: "http://127.0.0.1:\(port)/\(route)")!
            var request = URLRequest(url: address, cachePolicy: .reloadIgnoringLocalCacheData,
                                     timeoutInterval: paste ? (source == .legacy ? 310 : 1800) : 2)
            request.setValue(session, forHTTPHeaderField: "X-CrossScreen-Session")
            request.setValue("1", forHTTPHeaderField: "X-CrossScreen-Native")
            if let generation { request.setValue(generation, forHTTPHeaderField: "X-MR-Generation") }
            if paste {
                request.httpMethod = "POST"
                request.setValue("application/json", forHTTPHeaderField: "Content-Type")
                request.httpBody = try JSONEncoder().encode(["id":id])
            }
            let (response, metadata) = try await http.data(for: request)
            if paste, let reply = metadata as? HTTPURLResponse, reply.url == address, reply.statusCode == 413 {
                throw Failure.limit
            }
            guard let reply = metadata as? HTTPURLResponse, reply.url == address, reply.statusCode == 200,
                  !paste || reply.mimeType == "application/octet-stream",
                  !paste || generation == nil || reply.value(forHTTPHeaderField:"X-MR-Generation") == generation
            else { throw URLError(.badServerResponse) }
            return response
        }
        let files = try Self.paths(await request(source.rawValue, paste: true), allowingFolders: source != .legacy)
        if source != .legacy { return files }
        let current = try JSONDecoder().decode(Current.self, from: await request("native-finder-paste", paste: false))
        guard current.enabled, current.id == id, !current.blocked, current.folder != true else { throw URLError(.cancelled) }
        return files
    }

    // The marker keeps both the menu and the independent adapter from
    // advertising received files as a fresh local copy.
    static func publish(_ files: [URL], on board: NSPasteboard, expecting count: Int) -> Int? {
        guard (1...16).contains(files.count) else { return nil }
        var items: [NSPasteboardItem] = []
        for file in files {
            let item = NSPasteboardItem()
            guard file.isFileURL, item.setString(file.absoluteString, forType: .fileURL),
                  item.setData(Data(), forType: .init("org.nspasteboard.TransientType")) else { return nil }
            items.append(item)
        }
        guard board.changeCount == count else { return nil }
        let owned = board.clearContents()
        guard board.changeCount == owned, board.writeObjects(items), board.changeCount == owned else { return nil }
        return owned
    }
}

// The first shortcut prepares a local file selection. The actual paste is
// always the user's next native shortcut. Never inspect an editor or replay
// input. State changes run on the adapter's main run loop.
final class AttachmentPaste: @unchecked Sendable {
    // In the desktop app the UI owns every batch. A new selection disarms
    // this shortcut but must not cancel an earlier request already dispatched.
    var relayPress: ((String, Int) -> Void)?
    private let client: AttachmentClient
    private let board: NSPasteboard
    private let allowed: () -> Bool
    private let notice: (String) -> Void
    private var id: String?
    private var epoch = 0
    private var preparation: Task<Void, Never>?
    private var displayed: (revision: Int, until: TimeInterval)?
    var isPreparing: Bool { preparation != nil }

    init(client: AttachmentClient, board: NSPasteboard = .general,
         allowed: @escaping () -> Bool = AttachmentPaste.foregroundAllowsPreparation,
         notice: @escaping (String) -> Void) {
        self.client = client
        self.board = board
        self.allowed = allowed
        self.notice = notice
    }

    static func allowsPreparation(_ identifier: String?) -> Bool {
        guard let bundle = identifier?.lowercased(), !bundle.isEmpty else { return true }
        // Finder has its own destination-bound paste. Sensitive and remote
        // apps must keep the original shortcut even with a remote file offer.
        guard !["com.apple.finder","local.mouseroam.desktop","com.apple.loginwindow",
                "com.apple.systempreferences","com.apple.textinputmenuagent"].contains(bundle) else { return false }
        let excluded = ["terminal","iterm","ghostty","wezterm","alacritty","kitty","warp-terminal",
                        "tabby","hyperterm","termius","remote-desktop","remotedesktop","screensharing",
                        "1password","bitwarden","keepass","keychainaccess","passwords"]
        return !excluded.contains { bundle.contains($0) }
    }

    static func foregroundAllowsPreparation() -> Bool {
        guard !IsSecureEventInputEnabled(), let app = NSWorkspace.shared.frontmostApplication,
              app.activationPolicy == .regular else { return false }
        return allowsPreparation(app.bundleIdentifier)
    }

    func update(_ selection: String?) {
        guard selection != id else { return }
        id = selection
        epoch &+= 1
        if let preparation {
            preparation.cancel()
            self.preparation = nil
            notice("changed")
        }
    }

    // Called only for an actual pass-through, never for the swallowed first
    // press, its auto-repeats, or a key-up. Keep the publication for later uses.
    func passedPaste() {
        guard let displayed else { return }
        self.displayed = nil
        if ProcessInfo.processInfo.systemUptime < displayed.until, board.changeCount == displayed.revision {
            notice("dismiss")
        }
    }

    func begin(_ selection: String, clipboard: Int) -> Bool {
        // The Finder poll may still carry a stale ID just after publication.
        guard selection == id else { return false }
        guard board.changeCount == clipboard else {
            if preparation != nil { update(nil) } else { notice("changed") }
            return false
        }
        // Swallow repeated shortcuts while the selected files are still in
        // transit. Don't let an old local clipboard item leak into a new chat.
        if preparation != nil { return true }
        guard allowed() else { notice("excluded"); return false }
        if let relayPress {
            relayPress(selection, clipboard)
            return true
        }
        displayed = nil
        let generation = epoch
        notice("preparing \(clipboard)")
        preparation = Task { @MainActor [weak self] in
            guard let self, self.epoch == generation else { return }
            defer { if self.epoch == generation { self.preparation = nil } }
            guard self.board.changeCount == clipboard else { self.notice("changed"); return }
            do {
                let files = try await self.client.prepare(id: selection)
                guard self.epoch == generation, self.id == selection, !Task.isCancelled else { return }
                guard let written = AttachmentClient.publish(files, on: self.board, expecting: clipboard),
                      self.board.changeCount == written else {
                    self.notice(self.board.changeCount == clipboard ? "failed \(clipboard)" : "changed")
                    return
                }
                self.preparation = nil
                self.update(nil)
                self.displayed = (written, ProcessInfo.processInfo.systemUptime + 5)
                self.notice("ready \(written)")
            } catch {
                guard self.epoch == generation, !Task.isCancelled else { return }
                let replaced = (error as? URLError)?.code == .cancelled || self.board.changeCount != clipboard
                self.notice(replaced ? "changed" : "failed \(clipboard)")
            }
        }
        return true
    }
}
