// SPDX-License-Identifier: MPL-2.0
import AppKit
import WebKit

@MainActor
final class LaunchView: NSView {
    private let mountain: NSImage?
    private let logo: NSImage?
    private let began = ProcessInfo.processInfo.systemUptime
    private let reduce = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
    private var ticker: Timer?
    private var slow = false
    private var timeoutAt: Double = 15
    private(set) var waitingForKeychain = false
    var titleInset: CGFloat = 0
    var phase = mrText("正在检查键鼠权限…")
    var onTimeout: (() -> Void)?

    init(frame: NSRect, runtime: URL) {
        mountain = NSImage(contentsOf:runtime.appendingPathComponent("ui/dawn.jpg"))
        logo = NSImage(contentsOf:runtime.appendingPathComponent("ui/mo.png"))
        super.init(frame:frame)
        autoresizingMask = [.width,.height]
        wantsLayer = true
        setAccessibilityLabel(mrText("MouseRoam 正在启动"))
        ticker = Timer.scheduledTimer(withTimeInterval:reduce ? 0.25 : 1.0/25, repeats:true) { [weak self] timer in
            MainActor.assumeIsolated {
                guard let self else { timer.invalidate(); return }
                let t = self.elapsed
                if t >= 3 && !self.slow {
                    self.slow = true
                    self.window?.standardWindowButton(.closeButton)?.isHidden = false
                }
                if !self.waitingForKeychain && t >= self.timeoutAt { self.stop(); self.onTimeout?(); return }
                if self.window?.isVisible == true { self.needsDisplay = true }
            }
        }
    }
    required init?(coder: NSCoder) { fatalError() }
    private var elapsed: Double { ProcessInfo.processInfo.systemUptime - began }
    private var statusText: String { waitingForKeychain ? mrText("正在等待钥匙串授权…") : phase }
    func waitForKeychain(_ waiting: Bool) {
        guard waitingForKeychain != waiting else { return }
        waitingForKeychain = waiting
        // A human approval is not part of the service startup budget. Keep
        // animating and leave the close button usable while the prompt is open.
        if !waiting { timeoutAt = elapsed + 15 }
        setAccessibilityLabel(statusText)
        needsDisplay = true
    }
    func stop() { ticker?.invalidate(); ticker = nil }
    override func mouseDown(with event:NSEvent) { window?.performDrag(with:event) }
    override func draw(_ dirtyRect:NSRect) {
        let dark = effectiveAppearance.bestMatch(from:[.darkAqua,.aqua]) == .darkAqua
        let k = min(1,bounds.width/730,bounds.height/570)
        let viewport = NSRect(x:0,y:0,width:bounds.width,height:max(1,bounds.height-titleInset))
        let top = dark ? NSColor(srgbRed:35/255,green:38/255,blue:64/255,alpha:1)
                       : NSColor(srgbRed:237/255,green:241/255,blue:1,alpha:1)
        top.setFill()
        bounds.fill()
        NSGraphicsContext.saveGraphicsState()
        viewport.clip()
        if let mountain {
            let factor = max(viewport.width/mountain.size.width,viewport.height/mountain.size.height)
            let size = NSSize(width:mountain.size.width*factor,height:mountain.size.height*factor)
            mountain.draw(in:NSRect(x:viewport.midX-size.width/2,y:viewport.midY-size.height/2,width:size.width,height:size.height))
        }
        if dark {
            NSGradient(starting:NSColor(srgbRed:22/255,green:24/255,blue:45/255,alpha:191/255),
                       ending:NSColor(srgbRed:20/255,green:23/255,blue:55/255,alpha:204/255))?.draw(in:viewport,angle:-90)
        }
        NSGradient(starting:top,ending:top.withAlphaComponent(0))?.draw(
            in:NSRect(x:0,y:viewport.height-100,width:viewport.width,height:100),angle:-90)
        NSGraphicsContext.restoreGraphicsState()
        let t = elapsed
        let x = bounds.midX, y = bounds.midY
        let alpha = reduce ? 1 : min(1,0.4+t*5)
        let ink = dark ? NSColor.white : NSColor(srgbRed:0.08,green:0.09,blue:0.17,alpha:1)
        func text(_ string:String,_ offset:CGFloat,_ size:CGFloat,_ weight:NSFont.Weight,_ opacity:Double=1) {
            let a = NSAttributedString(string:string,attributes:[.font:NSFont.systemFont(ofSize:size*k,weight:weight),
                .foregroundColor:ink.withAlphaComponent(alpha*opacity)])
            a.draw(at:NSPoint(x:x-a.size().width/2,y:y+offset*k-a.size().height/2))
        }
        let rect = NSRect(x:x-74*k,y:y+8*k,width:148*k,height:148*k)
        logo?.draw(in:rect,from:.zero,operation:.sourceOver,fraction:alpha)
        let blink = t.truncatingRemainder(dividingBy:3.7)
        if !reduce && blink > 1.4 && blink < 1.54 {
            NSColor(white:0.096,alpha:1).setFill()
            for (a,b) in [(0.463,0.59),(0.619,0.535)] {
                NSBezierPath(ovalIn:NSRect(x:rect.minX+rect.width*(a-0.074),y:rect.minY+rect.height*(b-0.074),
                                           width:rect.width*0.148,height:rect.height*0.148)).fill()
            }
        }
        text("MouseRoam",-31,46,.bold)
        text(mrText("一只鼠标，穿越每块屏幕。还有一只猫在值班。"),-75,20,.regular,0.9)
        for i in -1...1 {
            let pulse = reduce ? 0.65 : 0.55+0.4*cos(t*5-Double(i)*1.7)
            NSColor(srgbRed:0.35,green:0.45,blue:1,alpha:pulse*alpha).setFill()
            NSBezierPath(ovalIn:NSRect(x:x+CGFloat(i*21-6)*k,y:y-127*k,width:12*k,height:12*k)).fill()
        }
        if slow || waitingForKeychain { text(statusText,-158,14,.medium) }
    }
}

@MainActor
final class LaunchMessages: NSObject, WKScriptMessageHandler {
    var receive: ((String)->Void)?
    var command: ((String, WKScriptMessage)->Void)?
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let signal = message.body as? String else { return }
        if signal.hasPrefix("login-") || signal == "mac-lock-on" || signal == "mac-lock-off" ||
            signal.hasPrefix("diagnostic-copy:") { command?(signal, message) }
        else { receive?(signal) }
    }
}
