// SPDX-License-Identifier: MPL-2.0
import AppKit
import WebKit
import LocalAuthentication

@MainActor
final class DesktopWindow: NSObject, WKNavigationDelegate, WKUIDelegate, NSWindowDelegate {
    private let port: UInt16
    private let runtime: URL
    private let node: URL
    private var splash: LaunchView?
    private var reportingFailure = false
    private var guide: PermissionGuide?
    private var launcher: Process?
    private var launcherInput: Pipe?
    private var window: NSWindow?
    private var webView: WKWebView?
    private let stage = NSView()
    private var section: String?
    private var loaded = false
    private var ready = false
    private var pendingPageSignal: String?
    private var shuttingDown = false
    private var backgroundLaunch = false
    private var loginAttempted = false
    private var updatingLockControl = false
    var needsLoginFallback: Bool { !shuttingDown && launcher == nil }

    init(port: UInt16, runtime: URL, node: URL) {
        self.port = port
        self.runtime = runtime
        self.node = node
    }

    // No NSWindow, splash, WebKit page or approval prompt at login. A normal
    // open during the probe takes precedence and runs the interactive flow.
    func startAtLogin() {
        guard !loginAttempted, !shuttingDown, window == nil, launcher == nil else { return }
        loginAttempted = true
        let executable = runtime.appendingPathComponent("target/macos/MacInput")
        Task { [weak self] in
            let ready = await Task.detached { InputAccess.check(executable)?.ready == true }.value
            guard ready, let self, !self.shuttingDown, self.window == nil, self.launcher == nil else { return }
            self.start(atLogin: true)
        }
    }

    func resumeForUser() {
        guard !shuttingDown, backgroundLaunch else { return }
        backgroundLaunch = false
        if launcher?.isRunning == true {
            try? launcherInput?.fileHandleForWriting.write(contentsOf: Data("show\n".utf8))
        }
    }

    func show(section: String? = nil) {
        guard !shuttingDown else { return }
        resumeForUser()
        if NSApp.activationPolicy() == .accessory { NSApp.setActivationPolicy(.regular) }
        if let section { self.section = section }
        if window == nil { makeWindow() }
        else if window?.screen == nil { fitScreen() }
        if window?.isMiniaturized == true { window?.deminiaturize(nil) }
        window?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        guard !reportingFailure else { return }
        if ready && (!loaded || section != nil) { navigate() }
        else if launcher == nil && guide == nil { checkAccess() }
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if splash != nil { NSApp.terminate(nil); return false }
        return true
    }

