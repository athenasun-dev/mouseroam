// SPDX-License-Identifier: MPL-2.0
import Foundation

enum LocalAccess {
    static let session = UUID().uuidString
}

struct FileTransfer: Decodable, Equatable {
    let id: String
    let direction: String
    let state: String
    let reason: String?
    let recovering: Bool?
    let fileCount: Int?
    let filesCompleted: Int?
    let awaitingShell: Bool?
    let sourceStall: String?

    var pending: Bool {
        ["preparing", "waiting", "sending", "receiving", "placing"].contains(state)
    }

    var menuSummary: String? {
        if pending { return mrText("文件传输中") }
        if state == "completed" { return direction == "incoming" ? mrText("文件已接收") : mrText("文件已送达") }
        if (state == "failed" || state == "interrupted") && reason != "cancelled" { return mrText("文件传输未完成") }
        return nil
    }

    var label: String {
        if state == "failed" && sourceStall != nil { return mrText("读取源文件超时，请确认本机能打开该文件后重试。") }
        if let fileCount, let filesCompleted {
            let result = awaitingShell == true ? mrText("已准备") : mrText("已确认")
            let count = mrText("{0} {1}/{2} 个文件。", result, filesCompleted, fileCount)
            if recovering == true { return mrText("正在恢复传输。{0}", count) }
            switch state {
            case "completed": return direction == "incoming" ? mrText("已保存 {0} 个文件。", fileCount) : mrText("已送达 {0} 个文件。", fileCount)
            case "cancelled", "interrupted": return mrText("传输已取消。{0}", count)
            case "failed": return Self.failure(reason) + count
            case "placing": return mrText("正在等待资源管理器完成保存。{0}", count)
            default: return (state == "preparing" ? mrText("正在准备文件。") : mrText("正在传输。")) + count
            }
        }
        if recovering == true { return mrText("连接中断，正在恢复传输…") }
        switch state {
        case "preparing": return mrText("正在准备文件…")
        case "waiting": return mrText("等待对侧确认…")
        case "sending": return mrText("正在发送到 Windows…")
        case "receiving": return mrText("正在接收 Windows 发来的文件…")
        case "placing": return mrText("正在等待资源管理器完成保存…")
        case "completed": return direction == "incoming" ? mrText("文件已保存。可继续拖入下一个文件。") : mrText("文件已送达 Windows。可继续拖入下一个文件。")
        case "cancelled": return mrText("传输已取消。")
        case "interrupted": return mrText("传输已中断。请检查收件目录。")
        default: return Self.failure(reason)
        }
    }

    static func failure(_ reason: String?) -> String {
        switch reason {
        case "offline": return mrText("对侧设备离线。")
        case "busy": return mrText("已有文件在传输。")
        case "receive-disabled": return mrText("对侧未开启文件接收。")
        case "destination": return mrText("接收目录不可写。")
        case "source": return mrText("无法读取这个文件。")
        default: return mrText("文件未确认送达。请检查连接后重试。")
        }
    }
}

enum AttachmentNotice: String {
    case preparing, ready, failed

    func text(besidePet: Bool) -> String {
        switch self {
        case .preparing: return besidePet ? mrText("正在搬运…") : mrText("正在准备…")
        case .ready: return besidePet ? mrText("搬好啦，再按 {0}", "⌘V") : mrText("再按 {0}", "⌘V")
        case .failed: return besidePet ? mrText("没搬成功，再复制一次吧。") : mrText("请重新复制")
        }
    }
}

struct DesktopStatus: Decodable, Equatable {
    struct PeerTrust: Decodable, Equatable { let peerName: String? }
    struct LayoutState: Decodable, Equatable { let phase: String }
    enum Connection: String, Decodable {
        case starting, waiting, online, disconnected, stopped
    }

    enum Focus: String, Decodable {
        case local, peer
    }

    let connection: Connection
    let focus: Focus?
    let switching: Bool
    let edge: String?
    let typing: Bool?
    let transfer: FileTransfer?
    var locked: Bool? = nil
    var paused: Bool? = nil
    var peerPaused: Bool? = nil
    var layout: LayoutState? = nil
    var trust: PeerTrust? = nil
    var petVisible: Bool? = nil
    var attachmentNotice: String? = nil
    var attachmentNoticeAt: Int64? = nil
    var attachmentRevision: Int? = nil

    var showsPet: Bool {
        connection == .online && focus == .local
    }

    func title(besidePet: Bool) -> String {
        if paused == true && connection != .stopped { return besidePet ? mrText("我先歇会儿。") : mrText("已暂停共享") }
        switch connection {
        case .starting: return mrText("正在读取状态")
        case .waiting: return mrText("等待对端连接")
        case .disconnected: return besidePet ? mrText("暂时联系不上另一台电脑了。") : mrText("设备连接已断开")
        case .stopped: return mrText("后台已离线")
        case .online:
            if peerPaused == true { return mrText("对侧已暂停键鼠共享") }
            if switching { return mrText("正在交接键鼠") }
            if locked == true { return focus == .peer ? mrText("已锁定到 {0}", trust?.peerName ?? mrText("对侧设备")) : mrText("已锁定本机屏幕") }
            switch focus {
            case .local: return mrText("键鼠在本机")
            case .peer: return mrText("键鼠在 {0}", trust?.peerName ?? mrText("对侧设备"))
            case nil: return mrText("当前控制位置不可用")
            }
        }
    }

    static let offline = DesktopStatus(connection: .stopped, focus: nil, switching: false, edge: nil, typing: false, transfer: nil)
}

@MainActor
final class StatusFeed {
    private let url: URL
    private let session: URLSession
    private var task: Task<Void, Never>?

    init(port: UInt16) {
        var components = URLComponents()
        components.scheme = "http"
        components.host = "127.0.0.1"
        components.port = Int(port)
        components.path = "/events"
        url = components.url!

        let config = URLSessionConfiguration.ephemeral
        config.httpAdditionalHeaders = ["X-CrossScreen-Session": LocalAccess.session, "X-CrossScreen-Native": "1"]
        config.timeoutIntervalForRequest = 24
        session = URLSession(configuration: config)
    }

    func start(receive: @escaping (DesktopStatus) -> Void) {
        guard task == nil else { return }
        let url = self.url
        let session = self.session
        task = Task {
            let decoder = JSONDecoder()
            var delay = 1.0
            while !Task.isCancelled {
                do {
                    let (bytes, response) = try await session.bytes(from: url)
                    guard let http = response as? HTTPURLResponse,
                          http.statusCode == 200, http.url == url,
                          http.mimeType == "text/event-stream" else {
                        throw URLError(.badServerResponse)
                    }
                    for try await line in bytes.lines {
                        guard !Task.isCancelled else { return }
                        guard line.hasPrefix("data: "), line.utf8.count <= 2048 else { continue }
                        let status = try decoder.decode(DesktopStatus.self, from: Data(line.dropFirst(6).utf8))
                        delay = 1
                        receive(status)
                    }
                } catch {
                    if Task.isCancelled { return }
                }
                guard !Task.isCancelled else { return }
                receive(.offline)
                try? await Task.sleep(for: .seconds(delay))
                delay = min(5, delay * 2)
            }
        }
    }

    func stop() {
        task?.cancel()
        task = nil
        session.invalidateAndCancel()
    }
}
