// SPDX-License-Identifier: MPL-2.0
import AppKit

final class LocalCommandSession: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

@MainActor
final class FeedingView: NSVisualEffectView {
    private let title = NSTextField(labelWithString: mrText("向 Windows 发送文件"))
    private let hint = NSTextField(wrappingLabelWithString: mrText("将文件拖到这里，最多 16 个。"))
    private let chooseButton = NSButton(title: mrText("选择文件…"), target: nil, action: nil)
    private let cancelButton = NSButton(title: mrText("取消传输"), target: nil, action: nil)
    private var status = DesktopStatus.offline
    private var feedback: String?
    private var highlighted = false
    private var submitting = false
    private let port: UInt16
    private let localCommands = URLSession(configuration: .ephemeral, delegate: LocalCommandSession(), delegateQueue: nil)

    init(port: UInt16) {
        self.port = port
        super.init(frame: NSRect(x: 0, y: 0, width: 305, height: 170))
        material = .popover
        blendingMode = .behindWindow
        state = .active
        wantsLayer = true
        layer?.cornerRadius = 12
        layer?.borderWidth = 1
        layer?.masksToBounds = true

        title.font = .systemFont(ofSize: 16, weight: .semibold)
        hint.font = .systemFont(ofSize: 13)
        hint.textColor = .secondaryLabelColor
        cancelButton.target = self
        cancelButton.action = #selector(cancelTransfer)
        cancelButton.bezelStyle = .rounded
        cancelButton.alignment = .left
        cancelButton.isHidden = true
        chooseButton.target = self
        chooseButton.action = #selector(pickFile)
        chooseButton.bezelStyle = .rounded
        let actions = NSStackView(views: [chooseButton, cancelButton])
        let views = NSStackView(views: [title, hint, actions])
        views.orientation = .vertical
        views.alignment = .leading
        views.spacing = 9
        views.translatesAutoresizingMaskIntoConstraints = false
        addSubview(views)
        NSLayoutConstraint.activate([
            views.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 19),
            views.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -19),
            views.topAnchor.constraint(equalTo: topAnchor, constant: 19),
        ])
        registerForDraggedTypes([.fileURL])
        refresh()
    }

    required init?(coder: NSCoder) { nil }

    deinit { localCommands.invalidateAndCancel() }

    func update(_ status: DesktopStatus) {
        if self.status.transfer != status.transfer || (status.connection == .online && self.status.connection != .online) {
            feedback = nil
        }
        self.status = status
        refresh()
    }

    func resetFeedback() {
        feedback = nil
        refresh()
    }

    private var acceptsDrop: Bool {
        status.connection == .online && status.transfer?.pending != true && !submitting
    }

    private func selectedFiles(from sender: NSDraggingInfo) -> [URL]? {
        guard acceptsDrop else { return nil }
        let options: [NSPasteboard.ReadingOptionKey: Any] = [.urlReadingFileURLsOnly: true]
        let files = sender.draggingPasteboard.readObjects(forClasses: [NSURL.self], options: options) as? [URL]
        guard let files, (1...16).contains(files.count) else { return nil }
        return files
    }

    private func hover(_ sender: NSDraggingInfo) -> NSDragOperation {
        highlighted = selectedFiles(from: sender) != nil
        refresh()
        return highlighted ? .copy : []
    }

    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation { hover(sender) }
    override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation { hover(sender) }
    override func draggingExited(_ sender: NSDraggingInfo?) {
        highlighted = false
        refresh()
    }

    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        guard let files = selectedFiles(from: sender) else {
            highlighted = false
            refresh()
            return false
        }
        highlighted = false
        submit(files)
        return true
    }

    @objc private func pickFile() {
        guard acceptsDrop, let window else { return }
        let picker = NSOpenPanel()
        picker.title = mrText("选择要发送的文件")
        picker.canChooseDirectories = false
        picker.allowsMultipleSelection = true
        picker.beginSheetModal(for: window) { [weak self] response in
            guard response == .OK, let self, self.acceptsDrop else { return }
            self.submit(picker.urls)
        }
    }

    private func submit(_ files: [URL]) {
        guard (1...16).contains(files.count) else {
            feedback = mrText("一次最多可发送 16 个文件。")
            refresh()
            return
        }
        feedback = nil
        submitting = true
        refresh()
        Task { await command("send-file", body: ["paths": files.map(\.path)]) }
    }

    @objc private func cancelTransfer() {
        guard let job = status.transfer, job.pending, !submitting else { return }
        submitting = true
        refresh()
        Task { await command("cancel-file", body: ["id": job.id]) }
    }

    private func command<Body: Encodable>(_ route: String, body: Body) async {
        defer { submitting = false; refresh() }
        guard let endpoint = URL(string: "http://127.0.0.1:\(port)/\(route)") else { return }
        var request = URLRequest(url: endpoint, timeoutInterval: 5)
        request.setValue(LocalAccess.session, forHTTPHeaderField: "X-CrossScreen-Session")
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("1", forHTTPHeaderField: "X-CrossScreen-Native")
        do {
            request.httpBody = try JSONEncoder().encode(body)
            let (data, response) = try await localCommands.data(for: request)
            guard (response as? HTTPURLResponse)?.statusCode == 202 else {
                let payload = try? JSONDecoder().decode([String: String].self, from: data)
                feedback = FileTransfer.failure(payload?["reason"])
                return
            }
        } catch {
            feedback = mrText("无法连接本机后台。")
        }
    }

    private func refresh() {
        layer?.borderColor = (highlighted ? NSColor.controlAccentColor : NSColor.separatorColor).cgColor
        if highlighted { hint.stringValue = mrText("松手发送到 Windows") }
        else if let feedback { hint.stringValue = feedback }
        else if submitting { hint.stringValue = mrText("正在提交…") }
        else if let job = status.transfer { hint.stringValue = job.label }
        else { hint.stringValue = status.connection == .online ? mrText("将文件拖到这里，最多 16 个。") : mrText("Windows 离线，连接后可发送。") }
        cancelButton.isHidden = status.transfer?.pending != true
        cancelButton.isEnabled = !submitting
        chooseButton.isEnabled = acceptsDrop
    }
}