    private func makeWindow() {
        let frame = NSRect(x: 0, y: 0, width: 920, height: 700)
        let window = NSWindow(contentRect: frame, styleMask: [.titled, .closable, .miniaturizable, .resizable],
                              backing: .buffered, defer: false)
        // The cover fills the whole frame. WebKit always gets the final content area.
        let initialFrame = window.frame
        window.styleMask.insert(.fullSizeContentView)
        window.setFrame(initialFrame,display:false)
        window.delegate = self
        window.title = "MouseRoam"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        if #available(macOS 11.0, *) { window.titlebarSeparatorStyle = .none }
        window.backgroundColor = NSColor(name: nil) { appearance in
            appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
                ? NSColor(srgbRed: 35/255, green: 38/255, blue: 64/255, alpha: 1)
                : NSColor(srgbRed: 237/255, green: 241/255, blue: 1, alpha: 1)
        }
        window.isReleasedWhenClosed = false
        window.minSize = NSSize(width: 540, height: 440)
        self.window = window
        fitScreen(cold:true)
        NotificationCenter.default.addObserver(self, selector:#selector(screensChanged),
            name:NSApplication.didChangeScreenParametersNotification, object:nil)

        let configuration = WKWebViewConfiguration()
        let source = "window.mouseRoamMacHistory=true;if(location.origin==='http://127.0.0.1:\(port)') window.crossScreenSession='\(LocalAccess.session)'"
        configuration.userContentController.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        configuration.websiteDataStore = .nonPersistent()
        let messages = LaunchMessages()
        messages.command = { [weak self] signal, message in
            guard let self, self.ready, !self.shuttingDown, !self.reportingFailure,
                  let page = self.webView, message.webView === page, message.name == "launch",
                  message.frameInfo.securityOrigin.protocol == "http",
                  message.frameInfo.securityOrigin.host == "127.0.0.1",
                  message.frameInfo.securityOrigin.port == Int(self.port),
                  signal == "login-get" || (self.window?.isVisible == true && self.window?.isMiniaturized == false)
                  else { return }
            if signal.hasPrefix("diagnostic-copy:") {
                self.copyDiagnostics(signal, page: page)
                return
            }
            guard LoginItem.accepts(signal.hasPrefix("mac-lock-") ? "login-on" : signal, page: page.url, port: self.port)
                else { return }
            if signal == "mac-lock-on" || signal == "mac-lock-off" {
                self.updateLockControl(enabled: signal == "mac-lock-on", page: page)
                return
            }
            let state = LoginItem.current()?.request(signal) ?? .unsupported
            page.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('mouseroam-login',{detail:state}))",
                arguments: ["state": state.rawValue], in: nil, in: .page)
        }
        messages.receive = { [weak self] signal in self?.pageSignal(signal) }
        configuration.userContentController.add(messages,name:"launch")
        let webView = WKWebView(frame: frame, configuration: configuration)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        window.contentView = stage
        webView.frame = window.contentLayoutRect
        webView.autoresizingMask = [.width,.height]
        stage.addSubview(webView)
        self.webView = webView
        beginSplash()
    }

    private func copyDiagnostics(_ signal: String, page: WKWebView) {
        let parts = signal.split(separator: ":", maxSplits: 2, omittingEmptySubsequences: false)
        guard parts.count == 3, parts[1].utf8.count == 16,
              parts[1].utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else { return }
        var copied = false
        defer {
            page.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('mouseroam-diagnostic-copy',{detail:{id,ok}}))",
                arguments: ["id": String(parts[1]), "ok": copied], in: nil, in: .page)
        }
        let text = parts[2]
        guard !NSApp.isHidden, !page.isHiddenOrHasHiddenAncestor, splash == nil,
              page.url?.absoluteString == "http://127.0.0.1:\(port)/#diagnostics",
              let version = Bundle.main.object(forInfoDictionaryKey: "MouseRoamVersion") as? String,
              text.utf16.count <= 8192, text.utf8.contains(10), !text.utf8.contains(0),
              text.hasPrefix("MouseRoam v\(version)") else { return }
        // Keep OS handoff local. FileClipboard applies the ordinary sharing policy
        // to this user-initiated copy and marks only received copies as transient.
        let item = NSPasteboardItem()
        guard item.setString(String(text), forType: .string) else { return }
        let board = NSPasteboard.general
        board.prepareForNewContents(with: .currentHostOnly)
        copied = board.writeObjects([item])
    }

    // The web page can only request a change. Verify the Mac owner here,
    // never on a peer and never as part of a lock-screen handoff.
    private func updateLockControl(enabled: Bool, page: WKWebView) {
        guard !updatingLockControl else { return }
        updatingLockControl = true
        Task {
            var saved = false
            defer {
                updatingLockControl = false
                page.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('mouseroam-lock',{detail:saved}))",
                    arguments: ["saved": saved], in: nil, in: .page)
            }
            let commands = LocalFileCommands(port: port)
            guard let before = try? await commands.readClipboard("settings"), let generation = before.generation else { return }
            if enabled {
                let context = LAContext()
                let reason = mrText("允许已信任设备在这台 Mac 锁屏时使用键鼠")
                guard (try? await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)) == true else { return }
            }
            guard !shuttingDown, ready, page === webView, window?.isVisible == true,
                  window?.isMiniaturized == false, LoginItem.accepts("login-on", page: page.url, port: port),
                  let body = try? JSONSerialization.data(withJSONObject: ["key":"macLockControl","value":enabled]) else { return }
            saved = (try? await commands.run("settings", json: body, generation: generation)) != nil
        }
    }

    private func pageSignal(_ signal: String) {
        guard let splash, ready, !shuttingDown, !reportingFailure,
              signal == "content-ready" || signal == "launch-error" else { return }
        // A page can paint before the worker finishes reading its credentials.
        if splash.waitingForKeychain { pendingPageSignal = signal; return }
        if signal == "content-ready" { reveal() }
        else { failed(mrText("无法启动后台，请检查本机权限和应用文件。")) }
    }

    func windowDidResize(_ notification:Notification) {
        guard let window, window.contentView === stage else { return }
        webView?.frame = window.contentLayoutRect
        splash?.titleInset = stage.bounds.height-window.contentLayoutRect.height
    }
    @objc private func screensChanged() { fitScreen() }
    private func fitScreen(cold:Bool = false) {
        guard let window, !window.styleMask.contains(.fullScreen) else { return }
        let screens = NSScreen.screens
        if !cold && screens.contains(where:{ $0.visibleFrame.contains(window.frame) }) { return }
        let pointer = screens.first { $0.frame.contains(NSEvent.mouseLocation) }
        guard let work = (pointer ?? NSScreen.main ?? screens.first)?.visibleFrame else { return }
        let w = min(work.width,window.frame.width), h = min(work.height,window.frame.height)
        let rect = NSRect(x:work.midX-w/2,y:work.midY-h/2,width:w,height:h).integral
        window.setFrame(rect,display:!cold)
    }
    private func beginSplash() {
        guard let window, let webView else { return }
        for id in [NSWindow.ButtonType.closeButton,.miniaturizeButton,.zoomButton] {
            window.standardWindowButton(id)?.isHidden = true
        }
        if window.contentView !== stage { window.contentView = stage }
        webView.frame = window.contentLayoutRect
        let cover = LaunchView(frame:stage.bounds,runtime:runtime)
        cover.titleInset = stage.bounds.height-window.contentLayoutRect.height
        cover.onTimeout = { [weak self] in self?.failed(mrText("启动超时，请检查权限或重试。")) }
        stage.addSubview(cover, positioned:.above, relativeTo:webView)
        splash = cover
    }
    private func reveal() {
        guard let window, let cover = splash else { return }
        splash = nil
        cover.stop()
        for id in [NSWindow.ButtonType.closeButton,.miniaturizeButton,.zoomButton] {
            window.standardWindowButton(id)?.isHidden = false
        }
        NSAnimationContext.runAnimationGroup { context in
            context.duration = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion ? 0 : 0.16
            cover.animator().alphaValue = 0
        } completionHandler: { cover.removeFromSuperview() }
    }
    private func checkAccess() {
        guard window != nil else { return }
        let view = PermissionGuide(inputExecutable: runtime.appendingPathComponent("target/macos/MacInput"))
        view.isHidden = true
        view.unavailable = { [weak self] in self?.failed(mrText("无法检查键鼠权限，请确认 MouseRoam 安装完整。")) }
        view.needsAccess = { [weak self, weak view] in
            guard let self, let view else { return }
            self.reveal()
            self.window?.contentView = view
        }
        view.completed = { [weak self] in
            guard let self, !self.shuttingDown, self.launcher == nil else { return }
            self.guide?.stop()
            self.guide = nil
            if self.splash == nil { self.beginSplash() }
            self.splash?.phase = mrText("正在启动本机服务…")
            self.start()
        }
        guide = view
        view.begin()
    }

    private func start(atLogin: Bool = false) {
        let child = Process()
        child.environment = ProcessInfo.processInfo.environment.merging(["CROSSSCREEN_PROTECT_PAIR":"1","CROSSSCREEN_APP_SESSION": LocalAccess.session]) { _, new in new }
        child.executableURL = node
        backgroundLaunch = atLogin
        child.arguments = [runtime.appendingPathComponent("desktop-host.mjs").path, String(port)]
            + (atLogin ? [LoginItem.argument] : [])
        child.currentDirectoryURL = runtime
        let input = Pipe()
        _ = fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
        let output = Pipe()
        child.standardInput = input
        child.standardOutput = output
        child.standardError = FileHandle.standardError
        launcher = child
        launcherInput = input
        output.fileHandleForReading.readabilityHandler = { [weak self, weak child] handle in
            let data = handle.availableData
            guard !data.isEmpty else { handle.readabilityHandler = nil; return }
            DispatchQueue.main.async { [weak self, weak child] in
                if let child, self?.launcher === child { self?.acceptReadiness(data) }
            }
        }
        child.terminationHandler = { [weak self] child in
            Task { @MainActor [weak self] in if self?.launcher === child { self?.backendClosed() } }
        }
        do { try child.run() } catch { backendClosed() }
    }

    private var startupOutput = Data()
    private func acceptReadiness(_ data: Data) {
        // The host can report authorization before or after its URL. Retain
        // only a bounded prefix of each line, including unknown diagnostics.
        for byte in data {
            guard !shuttingDown, !reportingFailure else { return }
            if byte != 10 {
                if startupOutput.count < 128 { startupOutput.append(byte) }
                continue
            }
            if startupOutput.last == 13 { startupOutput.removeLast() }
            let line = String(decoding: startupOutput, as: UTF8.self)
            startupOutput.removeAll(keepingCapacity: true)
            switch line {
            case "http://127.0.0.1:\(port)/" where !ready:
                splash?.phase = mrText("正在加载界面…")
                ready = true
                if window != nil { navigate() }
            case "keychain-wait" where !backgroundLaunch:
                splash?.waitForKeychain(true)
            case "keychain-ready" where !backgroundLaunch:
                splash?.waitForKeychain(false)
                if let signal = pendingPageSignal {
                    pendingPageSignal = nil
                    pageSignal(signal)
                }
            case "keychain-denied" where !backgroundLaunch:
                failed(mrText("未能访问设备配对。请重试并在钥匙串提示中允许访问。"), title: mrText("钥匙串授权未完成"))
            default: break
            }
        }
    }

    private func navigate() {
        var url = URLComponents(string: "http://127.0.0.1:\(port)/")!
        url.fragment = section
        if let destination = url.url {
            if loaded, let section {
                webView?.callAsyncJavaScript("location.hash = section", arguments: ["section": section], in: nil, in: .page)
            } else { webView?.load(URLRequest(url: destination)) }
            loaded = true
        }
    }

    private func backendClosed() {
        backgroundLaunch = false
        launcher = nil
        launcherInput = nil
        ready = false
        loaded = false
        pendingPageSignal = nil
        startupOutput.removeAll()
        failed(mrText("无法启动 MouseRoam，请检查应用文件和本机端口。"))
    }
    private func failed(_ reason:String, title: String = mrText("启动失败")) {
        guard !shuttingDown, !reportingFailure, let window else { return }
        reportingFailure = true
        guide?.stop()
        guide = nil
        reveal()
        webView?.stopLoading()
        try? launcherInput?.fileHandleForWriting.close()
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = reason
        alert.addButton(withTitle:mrText("重试"))
        alert.addButton(withTitle:mrText("退出"))
        alert.beginSheetModal(for:window) { [weak self] result in
            guard let self else { return }
            if result != .alertFirstButtonReturn { NSApp.terminate(nil); return }
            self.retry()
        }
    }
    private func retry(_ attempts:Int = 0) {
        guard !shuttingDown else { return }
        if launcher != nil {
            if attempts >= 50 {
                reportingFailure = false
                failed(mrText("上一次启动尚未退出，请稍后重试。"))
                return
            }
            DispatchQueue.main.asyncAfter(deadline:.now()+0.1) { [weak self] in self?.retry(attempts+1) }
            return
        }
        reportingFailure = false
        beginSplash()
        checkAccess()
    }

    func close() {
        shuttingDown = true
        splash?.stop()
        NotificationCenter.default.removeObserver(self)
        guide?.stop()
        try? launcherInput?.fileHandleForWriting.close()
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let url = navigationAction.request.url
        let local = url?.scheme == "http" && url?.host == "127.0.0.1" && url?.port == Int(port)
        decisionHandler(local && navigationAction.targetFrame != nil ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        guard frame.securityOrigin.host == "127.0.0.1", frame.securityOrigin.port == Int(port), let window else {
            completionHandler(nil)
            return
        }
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.beginSheetModal(for: window) { result in completionHandler(result == .OK ? panel.urls : nil) }
    }
}

