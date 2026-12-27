// SPDX-License-Identifier: MPL-2.0
import AppKit

// Run the bundled input process itself. A permission check in the window
// executable alone can succeed even when the actual event tap cannot start.
struct InputAccess: Equatable {
    let listen: Bool
    let post: Bool
    var ready: Bool { listen && post }

    init?(_ report: String) {
        let lines = report.split(separator: "\n")
        guard lines.count == 2,
              ["Input Monitoring: available","Input Monitoring: missing"].contains(String(lines[0])),
              ["Accessibility / event posting: available","Accessibility / event posting: missing"].contains(String(lines[1]))
              else { return nil }
        listen = lines[0].hasSuffix(": available")
        post = lines[1].hasSuffix(": available")
    }

    static func check(_ executable: URL) -> InputAccess? {
        let probe = Process(), output = Pipe()
        probe.executableURL = executable
        probe.arguments = ["--check"]
        probe.standardOutput = output
        probe.standardError = FileHandle.nullDevice
        do { try probe.run() } catch { return nil }
        probe.waitUntilExit()
        guard probe.terminationStatus == 0 else { return nil }
        return InputAccess(String(decoding: output.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self))
    }
}

@MainActor
final class InputFile: NSView, NSDraggingSource {
    let file: URL
    private(set) var pressed = false
    private(set) var dragging = false
    private let icon = NSImageView(image: NSApp.applicationIconImage)
    init(_ file: URL) {
        // Bundle resource URLs may retain a base URL. AppKit rejects relative
        // NSURL pasteboard writers before the drag session even starts.
        self.file = file.absoluteURL
        super.init(frame: .zero)
        toolTip = self.file.path
        setAccessibilityElement(true)
        setAccessibilityRole(.image)
        setAccessibilityLabel(mrText("将当前版本的 MouseRoam 拖到系统设置权限列表"))
        icon.imageScaling = .scaleProportionallyUpOrDown
        let name = NSTextField(labelWithString: "MouseRoam")
        name.font = .systemFont(ofSize: 16, weight: .semibold)
        let detail = NSTextField(labelWithString: mrText("当前运行的应用"))
        detail.font = .systemFont(ofSize: 12)
        detail.textColor = .secondaryLabelColor
        let labels = NSStackView(views: [name, detail])
        labels.orientation = .vertical
        labels.alignment = .leading
        labels.spacing = 2
        let hint = NSTextField(labelWithString: mrText("↑  拖到权限列表"))
        hint.font = .systemFont(ofSize: 13, weight: .medium)
        hint.textColor = .controlAccentColor
        let row = NSStackView(views: [icon, labels, NSView(), hint])
        row.translatesAutoresizingMaskIntoConstraints = false
        row.spacing = 10
        addSubview(row)
        NSLayoutConstraint.activate([
            heightAnchor.constraint(equalToConstant: 76),
            icon.widthAnchor.constraint(equalToConstant: 54),
            icon.heightAnchor.constraint(equalToConstant: 54),
            row.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 12),
            row.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -18),
            row.centerYAnchor.constraint(equalTo: centerYAnchor)
        ])
    }
    required init?(coder: NSCoder) { fatalError() }
    override func draw(_ dirtyRect: NSRect) {
        let path = NSBezierPath(roundedRect: bounds.insetBy(dx: 1, dy: 1), xRadius: 18, yRadius: 18)
        NSColor.controlAccentColor.withAlphaComponent(0.09).setFill()
        path.fill()
        NSColor.controlAccentColor.withAlphaComponent(0.68).setStroke()
        path.lineWidth = 1.5
        path.stroke()
    }
    override func hitTest(_ point: NSPoint) -> NSView? { super.hitTest(point) == nil ? nil : self }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override var mouseDownCanMoveWindow: Bool { false }
    override func resetCursorRects() { addCursorRect(bounds, cursor: .openHand) }
    // Supply a self-contained preview even when the app icon is a template
    // or the file itself has no Finder thumbnail.
    func dragPreview() -> NSImage {
        let logo = NSApp.applicationIconImage ?? NSWorkspace.shared.icon(forFile: file.path)
        let image = NSImage(size:NSSize(width:202,height:60))
        image.lockFocus()
        NSColor(srgbRed:0.21,green:0.23,blue:0.49,alpha:1).setFill()
        NSBezierPath(roundedRect:NSRect(origin:.zero,size:image.size),xRadius:16,yRadius:16).fill()
        logo.draw(in:NSRect(x:7,y:6,width:48,height:48))
        ("MouseRoam" as NSString).draw(at:NSPoint(x:62,y:19),withAttributes:[
            .font:NSFont.systemFont(ofSize:18,weight:.semibold),.foregroundColor:NSColor.white])
        image.unlockFocus()
        return image
    }
    override func shouldDelayWindowOrdering(for event: NSEvent) -> Bool { true }
    override func mouseDown(with event: NSEvent) {
        guard let window, !dragging else { return }
        pressed = true
        defer { pressed = false }
        // Track the initial press in this window even when Settings is active.
        let start = event.locationInWindow
        while let next = window.nextEvent(matching:[.leftMouseDragged,.leftMouseUp]) {
            guard next.type == .leftMouseDragged else { return }
            let p = next.locationInWindow
            guard hypot(p.x-start.x,p.y-start.y) >= 2 else { continue }
            NSApp.preventWindowOrdering()
            let item = NSDraggingItem(pasteboardWriter:file as NSURL)
            let preview = dragPreview()
            let point = convert(p,from:nil)
            item.setDraggingFrame(NSRect(x:point.x-28,y:point.y-30,width:preview.size.width,height:preview.size.height),contents:preview)
            dragging = true
            let session = beginDraggingSession(with:[item],event:next,source:self)
            session.draggingFormation = .none
            return
        }
    }
    func draggingSession(_ session: NSDraggingSession, endedAt point: NSPoint, operation: NSDragOperation) {
        dragging = false
    }
    func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation {
        [.copy, .link, .generic]
    }
}

