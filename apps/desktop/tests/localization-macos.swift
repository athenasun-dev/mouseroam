// SPDX-License-Identifier: MPL-2.0
import AppKit
import WebKit

// Only the anonymous loopback server started by localization-macos.mjs is
// reachable. Do not load the installed app, open a window, or request input.
let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
guard let url = URL(string: CommandLine.arguments[1]), url.scheme == "http",
      url.host == "127.0.0.1", url.port != nil else { exit(2) }

final class Observer: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
    let url: URL
    init(_ url: URL) { self.url = url }
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let next = action.request.url
        decisionHandler(next?.scheme == url.scheme && next?.host == url.host && next?.port == url.port ? .allow : .cancel)
    }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? String else { exit(2) }
        switch body {
        case "done": exit(0)
        case "failed": exit(1)
        case "narrow": message.webView?.frame.size = NSSize(width: 540, height: 410)
        case "normal": message.webView?.frame.size = NSSize(width: 920, height: 700)
        default: print(body); fflush(stdout)
        }
    }
}
let observer = Observer(url)
let config = WKWebViewConfiguration()
config.websiteDataStore = .nonPersistent()
// An offscreen QA view has no active window. Keep its timers running like an open app.
if #available(macOS 14.0, *) { config.preferences.inactiveSchedulingPolicy = .none }
config.userContentController.add(observer, name: "qa")
let watch = """
window.faults = []
window.addEventListener('error', e => faults.push(e.message || String(e.target?.src)), true)
window.addEventListener('unhandledrejection', e => faults.push(String(e.reason)))
"""
config.userContentController.addUserScript(WKUserScript(source: watch, injectionTime: .atDocumentStart, forMainFrameOnly: true))
let view = WKWebView(frame: NSRect(x: 0, y: 0, width: 920, height: 700), configuration: config)
view.navigationDelegate = observer
view.appearance = NSAppearance(named: .darkAqua)
view.load(URLRequest(url: url))
DispatchQueue.main.asyncAfter(deadline: .now() + 150) {
    print("FAIL: WKWebView did not finish")
    exit(2)
}
app.run()