#if PAIR_STORE_WINDOW_TESTS
// Exercise the real pipes, splash and retry without bringing a window to the
// front. The fixture cancels all WebKit navigation before any network access.
extension DesktopWindow {
    func startHiddenFixture(_ delegate: WKNavigationDelegate) {
        makeWindow()
        webView?.navigationDelegate = delegate
        checkAccess()
    }
    var fixtureSplash: LaunchView? { splash }
    var fixtureReady: Bool { ready }
    var fixtureFailed: Bool { reportingFailure }
    var fixtureStopped: Bool { launcher == nil }
    var fixtureSheet: NSWindow? { window?.attachedSheet }
    func fixturePageReady() { pageSignal("content-ready") }
    func retryFixture() {
        guard let sheet = fixtureSheet else { preconditionFailure("missing retry sheet") }
        window?.endSheet(sheet, returnCode: .alertFirstButtonReturn)
    }
}
#endif

// Independent of the main window and its navigation state. A nonactivating
// panel can accept search input without bringing the application's windows forward.
@MainActor
final class HistoryPanel: NSPanel, NSWindowDelegate, WKNavigationDelegate {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
    let ticket: UInt32
    private let port: UInt16
    private let page: WKWebView
    private var localMonitor: Any?
    private var outsideMonitor: Any?
    private var dismissed = false
    var onDismiss: (() -> Void)?

