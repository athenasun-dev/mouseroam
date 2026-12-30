// SPDX-License-Identifier: MPL-2.0
import AppKit
import QuartzCore

final class PetPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

// The transparent panel is independent of pet visibility and cannot receive focus.
private final class AttachmentBubble: NSView {
    let label: NSTextField
    let widthLimit: CGFloat
    private let tail: CGFloat = 9
    private var above = true
    private var tip: CGFloat = 0

    init(widthLimit: CGFloat, text: String) {
        self.widthLimit = widthLimit
        label = NSTextField(wrappingLabelWithString: text)
        let font = NSFont.systemFont(ofSize: 13, weight: .medium)
        label.font = font
        label.alignment = .center
        label.textColor = .white
        // Account for the text cell's own insets so the shortcut stays with
        // a short sentence. Balance the lines for longer translations.
        let idealWidth = ceil(label.cell?.cellSize.width ?? 320) + 32
        let available = min(widthLimit, 360)
        let width = idealWidth <= available ? idealWidth : min(available, max(256, ceil(idealWidth * 0.64)))
        let area = NSRect(x: 0, y: 0, width: width-28, height: 240)
        let height = ceil(label.cell?.cellSize(forBounds: area).height ?? 20)+18+tail
        super.init(frame: NSRect(x: 0, y: 0, width: width, height: height))
        addSubview(label)
    }
    required init?(coder: NSCoder) { nil }

    func place(above: Bool, tip: CGFloat) {
        let tip = min(max(22,tip),bounds.width-22)
        guard self.above != above || self.tip != tip else { return }
        self.above = above
        self.tip = tip
        label.frame = NSRect(x: 14, y: (above ? tail : 0)+9, width: bounds.width-28, height: bounds.height-tail-18)
        needsDisplay = true
    }
    override func draw(_ dirtyRect: NSRect) {
        let body = NSRect(x: 0, y: above ? tail : 0, width: bounds.width, height: bounds.height-tail)
        NSColor(srgbRed: 0.17, green: 0.18, blue: 0.34, alpha: 1).setFill()
        NSBezierPath(roundedRect: body, xRadius: 13, yRadius: 13).fill()
        let path = NSBezierPath()
        let y = above ? body.minY+1 : body.maxY-1
        path.move(to: NSPoint(x: tip-9,y: y))
        path.line(to: NSPoint(x: tip,y: above ? 0 : bounds.height))
        path.line(to: NSPoint(x: tip+8,y: y))
        path.close()
        path.fill()
    }
}

@MainActor
private final class PetHandleView: NSView {
    var beginDrag: (() -> Void)?
    var updateDrag: (() -> Void)?
    var endDrag: (() -> Void)?
    var clicked: (() -> Void)?
    private var moved = false

    override var mouseDownCanMoveWindow: Bool { false }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func resetCursorRects() { addCursorRect(bounds, cursor: .openHand) }
    override func mouseDown(with event: NSEvent) { moved = false; beginDrag?() }
    override func mouseDragged(with event: NSEvent) { moved = true; updateDrag?() }
    override func mouseUp(with event: NSEvent) { endDrag?(); if !moved { clicked?() } }

    override func draw(_ dirtyRect: NSRect) {
        let pill = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: 7, yRadius: 7)
        NSColor.windowBackgroundColor.withAlphaComponent(0.96).setFill()
        pill.fill()
        NSColor.separatorColor.setStroke()
        pill.stroke()
        NSColor.secondaryLabelColor.setFill()
        for offset in [-5.0, 0.0, 5.0] {
            NSBezierPath(ovalIn: NSRect(x: bounds.midX + offset - 1, y: bounds.midY - 1, width: 2, height: 2)).fill()
        }
    }
}

final class PetView: NSView {
    override var isFlipped: Bool { true }
    var sprite: NSImage? { didSet { needsDisplay = true } }

    private let outline = NSColor(srgbRed: 0.46, green: 0.57, blue: 0.75, alpha: 1)
    private let coat = NSColor(srgbRed: 0.94, green: 0.97, blue: 1, alpha: 1)
    private let ink = NSColor(srgbRed: 0.12, green: 0.23, blue: 0.41, alpha: 1)

