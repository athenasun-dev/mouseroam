// SPDX-License-Identifier: MPL-2.0
import AppKit

private final class TestWindow: NSWindow {
    override var isVisible: Bool { true }
}

@main
struct AccessCheck {
    @MainActor static func main() throws {
        for listen in [true,false] {
            for post in [true,false] {
                let text = "Input Monitoring: \(listen ? "available":"missing")\nAccessibility / event posting: \(post ? "available":"missing")\n"
                let check = InputAccess(text)
                precondition(check?.listen == listen && check?.post == post)
                precondition(check?.ready == (listen && post))
            }
        }
        precondition(InputAccess("Input Monitoring: available") == nil)
        precondition(InputAccess("invalid") == nil)
        print("PASS: access guide recognizes each permission independently and rejects incomplete checks")
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        let window = TestWindow(contentRect: NSRect(x:0,y:0,width:540,height:430), styleMask:.titled, backing:.buffered, defer:false)
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("mr-access-" + UUID().uuidString)
        func fixture(_ state: String) -> Data {
            Data("#!/bin/sh\necho 'Input Monitoring: available'\necho 'Accessibility / event posting: \(state)'\n".utf8)
        }
        try fixture("missing").write(to:file,options:.withoutOverwriting)
        try FileManager.default.setAttributes([.posixPermissions:0o700],ofItemAtPath:file.path)
        let resource = URL(fileURLWithPath:file.lastPathComponent,relativeTo:file.deletingLastPathComponent())
        precondition(resource.baseURL != nil)
        let bundle = URL(fileURLWithPath:"MouseRoam.app",isDirectory:true,relativeTo:file.deletingLastPathComponent())
        let guide = PermissionGuide(inputExecutable:resource, applicationURL:bundle)
        window.contentView = guide
        let panel = AccessPanel(file:bundle)
        precondition(panel.styleMask.contains(.nonactivatingPanel) && !panel.hidesOnDeactivate)
        let size = panel.frame.size
        let work = NSRect(x:-1440,y:0,width:1440,height:900)
        for y in [10.0, 200.0] {
            let settings = NSRect(x:-1400,y:y,width:760,height:650)
            let origin = AccessPanel.placement(settings:settings,work:work,size:size)
            let rect = NSRect(origin:origin,size:size)
            precondition(work.contains(rect) && !rect.intersects(settings))
            if y == 200 { precondition(rect.maxY == settings.minY-8) }
        }
        func cardIn(_ view:NSView) -> InputFile? {
            if let card = view as? InputFile { return card }
            for child in view.subviews { if let card = cardIn(child) { return card } }
            return nil
        }
        for view in [guide,panel.contentView!] {
            view.layoutSubtreeIfNeeded()
            let card = cardIn(view)!
            precondition(card.bounds.width >= 400 && card.bounds.height == 76)
            let preview = card.dragPreview()
            precondition(preview.size.width >= 160 && preview.tiffRepresentation != nil)
            for x in [32.0,130.0,card.bounds.width-56] {
                precondition(card.hitTest(NSPoint(x:card.frame.minX+x,y:card.frame.midY)) === card)
            }
            precondition(card.file.baseURL == nil && card.file.isFileURL)
            precondition(card.file == bundle.absoluteURL && card.file != resource.absoluteURL)
            precondition(card.accessibilityLabel()?.contains("MouseRoam") == true)
            let board = NSPasteboard.withUniqueName()
            precondition(board.writeObjects([card.file as NSURL]))
            precondition(board.string(forType:.fileURL) == bundle.absoluteString)
            board.releaseGlobally()
        }
        for size in [NSSize(width:920,height:732), NSSize(width:540,height:440)] {
            window.setContentSize(size)
            guide.layoutSubtreeIfNeeded()
            let stack = guide.subviews.first!
            precondition(guide.bounds.contains(stack.frame))
            precondition(cardIn(guide)!.bounds.width >= min(620,size.width-40))
        }
        panel.dismissHelp()
        print("PASS: whole drag card hit testing, file URL, nonactivating panel and secondary display placement")
        guide.isHidden = true
        var granted = false
        guide.completed = {
            precondition(granted)
            guide.stop()
            print("PASS: visible help automatically continues after the simulated grant")
            exit(0)
        }
        guide.begin()
        DispatchQueue.main.asyncAfter(deadline:.now()+1) {
            precondition(!guide.isHidden)
            try! fixture("available").write(to:file)
            granted = true
        }
        DispatchQueue.main.asyncAfter(deadline:.now()+6) { exit(1) }
        withExtendedLifetime(window) { app.run() }
    }
}