    static func placement(at point: NSPoint, in work: NSRect) -> NSRect {
        let width = min(420,work.width), height = min(470,work.height)
        let x = point.x + 10 + width <= work.maxX ? point.x + 10 : point.x - width - 10
        let y = point.y - 10 - height >= work.minY ? point.y - 10 - height : point.y + 10
        return NSRect(x:max(work.minX,min(work.maxX-width,x)), y:max(work.minY,min(work.maxY-height,y)),
                      width:width,height:height)
    }

    init(port: UInt16, ticket: UInt32, frame: NSRect) {
        self.port = port
        self.ticket = ticket
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let messages = LaunchMessages()
        let source = """
        if(location.origin==='http://127.0.0.1:\(port)'){
          window.crossScreenSession='\(LocalAccess.session)';
          window.mouseRoamHistoryPopup=\(ticket);
        }
        """
        configuration.userContentController.addUserScript(WKUserScript(source:source,injectionTime:.atDocumentStart,forMainFrameOnly:true))
        configuration.userContentController.add(messages,name:"historyPanel")
        page = WKWebView(frame:NSRect(origin:.zero,size:frame.size), configuration:configuration)
        super.init(contentRect:frame,styleMask:[.borderless,.nonactivatingPanel],backing:.buffered,defer:false)
        isReleasedWhenClosed = false
        hidesOnDeactivate = false
        becomesKeyOnlyIfNeeded = false
        level = .floating
        collectionBehavior = [.moveToActiveSpace,.fullScreenAuxiliary,.transient]
        title = mrText("MouseRoam · 剪贴板历史")
        isOpaque = false
        backgroundColor = .clear
        hasShadow = true
        let root = NSView(frame:page.frame)
        root.wantsLayer = true
        root.layer?.cornerRadius = 18
        root.layer?.masksToBounds = true
        root.layer?.backgroundColor = NSColor.windowBackgroundColor.cgColor
        page.autoresizingMask = [.width,.height]
        root.addSubview(page)
        contentView = root
        delegate = self
        page.navigationDelegate = self
        messages.receive = { [weak self] signal in
            if signal == "history-close" { self?.dismiss() }
        }
    }

