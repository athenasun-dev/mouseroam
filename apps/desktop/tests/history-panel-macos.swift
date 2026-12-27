// SPDX-License-Identifier: MPL-2.0
import AppKit
import WebKit

@main
struct HistoryPanelCheck {
    @MainActor static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let work = NSRect(x:-1440,y:-250,width:1440,height:900)
        for point in [NSPoint(x:-1439,y:649), NSPoint(x:-5,y:-248),NSPoint(x:-800,y:150)] {
            let frame = HistoryPanel.placement(at:point,in:work)
            precondition(work.contains(frame) && !frame.contains(point))
        }
        let small = NSRect(x:0,y:0,width:360,height:410)
        precondition(HistoryPanel.placement(at:.zero,in:small)==small)
        let port = UInt16(CommandLine.arguments[1])!
        let hidden = NSWindow(contentRect:NSRect(x:0,y:0,width:200,height:150),styleMask:.titled,backing:.buffered,defer:false)
        let frame = HistoryPanel.placement(at:NSEvent.mouseLocation,in:NSScreen.main!.visibleFrame)
        Task { @MainActor in
            for ticket: UInt32 in 1...3 {
                let panel = HistoryPanel(port:port,ticket:ticket,frame:frame)
                panel.alphaValue = 0.01
                var dismissed = 0
                panel.onDismiss = { dismissed += 1 }
                panel.present()
                let web = panel.contentView!.subviews.first as! WKWebView
                func check(_ script:String) async -> Bool {
                    for _ in 0..<60 {
                        if let flag = try? await web.evaluateJavaScript(script) as? Bool, flag { return true }
                        try? await Task.sleep(for:.milliseconds(60))
                    }
                    return false
                }
                let ready = await check("""
                document.querySelector('#clipboard-history-dialog')?.open &&
                document.querySelector('main').offsetWidth===0 &&
                document.querySelector('.clip-header img').naturalWidth>0 &&
                !!document.querySelector('[data-history-id]')
                """)
                guard ready, panel.isKeyWindow, !hidden.isVisible else {
                    print("FAIL ready",ready,"key",panel.isKeyWindow,"main",hidden.isVisible); exit(1)
                }
                switch ticket {
                case 1:
                    _ = try? await web.evaluateJavaScript("document.querySelector('[data-history-id]').click()")
                    let picked = await check("""
                    document.querySelector('#clipboard-history-message').textContent ===
                        (\(CommandLine.arguments[2]))[document.documentElement.lang]
                    """)
                    guard picked else {exit(2)}
                    panel.dismiss()
                case 2:
                    let event = NSEvent.keyEvent(with:.keyDown,location:.zero,modifierFlags:[],timestamp:0,
                        windowNumber:panel.windowNumber,context:nil,characters:"\u{1b}",charactersIgnoringModifiers:"\u{1b}",isARepeat:false,keyCode:53)!
                    app.postEvent(event,atStart:true)
                default:
                    let event = NSEvent.mouseEvent(with:.leftMouseDown,location:.zero,modifierFlags:[],timestamp:0,
                        windowNumber:hidden.windowNumber,context:nil,eventNumber:1,clickCount:1,pressure:1)!
                    app.postEvent(event,atStart:true)
                }
                try? await Task.sleep(for:.milliseconds(150))
                guard !panel.isVisible, !hidden.isVisible, dismissed==1 else { print("FAIL dismissal",ticket);exit(3) }
            }
            print("PASS: native Mac history panel, clipping, repeated open, selection, Esc and outside click")
            exit(0)
        }
        app.run()
    }
}
