// SPDX-License-Identifier: MPL-2.0
import AppKit
import WebKit

// Uses a temporary launcher and simulated permission probe, never the installed app.
@main
struct LaunchTest {
    @MainActor static func main() throws {
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        let fs = FileManager.default
        let source = URL(fileURLWithPath:fs.currentDirectoryPath)
        let sandbox = fs.temporaryDirectory.appendingPathComponent("mr-start-"+UUID().uuidString)
        let bin = sandbox.appendingPathComponent("target/macos")
        try fs.createDirectory(at:bin,withIntermediateDirectories:true)
        try fs.createSymbolicLink(at:sandbox.appendingPathComponent("ui"),withDestinationURL:source.appendingPathComponent("ui"))
        let command = CommandLine.arguments[2]
        let check = command == "permission" ? "missing" : "available"
        let probe = "#!/bin/sh\necho 'Input Monitoring: available'\necho 'Accessibility / event posting: \(check)'\n"
        let file = bin.appendingPathComponent("MacInput")
        try probe.write(to:file,atomically:false,encoding:.utf8)
        try fs.setAttributes([.posixPermissions:0o700],ofItemAtPath:file.path)
        if command=="auto" {
            try Data(#"{"role":"guest","address":"auto"}"#.utf8)
                .write(to:sandbox.appendingPathComponent("settings.json.launch.json"))
        }
        let host = source.appendingPathComponent("desktop-host.mjs").absoluteString
        let script = """
        process.env.CROSSSCREEN_SETTINGS_FILE=process.cwd()+'/settings.json';
        process.env.CROSSSCREEN_DESKTOP_LOOPBACK='1';
        process.env.CROSSSCREEN_DESKTOP_ADAPTER=process.cwd()+'/target/macos/MacInput';
        process.env.CROSSSCREEN_DESKTOP_PET='';
        \(command == "slow" ? "await new Promise(done=>setTimeout(done,3650));" : "")
        \(command == "retry" ? "import fs from 'node:fs'; if(!fs.existsSync('once')) {fs.writeFileSync('once','1');process.exit(1)}" : "")
        await import('\(host)');
        """
        try script.write(to:sandbox.appendingPathComponent("desktop-host.mjs"),atomically:false,encoding:.utf8)
        let desktop = DesktopWindow(port:UInt16.random(in:48000...58000), runtime:sandbox,
            node:URL(fileURLWithPath:CommandLine.arguments[1]))
        desktop.show()
        let window=app.windows.first { $0.title=="MouseRoam" }!
        window.alphaValue = 0
        let frame=window.frame
        let viewport=window.contentLayoutRect
        let web=window.contentView!.subviews.compactMap { $0 as? WKWebView }.first!
        precondition(web.frame==viewport)
        let observer=web.observe(\.frame, options:[.new]) { _, change in
            precondition(change.newValue==viewport, "Web viewport resized during startup")
        }
        let work=window.screen!.visibleFrame
        precondition(abs(frame.midX-work.midX)<2 && abs(frame.midY-work.midY)<2)
        precondition(window.styleMask.contains(.fullSizeContentView))
        precondition(window.standardWindowButton(.closeButton)?.isHidden == true)
        precondition(window.contentView?.subviews.contains(where:{$0 is LaunchView})==true)
        if command=="retry" {
            DispatchQueue.main.asyncAfter(deadline:.now()+1) {
                guard let sheet=window.attachedSheet else { fatalError("No retry sheet") }
                func findRetry(_ view:NSView)->NSButton? {
                    if let button=view as? NSButton,button.title=="重试" {return button}
                    for v in view.subviews { if let b=findRetry(v) {return b} }
                    return nil
                }
                guard let button=findRetry(sheet.contentView!) else {fatalError("No retry button")}
                button.performClick(nil)
            }
        }
        if command=="slow" {
            DispatchQueue.main.asyncAfter(deadline:.now()+3.25) {
                precondition(window.standardWindowButton(.closeButton)?.isHidden==false)
                precondition(window.styleMask.contains(.fullSizeContentView))
            }
        }
        DispatchQueue.main.asyncAfter(deadline:.now()+(command=="slow" ? 6.5:4)) {
            observer.invalidate()
            precondition(window.styleMask.contains(.fullSizeContentView))
            precondition(window.contentLayoutRect==viewport && web.frame==viewport)
            precondition(window.contentView?.subviews.contains(where:{$0 is LaunchView})==false)
            print("Stable viewport",viewport.size)
            precondition(window.standardWindowButton(.closeButton)?.isHidden==false)
            precondition(window.frame==frame)
            if command=="permission" {
                precondition(window.contentView is PermissionGuide)
            } else {
                precondition(window.contentView?.subviews.contains(where:{$0 is WKWebView})==true)
            }
            window.setFrameOrigin(NSPoint(x:frame.minX+5,y:frame.minY-5))
            let moved=window.frame
            window.orderOut(nil)
            desktop.show()
            precondition(window.frame==moved)
            let finish = {
                print("PASS: centered splash, stable frame, controls and restore [\(command)]")
                desktop.close()
                exit(0)
            }
            if let web = window.contentView?.subviews.first(where:{$0 is WKWebView}) as? WKWebView {
                let checkPage = command=="auto" ? "document.querySelector('.desktop-window') !== null && !document.querySelector('#page-devices').hidden" :
                    "!document.querySelector('main').hidden && !document.querySelector('#setup-form').hidden"
                web.evaluateJavaScript(checkPage) { answer,_ in
                    precondition(answer as? Bool == true)
                    finish()
                }
            } else {finish()}
        }
        DispatchQueue.main.asyncAfter(deadline:.now()+10) { exit(1) }
        app.run()
    }
}