    func present() {
        let clicks: NSEvent.EventTypeMask = [.leftMouseDown,.rightMouseDown,.otherMouseDown]
        localMonitor = NSEvent.addLocalMonitorForEvents(matching:clicks.union(.keyDown)) { [weak self] event in
            guard let self else { return event }
            if event.type == .keyDown {
                if event.keyCode == 53 && self.isKeyWindow { self.dismiss(); return nil }
            } else if event.window !== self && event.window?.parent !== self { self.dismiss() }
            return event
        }
        outsideMonitor = NSEvent.addGlobalMonitorForEvents(matching:clicks) { [weak self] _ in self?.dismiss() }
        makeKeyAndOrderFront(nil)
        makeFirstResponder(page)
        page.load(URLRequest(url:URL(string:"http://127.0.0.1:\(port)/#clipboard-history")!))
    }

    func dismiss() {
        guard !dismissed else { return }
        dismissed = true
        if let localMonitor { NSEvent.removeMonitor(localMonitor) }
        if let outsideMonitor { NSEvent.removeMonitor(outsideMonitor) }
        localMonitor = nil
        outsideMonitor = nil
        delegate = nil
        orderOut(nil)
        page.stopLoading()
        page.configuration.userContentController.removeScriptMessageHandler(forName:"historyPanel")
        onDismiss?()
        onDismiss = nil
    }

    func windowDidResignKey(_ notification:Notification) { dismiss() }
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let url = action.request.url
        let local = url?.scheme=="http" && url?.host=="127.0.0.1" && url?.port==Int(port)
        decisionHandler(local && action.targetFrame?.isMainFrame==true ? .allow : .cancel)
    }
}