@MainActor
final class AccessPanel: NSPanel {
    private let card: InputFile
    private var tracking: Task<Void, Never>?
    private let caption = NSTextField(labelWithString: "")
    init(file: URL) {
        card = InputFile(file)
        super.init(contentRect: NSRect(x:0,y:0,width:444,height:128),
                   styleMask:[.borderless,.nonactivatingPanel], backing:.buffered, defer:false)
        isReleasedWhenClosed = false
        isOpaque = false
        backgroundColor = .clear
        hasShadow = true
        hidesOnDeactivate = false
        level = .floating
        collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary, .transient]
        let base = NSVisualEffectView()
        base.material = .popover
        base.state = .active
        base.wantsLayer = true
        base.layer?.cornerRadius = 22
        base.layer?.masksToBounds = true
        contentView = base
        caption.font = .systemFont(ofSize: 13, weight: .semibold)
        let close = NSButton(image: NSImage(systemSymbolName:"xmark.circle.fill",accessibilityDescription:mrText("关闭拖拽提示")) ?? NSImage(),target:self,action:#selector(dismissHelp))
        close.isBordered = false
        close.contentTintColor = .secondaryLabelColor
        for v in [caption, close, card] as [NSView] {
            v.translatesAutoresizingMaskIntoConstraints = false
            base.addSubview(v)
        }
        NSLayoutConstraint.activate([
            caption.leadingAnchor.constraint(equalTo: base.leadingAnchor, constant: 20),
            caption.topAnchor.constraint(equalTo: base.topAnchor, constant: 12),
            close.centerYAnchor.constraint(equalTo: caption.centerYAnchor),
            close.trailingAnchor.constraint(equalTo: base.trailingAnchor, constant: -16),
            card.leadingAnchor.constraint(equalTo: base.leadingAnchor, constant: 12),
            card.trailingAnchor.constraint(equalTo: base.trailingAnchor, constant: -12),
            card.bottomAnchor.constraint(equalTo: base.bottomAnchor, constant: -12)
        ])
    }
    static func placement(settings: NSRect, work: NSRect, size: NSSize) -> NSPoint {
        // Align with the settings detail column, leaving the sidebar clear.
        let x = min(work.maxX-size.width, max(work.minX,settings.maxX-size.width-12))
        let below = settings.minY-size.height-8
        if below >= work.minY { return NSPoint(x:x,y:below) }
        let y = max(work.minY,min(work.maxY-size.height,settings.minY+8))
        if settings.maxX+8+size.width <= work.maxX { return NSPoint(x:settings.maxX+8,y:y) }
        if settings.minX-8-size.width >= work.minX { return NSPoint(x:settings.minX-8-size.width,y:y) }
        return NSPoint(x:x,y:work.minY)
    }
    // Window geometry only. No AX access or screen capture during onboarding.
    private func followSettings() -> Bool {
        guard !card.pressed, !card.dragging else { return true }
        guard let app = NSWorkspace.shared.frontmostApplication,
              app.bundleIdentifier == "com.apple.systempreferences",
              let top = NSScreen.screens.first?.frame.maxY,
              let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly,.excludeDesktopElements], kCGNullWindowID) as? [[String:Any]] else { return false }
        for info in windows {
            guard info[kCGWindowOwnerPID as String] as? Int32 == app.processIdentifier,
                  info[kCGWindowLayer as String] as? Int == 0,
                  let bounds = info[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation:bounds),
                  rect.width >= 540, rect.height >= 360 else { continue }
            let settings = NSRect(x:rect.minX,y:top-rect.maxY,width:rect.width,height:rect.height)
            guard let screen = NSScreen.screens.max(by: {
                let a = $0.frame.intersection(settings), b = $1.frame.intersection(settings)
                return a.width*a.height < b.width*b.height
            }) else { return false }
            let origin = Self.placement(settings:settings, work:screen.visibleFrame, size:frame.size)
            if frame.origin != origin { setFrameOrigin(origin) }
            if !isVisible { orderFrontRegardless() }
            return true
        }
        return false
    }
    func follow(_ name: String, owner: NSWindow) {
        dismissHelp()
        caption.stringValue = mrText("在「{0}」中添加并开启 MouseRoam", name)
        tracking = Task { [weak self, weak owner] in
            var remaining = 40
            while !Task.isCancelled {
                guard let self else { return }
                guard owner?.isVisible == true, owner?.isMiniaturized == false else { self.dismissHelp(); return }
                if self.followSettings() { remaining = 3 }
                else {
                    if self.isVisible { self.orderOut(nil) }
                    remaining -= 1
                    if remaining <= 0 { self.dismissHelp(); return }
                }
                try? await Task.sleep(nanoseconds: 250_000_000)
            }
        }
    }
    @objc func dismissHelp() {
        tracking?.cancel()
        tracking = nil
        orderOut(nil)
    }
}