    override func draw(_ dirtyRect: NSRect) {
        if let sprite {
            sprite.draw(in: bounds, from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
            return
        }
        NSGraphicsContext.saveGraphicsState()
        let transform = AffineTransform(scaleByX: bounds.width / 78, byY: bounds.height / 72)
        (transform as NSAffineTransform).concat()
        let shadow = NSShadow()
        shadow.shadowColor = ink.withAlphaComponent(0.25)
        shadow.shadowBlurRadius = 9
        shadow.shadowOffset = NSSize(width: 0, height: -3)
        shadow.set()

        let pet = NSBezierPath()
        pet.move(to: NSPoint(x: 15, y: 39))
        pet.curve(to: NSPoint(x: 22, y: 25), controlPoint1: NSPoint(x: 15, y: 33), controlPoint2: NSPoint(x: 18, y: 28))
        pet.curve(to: NSPoint(x: 33, y: 20), controlPoint1: NSPoint(x: 17, y: 6), controlPoint2: NSPoint(x: 30, y: 4))
        pet.curve(to: NSPoint(x: 44, y: 20), controlPoint1: NSPoint(x: 37, y: 19), controlPoint2: NSPoint(x: 41, y: 19))
        pet.curve(to: NSPoint(x: 55, y: 25), controlPoint1: NSPoint(x: 47, y: 4), controlPoint2: NSPoint(x: 60, y: 6))
        pet.curve(to: NSPoint(x: 62, y: 40), controlPoint1: NSPoint(x: 60, y: 29), controlPoint2: NSPoint(x: 63, y: 34))
        pet.curve(to: NSPoint(x: 39, y: 58), controlPoint1: NSPoint(x: 62, y: 54), controlPoint2: NSPoint(x: 52, y: 59))
        pet.curve(to: NSPoint(x: 15, y: 39), controlPoint1: NSPoint(x: 25, y: 59), controlPoint2: NSPoint(x: 15, y: 54))
        pet.close()
        coat.setFill()
        pet.fill()
        NSGraphicsContext.restoreGraphicsState()

        outline.setStroke()
        pet.lineWidth = 0.75
        pet.stroke()

        ink.setFill()
        NSBezierPath(ovalIn: NSRect(x: 27, y: 38, width: 5, height: 3.5)).fill()
        NSBezierPath(ovalIn: NSRect(x: 46, y: 38, width: 5, height: 3.5)).fill()
        outline.setFill()
        NSBezierPath(ovalIn: NSRect(x: 37, y: 42, width: 4, height: 2.5)).fill()
    }
}

@MainActor
final class PetApplication: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private let port: UInt16
    private let diagnostics: Bool
    private let showFeeding: Bool
    private let nativeDragPreview: Bool
    private let showIncomingDrag: Bool
    private let feed: StatusFeed
    private let commands: LocalFileCommands
    private let desktopWindow: DesktopWindow?
    private var panel: PetPanel?
    private var attachmentPanel: PetPanel?
    private struct AttachmentHint {
        let state: AttachmentNotice
        let until: TimeInterval
        let revision: Int
        let noticeAt: Int64?
        var pointer: NSPoint
        var besidePet = false
        var appeared = false
    }
    private var attachmentHint: AttachmentHint?
    private var lastHintAt: Int64 = 0
    private var lastDisplayAt: Int64 = 0
    private var pasteMonitor: Any?
    private let prepareItem = NSMenuItem(title: mrText("准备聊天附件"), action: #selector(prepareAttachment), keyEquivalent: "")
    private var spriteTask: Task<Void, Never>?
    private var spriteVisible: Bool?
    private var ringOnly = false
    private var spriteGeneration: UInt = 0
    private var spriteDeadline: TimeInterval?
    private var departureDeadline: TimeInterval?
    private let spriteLifetime: TimeInterval = 0.75
    private var petScale: CGFloat = 1
    private var feedingPanel: NSPanel?
    private var feedingView: FeedingView?
    private var edgeDrag: EdgeDragController?
    private var fileClipboard: FileClipboard?
    private lazy var pasteProgress = PasteProgressBubble(commands: commands)
    private lazy var relay = FileRelay(port: port)
    private lazy var relayBubble = FileRelayBubble(relay)
    private let relayItem = NSMenuItem(title: mrText("文件接力"), action: #selector(showRelay), keyEquivalent: "")
    private var historyPoll: Task<Void, Never>?
    private var historyObserver: NSObjectProtocol?
    private var lastExternalApp: NSRunningApplication?
    private var historyTarget: NSRunningApplication?
    private var historyPanel: HistoryPanel?
    private var historyFocus: AXUIElement?
    private var historyTicket: UInt32 = 0
    private var statusItem: NSStatusItem?
    private var menuLanguageChanged = false
    private let cancelLoginItem = NSMenuItem(title: "", action: #selector(cancelLogin), keyEquivalent: "")
    private var statusBesidePet = false
    private let menuState = NSMenuItem(title: mrText("正在读取状态"), action: nil, keyEquivalent: "")
    private let transferItem = NSMenuItem(title: mrText("文件传输"), action: #selector(openTransfers), keyEquivalent: "")
    private let pauseItem = NSMenuItem(title: mrText("暂停键鼠共享"), action: #selector(toggleInputPause), keyEquivalent: "")
    private let returnItem = NSMenuItem(title: mrText("回到主控"), action: #selector(returnInput), keyEquivalent: "")
    private let visibilityItem = NSMenuItem(title: mrText("隐藏桌宠"), action: #selector(togglePet), keyEquivalent: "")
    private let clipboardItem = NSMenuItem(title: mrText("同步文件剪贴板"), action: #selector(toggleFileClipboard), keyEquivalent: "")
    private let textClipboardItem = NSMenuItem(title: mrText("同步文本剪贴板"), action: #selector(toggleTextClipboard), keyEquivalent: "")
    private let imageClipboardItem = NSMenuItem(title: mrText("同步截图剪贴板"), action: #selector(toggleImageClipboard), keyEquivalent: "")
    private let pasteItem = NSMenuItem(title: mrText("粘贴对侧文件到…"), action: #selector(pasteFileClipboard), keyEquivalent: "")
    private let leftItem = NSMenuItem(title: mrText("左下角"), action: #selector(placeLeft), keyEquivalent: "")
    private let rightItem = NSMenuItem(title: mrText("右下角"), action: #selector(placeRight), keyEquivalent: "")
    private var status = DesktopStatus.offline
    private let inputActivity = InputSessionActivity()
    private var handlePanel: PetPanel?
    private var dragOffset: NSPoint?
    private var lastDragPoint: NSPoint?
    private var dragSwing = NSPoint.zero
    private var customPosition: NSPoint?
    private var dimmed = false
    private var activityTimer: Timer?
    private var hidden = UserDefaults.standard.bool(forKey: "petHidden")
    private var checkedLegacyVisibility = false
    private var onLeft = UserDefaults.standard.bool(forKey: "petOnLeft")

    init(port: UInt16, diagnostics: Bool, showFeeding: Bool, nativeDragPreview: Bool, showIncomingDrag: Bool,
         desktopWindow: DesktopWindow? = nil) {
        self.port = port
        self.diagnostics = diagnostics
        self.showFeeding = showFeeding
        self.nativeDragPreview = nativeDragPreview
        self.showIncomingDrag = showIncomingDrag
        self.desktopWindow = desktopWindow
        feed = StatusFeed(port: port)
        commands = LocalFileCommands(port: port)
    }

    private var launchReady = false

    private func prepareDesktopLaunch() -> Bool {
        guard Bundle.main.bundleIdentifier == "local.mouseroam.desktop" else { return !startedAtLogin }
        let bundle = Bundle.main.bundleURL
        let readOnly = try? bundle.resourceValues(forKeys: [.volumeIsReadOnlyKey]).volumeIsReadOnly
        let other = ["local.mouseroam.desktop", "local.crossscreen.desktop"].contains { identifier in
            NSRunningApplication.runningApplications(withBundleIdentifier: identifier)
                .contains { !$0.isTerminated && $0.processIdentifier != getpid() }
        }
        let launch = LoginItem.prepareLaunch(automatic: startedAtLogin, bundle: bundle.path,
            home: FileManager.default.homeDirectoryForCurrentUser.path, readOnly: readOnly == true,
            anotherRunning: other, item: desktopWindow == nil ? nil : LoginItem.current())
        let message: String
        switch launch {
        case .proceed:
            if desktopWindow != nil { return true }
            message = mrText("请确认 MouseRoam 安装完整。")
        case .silentExit: return false
        case .installFirst: message = mrText("请将 MouseRoam 拖到“应用程序”文件夹，再从那里打开。")
        case .alreadyOpen: message = mrText("另一个 MouseRoam 正在运行。请先从菜单栏退出，再打开这个版本。")
        case .checkLocation: message = mrText("自动启动仍指向旧版本。请在“常规设置”中检查启动项。")
        case .checkStatus: message = mrText("无法确认开机自动启动状态。请重试。")
        }
        let alert = NSAlert()
        alert.messageText = "MouseRoam"
        alert.informativeText = message
        NSApp.activate(ignoringOtherApps: true)
        alert.runModal()
        return launch == .checkLocation || launch == .checkStatus
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Ownership and upgrade checks must finish before asking for access,
        // touching the clipboard, launching the host or starting a second UI.
        guard prepareDesktopLaunch() else {
            NSApp.terminate(nil)
            return
        }
        launchReady = true
        makePanel()
        spriteTask = Task { [weak self] in await self?.pollSprite() }
        if nativeDragPreview { edgeDrag = EdgeDragController(port: port) }
        edgeDrag?.unclaimedDrop = { [weak self] drop, point in
            self?.relay.offer(drop, at: point) ?? .unavailable
        }
        fileClipboard = FileClipboard(port: port) { [weak self] enabled, available, textEnabled, imageEnabled in
            self?.clipboardItem.state = enabled ? .on : .off
            self?.pasteItem.isEnabled = available
            self?.prepareItem.isEnabled = self?.fileClipboard?.canPrepare == true
            self?.textClipboardItem.state = textEnabled ? .on : .off
            self?.imageClipboardItem.state = imageEnabled ? .on : .off
        }
        fileClipboard?.attachmentNotice = { [weak self] value in self?.showAttachmentNotice(value) }
        fileClipboard?.attachmentHintLocation = { [weak self] in self?.hintLocation ?? "missed" }
        fileClipboard?.relay = { [weak self] id, name, count, folder, sequence, generation in
            let press = FileRelay.Press(id: id, sequence: sequence, name: name, count: count, folder: folder, size: nil)
            self?.relay.begin(press, at: NSEvent.mouseLocation, generation: generation)
        }
        relay.overLimit = { [weak self] in self?.showAttachmentNotice("attachment-limit") }
        relay.published = { [weak self] revision, generation in
            self?.fileClipboard?.relayPublished(revision, generation: generation)
        }
        noteForegroundApplication()
        historyObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
        ) { [weak self] _ in MainActor.assumeIsolated { self?.noteForegroundApplication() } }
        historyPoll = Task { [weak self] in
            while !Task.isCancelled {
                await self?.pollClipboardHistory()
                try? await Task.sleep(for: .milliseconds(250))
            }
        }
        makeMenu()
        refresh()
        feed.start { [weak self] snapshot, generation in
            guard let self else { return }
            self.pasteProgress.receive(snapshot.pasteTasks ?? [], generation: generation, stopped: snapshot.connection == .stopped)
            var status = snapshot
            status.pasteTasks = nil
            defer {
                if self.attachmentHint?.state.isDisplay == true &&
                    (status.inputNotice == nil || status.focus == .peer || status.paused == true || status.peerPaused == true) {
                    self.clearAttachmentHint()
                }
                if let notice = status.attachmentNotice {
                    self.showAttachmentNotice(notice, at: status.attachmentNoticeAt, revision: status.attachmentRevision)
                } else if let value = status.inputNotice, let at = status.inputNoticeAt,
                          at > self.lastDisplayAt, let state = AttachmentNotice(rawValue: value), state.isDisplay {
                    self.lastDisplayAt = at
                    let remaining = min(3.5, 3.5 - (Date().timeIntervalSince1970 - Double(at)/1000))
                    if remaining > 0, status.focus != .peer, self.attachmentHint?.state.isDisplay != false {
                        self.attachmentHint = AttachmentHint(state: state, until: ProcessInfo.processInfo.systemUptime + remaining,
                            revision: 0, noticeAt: at, pointer: NSEvent.mouseLocation)
                        self.updateAttachmentHint()
                    }
                }
            }
            guard self.status != status else { return }
            if self.status.connection != status.connection || self.status.paused != status.paused ||
                self.status.peerPaused != status.peerPaused {
                self.reloadLanguage()
            }
            self.inputActivity.update(online: status.connection == .online,
                                      paused: status.paused == true, peerPaused: status.peerPaused == true)
            let arrivingEdge = self.status.connection == .online && self.status.focus == .peer && status.showsPet ? status.edge : nil
            if self.status.connection != status.connection || self.status.focus != status.focus ||
                self.status.petVisible != status.petVisible {
                self.spriteGeneration &+= 1
            }
            if status.connection == .online && status.focus == .peer {
                if self.departureDeadline == nil {
                    // Match the maximum outgoing pose in pet-state.mjs.
                    let duration = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion ? 0.0 : 0.56
                    self.departureDeadline = ProcessInfo.processInfo.systemUptime + duration
                }
            } else {
                self.departureDeadline = nil
            }
            self.status = status
            if let visible = status.petVisible {
                self.hidden = !visible
                if !visible { self.clearSprite() }
            } else if self.hidden && !self.checkedLegacyVisibility && status.connection != .stopped {
                self.checkedLegacyVisibility = true
                self.savePetVisibility(false, initialize: true)
            }
            self.refresh(arrivingEdge: arrivingEdge)
        }
        let timer = Timer(timeInterval: 0.04, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.expireSprite()
                self?.samplePointer()
                self?.updateAttachmentHint()
                self?.updateRelay()
            }
        }
        RunLoop.main.add(timer, forMode: .common)
        activityTimer = timer
        NotificationCenter.default.addObserver(self, selector: #selector(screenChanged),
            name: NSApplication.didChangeScreenParametersNotification, object: nil)
        if showFeeding { openFeedingPanel() }
        if showIncomingDrag { openIncomingDrag() }
        if startedAtLogin { desktopWindow?.startAtLogin() }
        else { desktopWindow?.show() }
    }

    func applicationWillTerminate(_ notification: Notification) {
        inputActivity.stop()
        desktopWindow?.close()
        activityTimer?.invalidate()
        clearAttachmentHint()
        feed.stop()
        spriteTask?.cancel()
        edgeDrag?.stop()
        fileClipboard?.stop()
        relay.setOnline(false)
        historyPanel?.dismiss()
        historyPoll?.cancel()
        if let historyObserver { NSWorkspace.shared.notificationCenter.removeObserver(historyObserver) }
        NotificationCenter.default.removeObserver(self)
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        guard launchReady else { return false }
        if let desktopWindow {
            desktopWindow.show()
            return false
        }
        return true
    }

    private func makePanel() {
        let rect = NSRect(x: 0, y: 0, width: 130, height: 120)
        let panel = PetPanel(contentRect: rect, styleMask: [.borderless, .nonactivatingPanel],
                             backing: .buffered, defer: false)
        panel.title = mrText("MouseRoam桌宠")
        let pet = PetView(frame: rect)
        pet.wantsLayer = true
        panel.contentView = pet
        panel.backgroundColor = .clear
        panel.isOpaque = false
        panel.hasShadow = false
        panel.hidesOnDeactivate = false
        panel.ignoresMouseEvents = true
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenNone, .ignoresCycle]
        self.panel = panel

        let handleRect = NSRect(x: 0, y: 0, width: 34, height: 14)
        let handle = PetPanel(contentRect: handleRect, styleMask: [.borderless, .nonactivatingPanel],
                              backing: .buffered, defer: false)
        let grip = PetHandleView(frame: handleRect)
        grip.setAccessibilityLabel(mrText("拖动桌宠"))
        grip.beginDrag = { [weak self] in self?.beginPetDrag() }
        grip.updateDrag = { [weak self] in self?.samplePointer() }
        grip.endDrag = { [weak self] in self?.endPetDrag() }
        grip.clicked = { [weak self] in self?.showRelay() }
        handle.contentView = grip
        handle.backgroundColor = .clear
        handle.isOpaque = false
        handle.hasShadow = false
        handle.hidesOnDeactivate = false
        handle.level = .floating
        handle.collectionBehavior = panel.collectionBehavior
        handlePanel = handle
    }

    private func makeMenu() {
        let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        let image = NSApp.applicationIconImage.copy() as? NSImage
        image?.size = NSSize(width: 19, height: 19)
        image?.accessibilityDescription = "MouseRoam"
        statusItem.button?.image = image

        let menu = NSMenu()
        menu.autoenablesItems = false
        pasteItem.isEnabled = false
        prepareItem.isEnabled = false
        menu.delegate = self
        populate(menu)
        statusItem.menu = menu
        self.statusItem = statusItem
    }

    // Read preferences at notice and connection boundaries, never from the
    // frame timer. Rebuild the static items only when the menu next opens.
    @discardableResult
    private func reloadLanguage() -> Bool {
        guard NativeLanguage.reload() else { return false }
        menuLanguageChanged = true
        return true
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        reloadLanguage()
        relayItem.title = mrText("文件接力") + " · " + String(relay.batches.count)
        relayItem.isEnabled = !relay.batches.isEmpty
        // Users should be able to opt out even if they decline input access.
        cancelLoginItem.isHidden = true
        if desktopWindow?.needsLoginFallback == true, let item = LoginItem.current() {
            cancelLoginItem.isHidden = ![LoginItem.State.on, .approval, .stale].contains(item.request("login-get"))
        }
        guard menuLanguageChanged else {
            updateStatusLabels(onlyIfMoved: true)
            return
        }
        menuLanguageChanged = false
        menu.items.forEach { $0.submenu?.removeAllItems() }
        menu.removeAllItems()
        returnItem.title = mrText("回到主控")
        textClipboardItem.title = mrText("同步文本剪贴板")
        imageClipboardItem.title = mrText("同步截图剪贴板")
        clipboardItem.title = mrText("同步文件剪贴板")
        pasteItem.title = mrText("粘贴对侧文件到…")
        prepareItem.title = mrText("准备聊天附件")
        leftItem.title = mrText("左下角")
        rightItem.title = mrText("右下角")
        populate(menu)
        refresh()
    }

    private func populate(_ menu: NSMenu) {
        menuState.isEnabled = false
        menu.addItem(menuState)
        menu.addItem(.separator())
        menu.addItem(pauseItem)
        menu.addItem(NSMenuItem(title: mrText("恢复键鼠控制"), action: #selector(recoverInput), keyEquivalent: ""))
        menu.addItem(returnItem)
        menu.addItem(.separator())
        menu.addItem(NSMenuItem(title: desktopWindow == nil ? mrText("打开状态页") : mrText("打开主窗口"),
            action: #selector(openStatusPage), keyEquivalent: ""))
        cancelLoginItem.title = mrText("取消自动启动")
        menu.addItem(cancelLoginItem)
        menu.addItem(transferItem)
        menu.addItem(NSMenuItem(title: mrText("共享设置…"), action: #selector(openSettings), keyEquivalent: ""))
        menu.addItem(NSMenuItem(title: mrText("选择收件目录…"), action: #selector(selectReceiveDirectory), keyEquivalent: ""))
        menu.addItem(NSMenuItem(title: mrText("连接自检"), action: #selector(openDiagnostics), keyEquivalent: ""))
        menu.addItem(NSMenuItem(title: mrText("发送文件…"), action: #selector(openFeedingPanel), keyEquivalent: ""))
        if edgeDrag != nil {
            menu.addItem(NSMenuItem(title: mrText("查看跨屏来件"), action: #selector(openIncomingDrag), keyEquivalent: ""))
        }
        menu.addItem(textClipboardItem)
        menu.addItem(imageClipboardItem)
        menu.addItem(clipboardItem)
        menu.addItem(NSMenuItem(title: mrText("剪贴板历史"), action: #selector(openClipboardHistory), keyEquivalent: ""))
        menu.addItem(prepareItem)
        menu.addItem(relayItem)
        menu.addItem(pasteItem)
        menu.addItem(visibilityItem)
        let placement = NSMenuItem(title: mrText("桌宠位置"), action: nil, keyEquivalent: "")
        let positions = NSMenu()
        positions.addItem(leftItem)
        positions.addItem(rightItem)
        menu.setSubmenu(positions, for: placement)
        menu.addItem(placement)
        menu.addItem(.separator())
        menu.addItem(NSMenuItem(title: desktopWindow == nil ? mrText("退出桌宠") : mrText("退出 MouseRoam"),
            action: #selector(quit), keyEquivalent: "q"))
        for item in menu.items + positions.items where item.action != nil { item.target = self }
    }

    private func refresh(arrivingEdge: String? = nil) {
        let transferSummary = status.transfer?.menuSummary
        transferItem.title = transferSummary.map { mrText("文件传输 · {0}", $0) } ?? mrText("文件传输")
        pauseItem.title = status.paused == true ? mrText("恢复键鼠共享") : mrText("暂停键鼠共享")
        pauseItem.isEnabled = status.connection != .starting && status.connection != .stopped
        returnItem.isEnabled = status.connection == .online
        feedingView?.update(status)
        edgeDrag?.update(status)
        fileClipboard?.update(status)
        relay.setOnline(status.connection == .online)
        visibilityItem.title = hidden ? mrText("显示桌宠") : mrText("隐藏桌宠")
        leftItem.state = onLeft ? .on : .off
        rightItem.state = onLeft ? .off : .on
        guard let panel else { return }

        if (spriteVisible ?? status.showsPet) && !hidden, let screen = pointerScreen() {
            if spriteVisible == nil && spriteDeadline == nil {
                spriteDeadline = ProcessInfo.processInfo.systemUptime + spriteLifetime
            }
            if ringOnly { resetPetInteraction(panel) }
            if dragOffset == nil { position(on: screen) }
            if !panel.isVisible {
                panel.alphaValue = 1
                panel.orderFrontRegardless()
                if spriteVisible == nil && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
                    animateArrival(panel, from: arrivingEdge)
                }
            }
            samplePointer()
        } else {
            panel.orderOut(nil)
            resetPetInteraction(panel)
        }
        // A visibility change or a ring-only frame can change who is speaking.
        updateStatusLabels()
        reportPanel(panel)
    }

    private func resetPetInteraction(_ panel: PetPanel) {
        panel.contentView?.layer?.removeAnimation(forKey: "arrival")
        handlePanel?.orderOut(nil)
        dragOffset = nil
        lastDragPoint = nil
        dragSwing = .zero
        dimmed = false
        panel.alphaValue = 1
    }

    private func clearSprite() {
        spriteVisible = false
        spriteDeadline = nil
        ringOnly = false
        (panel?.contentView as? PetView)?.sprite = nil
    }

    // Keep a last good frame over a brief outage, but expire it independently
    // of HTTP completion. A transfer ring is allowed after input has left.
    private func expireSprite() {
        guard let deadline = spriteDeadline else { return }
        let now = ProcessInfo.processInfo.systemUptime
        if now >= deadline || (!ringOnly && now >= (departureDeadline ?? .infinity)) {
            clearSprite()
            refresh()
        }
    }

    private func pollSprite() async {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.urlCache = nil
        configuration.timeoutIntervalForResource = 1
        let http = URLSession(configuration: configuration)
        defer { http.invalidateAndCancel() }
        while !Task.isCancelled {
            if !hidden, let panel, let view = panel.contentView as? PetView {
                let motion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion ? 0 : 1
                let pointer = NSEvent.mouseLocation
                let lifted = dragOffset != nil
                let dx = Int(min(100, max(-100, lifted ? dragSwing.x : (pointer.x-panel.frame.midX) / 2.6)))
                let dy = Int(min(100, max(-100, lifted ? dragSwing.y : (panel.frame.midY-pointer.y) / 2.6)))
                dragSwing.x *= 0.65
                dragSwing.y *= 0.65
                let lift = lifted ? "&lift=1" : ""
                let url = URL(string: "http://127.0.0.1:\(port)/native-pet-frame?\(motion)&x=\(dx)&y=\(dy)\(lift)")!
                let generation = spriteGeneration
                let started = ProcessInfo.processInfo.systemUptime
                var request = URLRequest(url: url, timeoutInterval: spriteLifetime)
                request.setValue(LocalAccess.session, forHTTPHeaderField: "X-CrossScreen-Session")
                request.setValue("1", forHTTPHeaderField: "X-CrossScreen-Native")
                if let (data,response) = try? await http.data(for: request), let reply = response as? HTTPURLResponse,
                   !Task.isCancelled, !hidden, generation == spriteGeneration {
                    let now = ProcessInfo.processInfo.systemUptime
                    let ring = reply.value(forHTTPHeaderField: "X-CrossScreen-Pet-Ring-Only") == "1"
                    if reply.statusCode == 200, let image = NSImage(data: data) {
                        if now < started + spriteLifetime, ring || now < (departureDeadline ?? .infinity) {
                            let percent = Int(reply.value(forHTTPHeaderField: "X-CrossScreen-Pet-Scale") ?? "") ?? 100
                            let scale = CGFloat((75...225).contains(percent) ? percent : 100) / 100
                            let needsLayout = spriteVisible != true || petScale != scale || ringOnly != ring
                            petScale = scale
                            ringOnly = ring
                            spriteDeadline = started + spriteLifetime
                            view.sprite = image
                            if needsLayout { spriteVisible = true; refresh() }
                        }
                    } else if reply.statusCode == 204, spriteVisible != false {
                        clearSprite()
                        refresh()
                    }
                }
            }
            try? await Task.sleep(for: .milliseconds(hidden ? 240 : spriteVisible == true ? 40 : 100))
        }
    }

    private func animateArrival(_ panel: PetPanel, from edge: String?) {
        guard let layer = panel.contentView?.layer else { return }
        let offset: CGPoint
        let upper: CGFloat = layer.isGeometryFlipped ? -7 : 7
        switch edge {
        case "left": offset = CGPoint(x: -7, y: 0)
        case "right": offset = CGPoint(x: 7, y: 0)
        case "up": offset = CGPoint(x: 0, y: upper)
        case "down": offset = CGPoint(x: 0, y: -upper)
        default: offset = .zero
        }
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 0.55
        fade.toValue = 1
        fade.duration = 0.16
        let move = CABasicAnimation(keyPath: "transform")
        move.fromValue = NSValue(caTransform3D: CATransform3DMakeTranslation(offset.x, offset.y, 0))
        move.toValue = NSValue(caTransform3D: CATransform3DIdentity)
        move.duration = fade.duration
        let animation = CAAnimationGroup()
        animation.animations = [fade, move]
        animation.duration = fade.duration
        animation.timingFunction = CAMediaTimingFunction(name: .easeOut)
        layer.add(animation, forKey: "arrival")
    }

    private func reportPanel(_ panel: PetPanel) {
        if diagnostics {
            print("[pet] connection=\(status.connection.rawValue) focus=\(status.focus?.rawValue ?? "none") visible=\(panel.isVisible) clickThrough=\(panel.ignoresMouseEvents) key=\(panel.isKeyWindow) dimmed=\(dimmed) size=\(Int(panel.frame.width))x\(Int(panel.frame.height)) ring=\(ringOnly) handle=\(handlePanel?.isVisible == true)")
            if let tooltip = statusItem?.button?.toolTip { print("[pet] tray=\(tooltip)") }
            fflush(stdout)
        }
    }

    private func position(on screen: NSScreen, following origin: NSPoint? = nil) {
        guard let panel else { return }
        let visible = screen.visibleFrame
        let inset: CGFloat = 15
        let scale = max(0.1, min(petScale, (visible.width - 2 * inset) / 130, (visible.height - 2 * inset) / 120))
        let size = NSSize(width: (130 * scale).rounded(), height: (120 * scale).rounded())
        let low = NSPoint(x: visible.minX + inset, y: visible.minY + inset)
        let span = NSSize(width: max(0, visible.width - size.width - 2 * inset),
                          height: max(0, visible.height - size.height - 2 * inset))
        let point: NSPoint
        if let origin {
            point = NSPoint(x: min(low.x + span.width, max(low.x, origin.x)),
                            y: min(low.y + span.height, max(low.y, origin.y)))
            customPosition = NSPoint(x: span.width > 0 ? (point.x - low.x) / span.width : 0,
                                     y: span.height > 0 ? (point.y - low.y) / span.height : 0)
        } else {
            let fraction = customPosition ?? NSPoint(x: onLeft ? 0 : 1, y: 0)
            point = NSPoint(x: low.x + span.width * fraction.x, y: low.y + span.height * fraction.y)
        }
        let frame = NSRect(origin: point, size: size)
        if panel.frame != frame { panel.setFrame(frame, display: true) }
    }

    private func pointerScreen() -> NSScreen? {
        let point = NSEvent.mouseLocation
        return NSScreen.screens.first(where: { $0.frame.contains(point) }) ?? NSScreen.screens.first
    }

    private func beginPetDrag() {
        guard !ringOnly, let panel, panel.isVisible, dragOffset == nil else { return }
        let pointer = NSEvent.mouseLocation
        dragOffset = NSPoint(x: pointer.x - panel.frame.minX, y: pointer.y - panel.frame.minY)
        lastDragPoint = pointer
        samplePointer()
    }

    private func movePetDrag() {
        guard let offset = dragOffset, let screen = pointerScreen() else { return }
        let pointer = NSEvent.mouseLocation
        guard pointer != lastDragPoint else { return }
        if let previous = lastDragPoint {
            dragSwing = NSPoint(x: (pointer.x - previous.x) * 5, y: (previous.y - pointer.y) * 5)
        }
        lastDragPoint = pointer
        position(on: screen, following: NSPoint(x: pointer.x - offset.x, y: pointer.y - offset.y))
    }

    private func endPetDrag() {
        guard dragOffset != nil else { return }
        movePetDrag()
        dragOffset = nil
        lastDragPoint = nil
        dragSwing = .zero
        samplePointer()
    }

    private func samplePointer() {
        guard let panel, panel.isVisible, let screen = pointerScreen(), let handle = handlePanel else { return }
        defer {
            if status.paused == true || status.connection == .disconnected {
                updateStatusLabels(on: screen, onlyIfMoved: true)
            }
        }
        if ringOnly {
            if panel.screen != screen { position(on: screen) }
            return
        }
        if dragOffset != nil, NSEvent.pressedMouseButtons & 1 == 0 {
            endPetDrag()
            return
        }
        if dragOffset != nil {
            movePetDrag()
        } else if panel.screen != screen {
            position(on: screen)
        }
        let frame = panel.frame
        let grip = NSRect(x: frame.midX - 17, y: frame.maxY - frame.height * 0.16 - 7, width: 34, height: 14)
        let body = NSRect(x: frame.minX + frame.width * 0.16, y: frame.minY + frame.height * 0.08,
                          width: frame.width * 0.68, height: frame.height * 0.73)
        let bridge = NSRect(x: grip.minX, y: body.maxY, width: grip.width, height: max(0, grip.minY - body.maxY))
        let pointer = NSEvent.mouseLocation
        let hovering = body.contains(pointer) || bridge.contains(pointer) || grip.contains(pointer)
        let showHandle = hovering || dragOffset != nil
        if showHandle {
            if handle.frame != grip { handle.setFrame(grip, display: true) }
            if !handle.isVisible { handle.orderFrontRegardless() }
        } else if handle.isVisible {
            handle.orderOut(nil)
        }
        let next = hovering && dragOffset == nil
        guard dimmed != next else { return }
        dimmed = next
        panel.alphaValue = dimmed ? 0.55 : 1
        reportPanel(panel)
    }

    @objc private func screenChanged() { refresh() }

    @objc private func openStatusPage() {
        showStatus()
    }

    @objc private func openDiagnostics() {
        showStatus(section: "diagnostics")
    }

    @objc private func openSettings() { showStatus(section: "settings") }
    private func noteForegroundApplication() {
        guard let app = NSWorkspace.shared.frontmostApplication, app.processIdentifier != ProcessInfo.processInfo.processIdentifier else { return }
        if let panel = historyPanel, app.processIdentifier != historyTarget?.processIdentifier {
            panel.dismiss()
        }
        lastExternalApp = app
    }

    private func focusedElement(_ pid: pid_t) -> AXUIElement? {
        guard AXIsProcessTrusted() else { return nil }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app,0.1)
        var element: CFTypeRef?
        guard AXUIElementCopyAttributeValue(app,kAXFocusedUIElementAttribute as CFString,&element) == .success,
              let element, CFGetTypeID(element) == AXUIElementGetTypeID() else { return nil }
        return (element as! AXUIElement)
    }

    @objc private func openClipboardHistory() {
        if let panel = historyPanel { panel.dismiss(); return }
        let pointer = NSEvent.mouseLocation
        guard let screen = NSScreen.screens.first(where:{ $0.frame.contains(pointer) }) ?? NSScreen.main else { return }
        noteForegroundApplication()
        historyTarget = lastExternalApp
        historyFocus = historyTarget.flatMap { focusedElement($0.processIdentifier) }
        historyTicket = historyTicket == UInt32.max ? 1 : historyTicket + 1
        let panel = HistoryPanel(port:port,ticket:historyTicket,
                                 frame:HistoryPanel.placement(at:pointer,in:screen.visibleFrame))
        historyPanel = panel
        panel.onDismiss = { [weak self] in
            self?.historyPanel = nil
            self?.historyTarget = nil
            self?.historyFocus = nil
        }
        panel.present()
    }

    private func pollClipboardHistory() async {
        guard let (reply, generation) = try? await commands.readClipboard("native-clipboard-history-selection"),
              let limit = reply.firstIndex(of: 10) else { return }
        let header = String(decoding:reply[..<limit],as:UTF8.self)
        if header == "open" { openClipboardHistory(); return }
        let fields = header.split(separator:":",omittingEmptySubsequences:false)
        guard fields.count == 2, let panel = historyPanel, panel.isVisible, panel.isKeyWindow,
              UInt32(fields[1]) == panel.ticket else { return }
        let kind = String(fields[0])
        let body = Data(reply[(limit+1)...])
        guard !body.isEmpty, let target = historyTarget, !target.isTerminated else { return }
        let focus = historyFocus
        let pid = target.processIdentifier
        let ownPID = ProcessInfo.processInfo.processIdentifier
        let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
        panel.dismiss()
        if front == ownPID {
            if #available(macOS 14, *) { NSApp.yieldActivation(to:target) }
            guard target.activate() else { return }
        } else if front != pid { return }
        // Allow AppKit to return key status to the original editor before Cmd+V.
        let deadline = ProcessInfo.processInfo.systemUptime + 0.75
        var ready = false
        while ProcessInfo.processInfo.systemUptime < deadline {
            try? await Task.sleep(for:.milliseconds(20))
            guard !Task.isCancelled, historyTicket == panel.ticket, !target.isTerminated else { return }
            let current = NSWorkspace.shared.frontmostApplication?.processIdentifier
            if current != pid && current != ownPID { return }
            guard current == pid, NSEvent.modifierFlags.intersection([.command,.control,.option,.shift]).isEmpty else { continue }
            if let focus {
                guard let restored = focusedElement(pid) else { continue }
                guard CFEqual(restored,focus) else { return }
            }
            ready = true
            break
        }
        guard ready, await commands.stillCurrent(generation), !Task.isCancelled, historyTicket == panel.ticket,
              NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { return }
        let board = NSPasteboard.general
        let id: String?
        switch kind {
        case "remote-file":
            guard let fileID = String(data:body,encoding:.utf8) else { return }
            id = fileID
        default:
            let item = NSPasteboardItem()
            item.setData(Data(), forType: .init("org.nspasteboard.TransientType"))
            if kind == "text", let text = String(data: body, encoding: .utf8) {
                guard FileClipboard.setText(text, on: item) else { return }
                board.clearContents()
                guard board.writeObjects([item]) else { return }
            } else if kind == "image", let image = NSImage(data: body), let tiff = image.tiffRepresentation {
                item.setData(body, forType: .png)
                item.setData(tiff, forType: .tiff)
                board.clearContents()
                guard board.writeObjects([item]) else { return }
            } else if kind == "local-file", let paths = String(data: body, encoding: .utf8) {
                let files = paths.split(separator: "\0").map { path in
                    let entry = NSPasteboardItem()
                    entry.setString(URL(fileURLWithPath: String(path)).absoluteString, forType: .fileURL)
                    entry.setData(Data(), forType: .init("org.nspasteboard.TransientType"))
                    return entry
                }
                guard !files.isEmpty else { return }
                board.clearContents()
                guard board.writeObjects(files) else { return }
            } else { return }
            id = nil
        }
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { return }
        var payload: [String:Any] = ["pid":Int(pid)]
        if let id { payload["id"] = id }
        if let request = try? JSONSerialization.data(withJSONObject:payload) {
            _ = try? await commands.run("paste-history-local",json:request,generation:generation)
        }
    }

    @objc private func openTransfers() { showStatus(section: "transfer") }

    @objc private func selectReceiveDirectory() {
        let picker = NSOpenPanel()
        picker.title = mrText("选择默认收件目录")
        picker.prompt = mrText("设为收件目录")
        picker.canChooseDirectories = true
        picker.canChooseFiles = false
        NSApp.activate(ignoringOtherApps: true)
        picker.begin { [weak self] response in
            guard response == .OK, let directory = picker.url, let self else { return }
            Task {
                do {
                    let body = try JSONEncoder().encode(["key": "receiveDirectory", "value": directory.path])
                    _ = try await self.commands.run("settings", json: body, timeout: 12)
                    self.openSettings()
                } catch {
                    let alert = NSAlert()
                    alert.messageText = mrText("无法保存收件目录")
                    alert.informativeText = mrText("请选择本机可写的目录，并确认MouseRoam后台正在运行。")
                    alert.runModal()
                }
            }
        }
    }

    private func showStatus(section: String? = nil) {
        if let desktopWindow {
            desktopWindow.show(section: section)
            return
        }
        var parts = URLComponents(string: "http://127.0.0.1:\(port)/")
        parts?.fragment = section
        if let url = parts?.url { NSWorkspace.shared.open(url) }
    }

    @objc private func openFeedingPanel() {
        if feedingPanel == nil {
            let view = FeedingView(port: port)
            let panel = NSPanel(contentRect: view.frame, styleMask: [.titled, .closable, .nonactivatingPanel],
                                backing: .buffered, defer: false)
            panel.contentView = view
            panel.title = mrText("发送文件")
            panel.isReleasedWhenClosed = false
            panel.hidesOnDeactivate = false
            panel.level = .floating
            panel.center()
            feedingView = view
            feedingPanel = panel
        }
        feedingView?.update(status)
        feedingView?.resetFeedback()
        feedingPanel?.orderFrontRegardless()
    }

    @objc private func togglePet() {
        savePetVisibility(hidden)
    }

    private func savePetVisibility(_ visible: Bool, initialize: Bool = false) {
        visibilityItem.isEnabled = false
        Task { [commands, weak self] in
            defer { self?.visibilityItem.isEnabled = true }
            do {
                let body = try JSONSerialization.data(withJSONObject: ["key": "petVisible", "value": visible, "initialize": initialize])
                _ = try await commands.run("settings", json: body, timeout: 2)
            } catch {
                self?.menuState.title = mrText("无法保存桌宠显示设置")
            }
        }
    }

    @objc private func openIncomingDrag() { edgeDrag?.showIncoming() }
    @objc private func toggleInputPause() { sendInputControl(status.paused == true ? "resume" : "pause") }
    @objc private func returnInput() { sendInputControl("return") }
    @objc private func recoverInput() { sendInputControl("recover") }

    private func sendInputControl(_ action: String) {
        Task { [commands, weak self] in
            do { _ = try await commands.run("input-control", body: ["action": action], timeout: 2) }
            catch { self?.menuState.title = mrText("键鼠命令未提交，请检查后台。") }
        }
    }
    @objc private func toggleFileClipboard() { fileClipboard?.toggle() }
    @objc private func toggleTextClipboard() { fileClipboard?.toggleText() }
    @objc private func toggleImageClipboard() { fileClipboard?.toggleImage() }
    @objc private func pasteFileClipboard() { fileClipboard?.paste() }
    @objc private func prepareAttachment() { fileClipboard?.prepareAttachment() }
    @objc private func showRelay() {
        if !relay.batches.isEmpty { relay.reopen() }
    }

    private func updateRelay() {
        relayBubble.update { [weak self] screen in self?.petOnScreen(screen) }
        let occupied = relayBubble.window.flatMap { $0.isVisible ? $0.frame : nil }
        pasteProgress.update(pet: { self.petOnScreen($0) }, avoiding: occupied)
    }

    private func updateStatusLabels(on screen: NSScreen? = nil, onlyIfMoved: Bool = false) {
        let besidePet = (status.paused == true || status.connection == .disconnected) &&
            (screen ?? hintScreen(at: NSEvent.mouseLocation)).flatMap { petOnScreen($0) } != nil
        guard !onlyIfMoved || statusBesidePet != besidePet else { return }
        statusBesidePet = besidePet
        let title = status.title(besidePet: besidePet)
        menuState.title = title
        let tooltip = status.transfer?.menuSummary.map { "\(title) · \($0)" } ?? title
        statusItem?.button?.toolTip = tooltip
        statusItem?.button?.setAccessibilityLabel("MouseRoam，\(tooltip)")
    }

    private var hintLocation: String {
        guard let hint = attachmentHint, hint.appeared else { return "missed" }
        return hint.besidePet ? "pet" : "pointer"
    }

    private func clearAttachmentHint() {
        if let monitor = pasteMonitor { NSEvent.removeMonitor(monitor); pasteMonitor = nil }
        attachmentHint = nil
        attachmentPanel?.orderOut(nil)
        attachmentPanel = nil
    }

    private func hintScreen(at point: NSPoint) -> NSScreen? {
        // The topmost mouse coordinate can equal frame.maxY.
        NSScreen.screens.first(where: { $0.frame.contains(point) })
            ?? NSScreen.screens.first(where: { $0.frame.insetBy(dx: -0.5, dy: -0.5).contains(point) })
    }

    private func petOnScreen(_ screen: NSScreen) -> NSRect? {
        guard !hidden, !ringOnly, let pet = panel, pet.isVisible, pet.isOnActiveSpace,
              screen.frame.contains(NSPoint(x: pet.frame.midX, y: pet.frame.midY)) else { return nil }
        return pet.frame
    }

    private func showAttachmentNotice(_ state: String, at: Int64? = nil, revision: Int? = nil) {
        if let at {
            guard at > lastHintAt else { return }
            lastHintAt = at
        }
        clearAttachmentHint()
        guard let state = AttachmentNotice(rawValue: state), let fileClipboard else { return }
        let duration: TimeInterval = state == .preparing ? 310 : 5
        let remaining = at.map { min(duration,duration - (Date().timeIntervalSince1970 - Double($0)/1000)) } ?? duration
        guard remaining > 0 else { return }
        if reloadLanguage() { updateStatusLabels() }
        attachmentHint = AttachmentHint(state: state, until: ProcessInfo.processInfo.systemUptime + remaining,
            revision: revision ?? fileClipboard.clipboardRevision, noticeAt: at, pointer: NSEvent.mouseLocation)
        updateAttachmentHint()
    }

    private func updateAttachmentHint() {
        guard var hint = attachmentHint else { return }
        guard ProcessInfo.processInfo.systemUptime < hint.until, status.connection == .online, PasteProgressBubble.unlocked else {
            clearAttachmentHint()
            return
        }
        // Another process publishes the pasteboard first. Wait for its revision if
        // the local pasteboard server has not caught up, never accept a newer copy.
        let revision = hint.state.isDisplay ? 0 : (fileClipboard?.clipboardRevision ?? -1)
        if !hint.appeared, revision < hint.revision { return }
        let pointer = NSEvent.mouseLocation
        guard revision == hint.revision, let screen = hintScreen(at:pointer) else {
            if hint.state == .ready, !hint.appeared, let at = hint.noticeAt {
                fileClipboard?.reportAttachmentHint("missed",at:at)
            }
            clearAttachmentHint()
            return
        }
        // Only a ready notice needs our file marker. A busy pasteboard can
        // briefly hide its types, so retry on the normal timer for this revision.
        if hint.state == .ready, !hint.appeared, fileClipboard?.attachmentRevision != hint.revision { return }
        // The pet can arrive after the transfer ring disappears. Re-evaluate
        // its visibility without making a pointer bubble chase every motion.
        let pet = petOnScreen(screen)
        let moved = hint.besidePet != (pet != nil)
        if !hint.appeared || moved || hintScreen(at:hint.pointer) != screen { hint.pointer = pointer }
        hint.besidePet = pet != nil
        let area = screen.visibleFrame.insetBy(dx: 5, dy: 5)
        // Refit the text in the existing panel when the anchor, language or
        // available width changes. Keep the clipboard revision and deadline.
        let message = hint.state.text(besidePet: hint.besidePet)
        let view: AttachmentBubble
        if let existing = attachmentPanel?.contentView as? AttachmentBubble,
           existing.widthLimit == area.width, existing.label.stringValue == message {
            view = existing
        } else {
            view = AttachmentBubble(widthLimit: area.width, text: message)
        }
        let bubble: PetPanel
        if let existing = attachmentPanel {
            bubble = existing
        } else {
            bubble = PetPanel(contentRect: view.frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
            bubble.backgroundColor = .clear
            bubble.isOpaque = false
            bubble.hasShadow = true
            bubble.ignoresMouseEvents = true
            bubble.hidesOnDeactivate = false
            bubble.level = .floating
            bubble.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
            attachmentPanel = bubble
        }
        let size = view.frame.size
        let center = pet?.midX ?? hint.pointer.x
        let x = min(max(area.minX,center - (pet == nil ? 32 : size.width/2)),area.maxX-size.width)
        // Align the tail with the sprite, excluding the transparent handle area.
        let top = pet.map { $0.maxY - floor($0.height * 0.16) } ?? hint.pointer.y+14
        let bottom = pet.map { $0.minY + floor($0.height * 0.08) } ?? hint.pointer.y-24
        let above = top+size.height <= area.maxY
        let y = min(max(area.minY,above ? top : bottom-size.height),area.maxY-size.height)
        let frame = NSRect(origin: NSPoint(x:x,y:y), size: size)
        if bubble.frame != frame { bubble.setFrame(frame, display: false) }
        if bubble.contentView !== view { bubble.contentView = view }
        view.place(above:above,tip:center-x)
        if !bubble.isVisible { bubble.orderFrontRegardless() }
        let initial = !hint.appeared
        hint.appeared = bubble.isVisible
        attachmentHint = hint
        if hint.state.isDisplay, hint.appeared, initial || moved, let at = hint.noticeAt,
           let json = try? JSONSerialization.data(withJSONObject: ["at":at, "hint":hintLocation]) {
            Task { [commands] in _ = try? await commands.run("native-input-hint",json:json,timeout:1) }
        }
        guard hint.state == .ready, hint.appeared else { return }
        if let at = hint.noticeAt {
            if initial || moved { fileClipboard?.reportAttachmentHint(hintLocation,at:at) }
        } else if initial {
            // The explicit menu path can be used without the input adapter.
            pasteMonitor = NSEvent.addGlobalMonitorForEvents(matching:.keyDown) { [weak self] event in
                if event.keyCode == 9 && event.modifierFlags.contains(.command) {
                    MainActor.assumeIsolated { self?.clearAttachmentHint() }
                }
            }
        }
    }

    @objc private func placeLeft() { place(left: true) }
    @objc private func placeRight() { place(left: false) }

    private func place(left: Bool) {
        onLeft = left
        customPosition = nil
        UserDefaults.standard.set(left, forKey: "petOnLeft")
        refresh()
    }

    @objc private func cancelLogin() {
        guard desktopWindow?.needsLoginFallback == true else { return }
        guard LoginItem.current()?.request("login-off") != .off else { return }
        let alert = NSAlert()
        alert.messageText = mrText("无法确认开机自动启动状态。请重试。")
        alert.runModal()
    }

    @objc private func quit() { NSApp.terminate(nil) }
}

let values = CommandLine.arguments.dropFirst()
let startedAtLogin = values.contains(LoginItem.argument)
if startedAtLogin && values.count != 1 { exit(2) }
let port: UInt16
if let index = values.firstIndex(of: "--status-port") {
    let valueIndex = values.index(after: index)
    guard valueIndex < values.endIndex, let selected = UInt16(values[valueIndex]), selected > 0 else {
        fputs("Usage: MouseRoam [--status-port PORT] [--diagnostics] [--show-feeding] [--native-drag-preview] [--show-incoming-drag]\n", stderr)
        exit(2)
    }
    port = selected
} else {
    port = 43872
}
MainActor.assumeIsolated {
    // Fall back to the previous desktop preferences without modifying them.
    if Bundle.main.bundleIdentifier == "local.mouseroam.desktop" {
        let previous = UserDefaults.standard.persistentDomain(forName: "local.crossscreen.desktop") ?? [:]
        UserDefaults.standard.register(defaults: previous.filter { ["petHidden", "petOnLeft"].contains($0.key) })
    }
    let app = NSApplication.shared
    let resources = Bundle.main.resourceURL
    let runtime = resources?.appendingPathComponent("runtime/apps/desktop", isDirectory: true)
    let node = resources?.appendingPathComponent("node")
    let desktopWindow: DesktopWindow?
    if let runtime, let node, FileManager.default.isExecutableFile(atPath: node.path),
       FileManager.default.fileExists(atPath: runtime.appendingPathComponent("desktop-host.mjs").path) {
        desktopWindow = DesktopWindow(port: port, runtime: runtime, node: node)
    } else { desktopWindow = nil }
    let delegate = PetApplication(port: port, diagnostics: values.contains("--diagnostics"),
        showFeeding: values.contains("--show-feeding"), nativeDragPreview: desktopWindow != nil || values.contains("--native-drag-preview"),
        showIncomingDrag: values.contains("--show-incoming-drag"), desktopWindow: desktopWindow)
    app.setActivationPolicy(desktopWindow == nil || startedAtLogin ? .accessory : .regular)
    app.delegate = delegate
    withExtendedLifetime(delegate) { app.run() }
}