@MainActor
final class PermissionGuide: NSView {
    private let inputExecutable: URL
    private let applicationURL: URL
    private let listen = NSButton()
    private let post = NSButton()
    private let status = NSTextField(wrappingLabelWithString: "")
    private let stack = NSStackView()
    private let progress = NSTextField(labelWithString:"")
    private let heading = NSTextField(labelWithString:mrText("开启跨屏控制"))
    private let intro = NSTextField(wrappingLabelWithString:mrText("允许这两项权限，就能在这台 Mac 和其他设备间共享键鼠。"))
    private let logo = NSImageView(image:NSApp.applicationIconImage)
    private var rowHeights: [NSLayoutConstraint] = []
    private var compact: Bool?
    private var task: Task<Void, Never>?
    private var last: InputAccess?
    private var revealed = false
    private var panel: AccessPanel?
    private var activePane: String?
    private var requested = Set<String>()
    var unavailable: (() -> Void)?
    var needsAccess: (() -> Void)?
    var completed: (() -> Void)?

    init(inputExecutable: URL, applicationURL: URL = Bundle.main.bundleURL) {
        self.inputExecutable = inputExecutable.absoluteURL
        self.applicationURL = applicationURL.absoluteURL
        super.init(frame: .zero)
        stack.orientation = .vertical
        stack.alignment = .centerX
        stack.spacing = 10
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        let width = stack.widthAnchor.constraint(equalToConstant: 640)
        width.priority = .defaultHigh
        NSLayoutConstraint.activate([width,stack.centerXAnchor.constraint(equalTo: centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: centerYAnchor),stack.widthAnchor.constraint(lessThanOrEqualTo: widthAnchor,constant:-32)])
        logo.imageScaling = .scaleProportionallyUpOrDown
        logo.heightAnchor.constraint(equalToConstant: 76).isActive = true
        logo.widthAnchor.constraint(equalToConstant: 76).isActive = true
        stack.addArrangedSubview(logo)
        heading.font = .systemFont(ofSize: 28, weight: .bold)
        stack.addArrangedSubview(heading)
        intro.textColor = .secondaryLabelColor
        intro.font = .systemFont(ofSize: 14)
        stack.addArrangedSubview(intro)
        intro.alignment = .center
        intro.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
        progress.font = .systemFont(ofSize: 13, weight: .semibold)
        progress.textColor = .controlAccentColor
        let section = NSStackView(views:[NSTextField(labelWithString:mrText("系统权限")), NSView(), progress])
        stack.addArrangedSubview(section)
        section.widthAnchor.constraint(equalTo: stack.widthAnchor, constant:-12).isActive = true
        row("keyboard", mrText("输入监控"), mrText("识别本机键鼠操作，让指针能从屏幕边缘切出。"), listen)
        row("accessibility", mrText("辅助功能"), mrText("接收其他设备的操作，在 Mac 上移动、点击和输入。"), post)
        let instruction = NSTextField(wrappingLabelWithString:mrText("列表中已有 MouseRoam？直接打开开关。找不到时，将下方卡片拖入列表。"))
        instruction.font = .systemFont(ofSize:13,weight:.medium)
        stack.addArrangedSubview(instruction)
        instruction.alignment = .center
        instruction.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
        let locate = NSButton(title:mrText("在 Finder 中显示"), target:self, action:#selector(revealFile))
        locate.bezelStyle = .inline
        let card = InputFile(self.applicationURL)
        stack.addArrangedSubview(card)
        card.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
        let help = NSStackView(views:[NSTextField(labelWithString:mrText("无法拖入？")),locate])
        stack.addArrangedSubview(help)
        status.textColor = .secondaryLabelColor
        status.alignment = .center
        status.font = .systemFont(ofSize:12)
        stack.addArrangedSubview(status)
        status.widthAnchor.constraint(equalTo:stack.widthAnchor).isActive = true
    }
    required init?(coder: NSCoder) { fatalError() }

    override func layout() {
        let small = bounds.height < 640
        if compact != small {
            compact = small
            logo.isHidden = small

            stack.spacing = small ? 7 : 15
            for height in rowHeights { height.constant = small ? 60 : 80 }
        }
        if intro.isHidden != (bounds.height < 500) { intro.isHidden = bounds.height < 500 }
        super.layout()
    }
    private func row(_ symbol:String, _ name:String, _ detail:String, _ button:NSButton) {
        let icon = NSImageView(image:NSImage(systemSymbolName:symbol,accessibilityDescription:nil) ?? NSImage())
        icon.contentTintColor = .controlAccentColor
        icon.symbolConfiguration = NSImage.SymbolConfiguration(pointSize:22,weight:.medium)
        let label = NSTextField(labelWithString:name)
        label.font = .systemFont(ofSize:15,weight:.semibold)
        let caption = NSTextField(wrappingLabelWithString:detail)
        caption.textColor = .secondaryLabelColor
        caption.font = .systemFont(ofSize:12)
        let copy = NSStackView(views:[label,caption])
        copy.orientation = .vertical
        copy.alignment = .leading
        copy.spacing = 3
        button.target = self
        button.action = #selector(openSettings(_:))
        button.bezelStyle = .rounded
        button.setAccessibilityLabel(mrText("打开{0}设置", name))
        let row = NSStackView(views:[icon,copy,NSView(),button])
        row.spacing = 12
        row.edgeInsets = NSEdgeInsets(top:12,left:16,bottom:12,right:16)
        row.wantsLayer = true
        row.layer?.cornerRadius = 15
        row.layer?.backgroundColor = NSColor(srgbRed: 0.47, green: 0.45, blue: 0.94, alpha: 0.13).cgColor
        let height = row.heightAnchor.constraint(equalToConstant: 80)
        height.isActive = true
        rowHeights.append(height)
        stack.addArrangedSubview(row)
        row.widthAnchor.constraint(equalTo:stack.widthAnchor).isActive = true
    }
    @objc private func revealFile() { NSWorkspace.shared.activateFileViewerSelecting([applicationURL]) }
    @objc private func openSettings(_ sender:NSButton) {
        let pane = sender === listen ? "Privacy_ListenEvent" : "Privacy_Accessibility"
        activePane = pane
        panel?.dismissHelp()
        if requested.insert(pane).inserted {
            // Request from the visible application, but only accept the
            // result of the bundled input executable's independent preflight.
            if sender === listen { _ = CGRequestListenEventAccess() }
            else { _ = CGRequestPostEventAccess() }
        }
        showPane(pane)
    }
    private func showPane(_ pane: String) {
        guard activePane == pane, let window, window.isVisible else { return }
        if let url = URL(string:"x-apple.systempreferences:com.apple.preference.security?"+pane) {
            guard NSWorkspace.shared.open(url) else { return }
            if panel == nil { panel = AccessPanel(file:applicationURL) }
            panel?.follow(pane == "Privacy_ListenEvent" ? mrText("输入监控") : mrText("辅助功能"), owner:window)
        }
    }
    func stop() {
        activePane = nil
        panel?.dismissHelp()
        task?.cancel()
        task = nil
    }
    func begin() {
        guard task == nil else { return }
        let executable = inputExecutable
        task = Task { [weak self] in
            while !Task.isCancelled {
                if self?.revealed != true || self?.window?.isVisible == true {
                    let state = await Task.detached { InputAccess.check(executable) }.value
                    guard !Task.isCancelled, let self else { return }
                    if state == nil, let unavailable = self.unavailable { unavailable(); return }
                    if state?.ready == true { self.completed?(); return }
                    if !self.revealed || self.last != state { self.update(state) }
                }
                try? await Task.sleep(nanoseconds: 2_000_000_000)
            }
        }
    }
    private func update(_ state: InputAccess?) {
        if !revealed { needsAccess?() }
        revealed = true
        isHidden = false
        last = state
        let count = [state?.listen,state?.post].filter { $0 == true }.count
        progress.stringValue = mrText("已允许  {0} / 2", count)
        if let activePane, (activePane == "Privacy_ListenEvent" ? state?.listen : state?.post) == true {
            self.activePane = nil
            panel?.dismissHelp()
        }
        for (button,allowed) in [(listen,state?.listen),(post,state?.post)] {
            button.title = allowed == true ? mrText("✓ 已允许") : mrText("前往授权")
            button.isEnabled = allowed == false
            button.contentTintColor = allowed == true ? .systemGreen : .controlAccentColor
        }
        status.stringValue = state == nil ? mrText("无法检查键鼠权限，请确认 MouseRoam 安装完整。正在重试…") :
            mrText("两项权限开启后，MouseRoam 会自动继续启动。")
    }
}
