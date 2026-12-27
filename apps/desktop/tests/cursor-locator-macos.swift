// SPDX-License-Identifier: MPL-2.0
import AppKit

// Build with CursorLocator.swift in an isolated directory containing the
// ten packaged atlases. No event tap, real pointer samples, or injection.
@main
struct CursorLocatorCheck {
    static let skins: [LocatorSkin] = [.black, .orangeWhite, .shorthair, .siamese, .oddWhite, .tuxedo,
                                       .ragdoll, .bengal, .lihua, .ring]

    static func artwork(_ file: URL) {
        precondition(LocatorSkin(command: "cursor-locator 0") == .off)
        precondition(LocatorSkin(command: "cursor-locator 1") == .black)
        precondition(LocatorSkin.off.file(beside: file) == nil)
        for bad in ["", " 1", "1 ", "1 off", "1 ring ", "1  black", "0 ring", "1 Ring", "1 ../ring",
                    "1 black.png", "1 black\u{0}", "1 black extra", "1 ../../CursorLocator.png"] {
            precondition(LocatorSkin(command: "cursor-locator " + bad) == nil)
        }
        let rect = CGRect(x: 0, y: 0, width: 192, height: 192)
        let alpha = CGContext(data: nil, width: 192, height: 192, bitsPerComponent: 8,
                              bytesPerRow: 192, space: CGColorSpaceCreateDeviceGray(),
                              bitmapInfo: CGImageAlphaInfo.alphaOnly.rawValue)!
        for skin in skins {
            precondition(LocatorSkin(command: "cursor-locator 1 " + skin.rawValue) == skin)
            guard let path = skin.file(beside: file), let tiles = LocatorFrame.load(path) else {
                fatalError("Missing or malformed atlas for \(skin)")
            }
            precondition(tiles.count == 72 && tiles.allSatisfy { $0.width == 192 && $0.height == 192 })
            precondition(LocatorFrame.isRipple(tiles[0]) == (skin == .ring))
            for (index, tile) in tiles.enumerated() where index >= 4 {
                alpha.clear(rect)
                alpha.draw(tile, in: rect)
                let pixels = UnsafeBufferPointer(start: alpha.data!.assumingMemoryBound(to: UInt8.self), count: 192 * 192)
                precondition(pixels.contains { $0 >= (index > 60 ? 1 : 96) }, "\(skin) blank frame \(index)")
                if skin == .black && (index == frame(0)!.index || index == frame(0, reduced: true)!.index) {
                    precondition(pixels.filter { $0 > 180 }.count > 100)
                }
            }
        }
    }

    static func frame(_ time: Double, _ point: CGPoint = CGPoint(x: -90, y: 50),
                      reduced: Bool = false, mirrored: Bool = false, ring: Bool = false) -> LocatorFrame? {
        LocatorFrame(elapsed: time, reduced: reduced, point: point,
                     screen: CGRect(x: -1920, y: -420, width: 1920, height: 1080),
                     primaryHeight: 1080, wasMirrored: mirrored, ring: ring)
    }

    static func geometry() {
        precondition(frame(-0.001, ring: true) == nil && frame(0.720, ring: true) == nil)
        var previous = 0.0
        for ms in 0..<720 {
            let time = Double(ms) / 1000
            let moving = frame(time, ring: true)!
            let reduced = frame(time, reduced: true, ring: true)!
            precondition(moving.index == ms / 10 && reduced.index == 18)
            precondition(moving.opacity == reduced.opacity && moving.opacity > 0)
            precondition(ms <= 86 ? moving.opacity >= previous : moving.opacity < previous)
            if ms == 0 { precondition(moving.opacity == 0.62) }
            if ms >= 56 && ms <= 86 { precondition(abs(moving.opacity - 0.98) < 0.00001) }
            previous = moving.opacity
        }
        precondition(frame(0)?.index == 4)
        precondition(frame(0.025)?.index == 5)
        precondition(frame(0.105)?.index == 8)
        precondition(frame(0.2)?.index == 12)
        for index in 12..<72 {
            precondition(frame((Double(index) + 0.5) / 60)?.index == index)
        }
        precondition(frame(-0.001) == nil && frame(1.2) == nil)
        precondition(frame(0, reduced: true)?.index == 18)
        precondition(frame(0.29, reduced: true)?.opacity == 1)
        precondition(abs(frame(1.0, reduced: true)!.opacity - 0.5) < 0.001)
        var mirrored = false
        for (distance, expected) in [(54, false), (18, true), (55, true), (69, true), (70, false)] {
            let point = CGPoint(x: -distance, y: -315)
            let pose = frame(0.2, point, mirrored: mirrored)!
            mirrored = pose.mirrored
            precondition(mirrored == expected)
            precondition(pose.origin.x + (expected ? 60 : 36) == point.x)
            precondition(pose.origin.y + 56 == 1080 - point.y)
            precondition(pose.quartzOrigin.y + 40 == point.y)
        }
    }

    static func playback() {
        var attempt = LocatorPlayback()
        precondition(attempt.expiry(at: 320, ring: true) == nil)
        precondition(attempt.expiry(at: 321, ring: true) == .timeout)
        for ms in stride(from: 0, through: 500, by: 50) { _ = attempt.submit(at: ms) }
        precondition(attempt.expiry(at: 720, ring: true) == .timeout)
        _ = attempt.submit(at: 520)
        precondition(attempt.expiry(at: 719, ring: true) == nil)
        precondition(attempt.expiry(at: 720, ring: true) == .completed)
        attempt = LocatorPlayback()
        precondition(attempt.cancellation == .cancelled)
        precondition(attempt.expiry(at: 800) == nil)
        precondition(attempt.expiry(at: 801) == .timeout)
        // No matter how late the first draw call, a fading tile alone is
        // never sufficient evidence that a user saw the locator.
        precondition(attempt.expiry(at: 1199) == .timeout)
        for stop in [25, 105] {
            attempt = LocatorPlayback()
            for ms in stride(from: 0, to: stop, by: 17) {
                precondition(attempt.submit(at: ms) == (ms == 0))
            }
            precondition(attempt.cancellation == .interrupted)
            precondition(attempt.expiry(at: 1200) == .timeout)
        }
        for first in [0, 200, 201, 450] {
            attempt = LocatorPlayback()
            for ms in stride(from: first, to: 1200, by: 17) {
                precondition(attempt.expiry(at: ms) == nil)
                precondition(attempt.submit(at: ms) == (ms == first))
            }
            precondition(attempt.expiry(at: 1200) == (first <= 200 ? .completed : .recovered))
        }
        for sparse in [[0], [0, 1190], [0, 10, 20, 30, 40, 1100],
                       [0, 100, 200, 300, 400, 999], [750, 800, 850, 900, 950, 1000]] {
            attempt = LocatorPlayback()
            for ms in sparse { _ = attempt.submit(at: ms) }
            precondition(attempt.expiry(at: 1200) == .timeout)
        }
        for error in [LocatorResult.position, .draw, .window] {
            attempt = LocatorPlayback()
            attempt.miss(error)
            precondition(attempt.expiry(at: 801) == error)
            attempt = LocatorPlayback()
            precondition(attempt.submit(at: 0))
            attempt.miss(error)
            precondition(attempt.expiry(at: 1200) == error)
            attempt = LocatorPlayback()
            precondition(attempt.submit(at: 0))
            attempt.miss(error)
            for ms in stride(from: 250, to: 1200, by: 17) {
                precondition(!attempt.submit(at: ms))
            }
            precondition(attempt.expiry(at: 1200) == .recovered)
        }
    }

    @MainActor static func main() {
        geometry()
        playback()
        let file = URL(fileURLWithPath: CommandLine.arguments[0]).deletingLastPathComponent()
            .appendingPathComponent("CursorLocator.png")
        artwork(file)

        // Use the adapter's run-loop mode and park the nonactivating panel
        // well outside all displays. A fake point provider drives the follow.
        // Quartz flips window bounds relative to the real main display.
        let height = CGDisplayBounds(CGMainDisplayID()).height
        let main = CGRect(x: -16600, y: -16400, width: 1200, height: height)
        let left = CGRect(x: main.minX - 1600, y: main.minY - 120, width: 1600, height: 1050)
        let bottom = CGRect(x: main.minX + 200, y: main.maxY, width: 800, height: 600)
        let center = CGPoint(x: main.midX, y: main.midY)
        let leftPoint = CGPoint(x: main.minX - 1, y: main.midY)
        let bottomPoint = CGPoint(x: main.midX, y: main.maxY)
        var point = center
        var samples = 0
        var reports = [String]()
        func report(_ source: LocatorSource, _ result: LocatorResult) {
            reports.append(source.rawValue + " " + result.rawValue)
        }
        func expect(_ records: [String], line: UInt = #line) {
            precondition(reports == records, "unexpected diagnostics \(reports)", line: line)
            reports.removeAll()
        }
        var frozenReads = 0
        var windows = Set<Int>()
        let locator = CursorLocator(report: report, readOrigin: { panel in
            windows.insert(panel.windowNumber)
            if frozenReads > 0 {
                frozenReads -= 1
                return .zero
            }
            return panel.serverOrigin()
        }, samplePosition: { samples += 1; return point })
        locator.configureDisplays([main, left, bottom])
        precondition(!NSScreen.screens.contains { $0.frame.minX < -15000 })
        let panel = NSApplication.shared.windows.compactMap { $0 as? LocatorPanel }.first!
        precondition(panel.ignoresMouseEvents && !panel.canBecomeMain && !panel.canBecomeKey)
        precondition(!panel.isVisible && !panel.isOpaque && panel.styleMask.contains(.nonactivatingPanel))
        func tick(_ seconds: Double) {
            CFRunLoopRunInMode(.defaultMode, seconds, false)
        }
        func waitFor(_ condition: () -> Bool, line: UInt = #line) {
            let until = ProcessInfo.processInfo.systemUptime + 2
            while !condition() && ProcessInfo.processInfo.systemUptime < until { tick(0.01) }
            precondition(condition(), "asynchronous load or draw timeout", line: line)
        }
        func move(_ next: CGPoint, dragging: Bool = false) {
            point = next
            locator.move(to: point, dragging: dragging)
        }
        waitFor { locator.loadedSkin == .black }
        locator.land(at: point, from: .remote)
        locator.cancel()
        tick(0.05)
        precondition(!panel.isVisible && samples == 0)
        expect(["remote cancelled"])
        // Before the first remote delta the system may still report the
        // previous display. Hold the accepted landing instead of jumping back.
        point = leftPoint
        locator.land(at: center, from: .remote)
        tick(0.26)
        precondition(panel.frame.minX == center.x - 36 && samples == 0)
        locator.cancel()
        tick(0.04)
        expect(["remote shown", "remote interrupted"])
        // Local returns may still sample the system until a move arrives.
        point = center
        locator.land(at: point, from: .returning)
        tick(0.12)
        expect(["return shown"])
        precondition(panel.isVisible && !panel.isKeyWindow && samples > 0)
        point.x += 200
        tick(0.1)
        precondition(panel.frame.minX == point.x - 36)
        locator.configure(.off)
        tick(0.05)
        precondition(!panel.isVisible)
        expect(["return interrupted"])
        locator.land(at: point, from: .remote)
        move(leftPoint)
        tick(0.05)
        expect(["remote disabled", "local disabled"])
        precondition(!panel.isVisible)
        locator.configure(.black)
        waitFor { locator.loadedSkin == .black }
        move(leftPoint)
        move(center, dragging: true)
        move(center)
        locator.land(at: leftPoint, from: .remote, dragging: true)
        move(leftPoint)
        tick(0.05)
        expect(["local drag", "remote drag"])
        precondition(!panel.isVisible)

        // The injected pointer can move while Quartz keeps returning the
        // original landing. Use independent sources to catch stationary panels.
        for screens in [[main], [main, left]] {
            for source in [LocatorSource.remote, .returning] {
                locator.configureDisplays(screens)
                point = center
                let initialSamples = samples
                locator.land(at: center, from: source)
                for i in 1...12 {
                    let next = CGPoint(x: center.x + CGFloat(i * 20), y: center.y - CGFloat(i * 9))
                    locator.move(to: center, dragging: false)
                    locator.move(to: next, dragging: false)
                    tick(0.04)
                    precondition(panel.isVisible && panel.frame.minX == next.x - 36)
                    precondition(panel.frame.minY == main.height - next.y - 56)
                }
                let held = panel.frame.origin
                locator.move(to: .zero, dragging: false) // Outside all displays
                tick(0.09)
                precondition(samples == initialSamples && panel.frame.origin == held)
                expect([source.rawValue + " shown"])
                locator.cancel()
                tick(0.04)
                expect([source.rawValue + " interrupted"])
                precondition(!panel.isVisible)
            }
        }
        // A remote move across a local seam starts a new animation, still
        // driven by the same remote mouse. A drag cannot replay that move.
        point = center
        locator.land(at: center, from: .remote)
        locator.move(to: leftPoint, dragging: false)
        let onLeft = CGPoint(x: left.midX, y: left.midY)
        locator.move(to: onLeft, dragging: false)
        tick(0.1)
        precondition(panel.frame.minX == onLeft.x - 36)
        expect(["remote cancelled", "local shown"])
        locator.move(to: onLeft, dragging: true)
        locator.move(to: onLeft, dragging: false)
        tick(0.05)
        expect(["local interrupted"])
        precondition(!panel.isVisible)

        // Reconfiguration, gaps, mirrored and single displays never trigger.
        locator.configureDisplays([main])
        move(center)
        move(leftPoint)
        locator.configureDisplays([main, main])
        move(center)
        move(CGPoint(x: main.minX, y: main.minY))
        locator.configureDisplays([main, left, bottom])
        move(leftPoint)
        move(.zero)
        move(leftPoint)
        expect([])
        for (index, destination) in [CGPoint(x: main.minX, y: main.midY), bottomPoint, center, leftPoint].enumerated() {
            move(destination)
            move(destination)
            tick(0.09)
            expect(index == 0 ? ["local shown"] : ["local interrupted", "local shown"])
        }
        // A remote arrival or restore reseeds the baseline even when placed
        // on a different monitor. Neither generates another local animation.
        locator.land(at: center, from: .returning)
        move(center)
        tick(0.09)
        expect(["local interrupted", "return shown"])
        locator.seed(at: leftPoint)
        move(leftPoint)
        locator.configureDisplays([main, left, bottom])
        move(bottomPoint)
        tick(0.05)
        expect(["return interrupted"])
        precondition(!panel.isVisible)
        move(center)
        move(leftPoint)
        move(center)
        tick(0.7)
        expect(["local cancelled", "local cancelled", "local shown"])
        locator.land(at: point, from: .remote)
        tick(0.7)
        precondition(panel.isVisible)
        tick(0.65)
        expect(["local interrupted", "remote shown", "remote completed"])
        precondition(!panel.isVisible)
        let idleSamples = samples
        tick(0.1)
        precondition(samples == idleSamples)
        // Temporary loss of the position sample recovers on the same clock.
        // A sustained loss after a good frame must supersede the start report.
        locator.land(at: center, from: .returning)
        tick(0.1)
        point = .zero
        tick(0.25)
        precondition(!panel.isVisible)
        point = center
        tick(0.15)
        precondition(panel.isVisible)
        tick(0.8)
        expect(["return shown", "return recovered"])
        precondition(!panel.isVisible)
        // If the OS orders the nonactivating panel out, the same animation
        // must bring it back without a second start event or timer extension.
        locator.land(at: center, from: .local)
        tick(0.1)
        panel.orderOut(nil)
        tick(0.1)
        precondition(panel.isVisible)
        tick(1.1)
        expect(["local shown", "local recovered"])
        precondition(!panel.isVisible)
        locator.land(at: center, from: .returning)
        tick(0.1)
        point = .zero
        tick(1.2)
        expect(["return shown", "return position"])
        precondition(!panel.isVisible)
        locator.land(at: .zero, from: .remote)
        expect(["remote position"])
        locator.land(at: center, from: .remote)
        Thread.sleep(forTimeInterval: 1.21)
        tick(0.05)
        expect(["remote timeout"])
        for skin in skins {
            locator.configure(skin)
            waitFor { locator.loadedSkin == skin }
            precondition(!panel.isVisible)
        }
        locator.land(at: center, from: .remote)
        tick(0.11)
        precondition(panel.isVisible && panel.alphaValue > 0.8)
        move(CGPoint(x: center.x + 85, y: center.y))
        tick(0.36)
        precondition(panel.isVisible && panel.alphaValue < 0.55 && panel.frame.minX == center.x + 85 - 36)
        tick(0.32)
        precondition(!panel.isVisible)
        expect(["remote shown", "remote completed"])
        // Changing the visible effect interrupts it. Repeating a setting
        // during playback does nothing and delayed loads cannot replay it.
        locator.land(at: center, from: .remote)
        tick(0.1)
        locator.configure(.ring)
        tick(0.05)
        precondition(panel.isVisible)
        locator.configure(.siamese)
        locator.configure(.bengal)
        locator.configure(.off)
        tick(0.2)
        precondition(!panel.isVisible && locator.loadedSkin == nil)
        expect(["remote shown", "remote interrupted"])
        locator.configure(.oddWhite)
        locator.configure(.tuxedo)
        locator.configure(.lihua)
        locator.land(at: center, from: .remote)
        locator.move(to: CGPoint(x: center.x + 80, y: center.y), dragging: false)
        waitFor { locator.loadedSkin == .lihua && panel.isVisible }
        precondition(panel.frame.minX == center.x + 80 - 36)
        locator.configure(.ring)
        waitFor { locator.loadedSkin == .ring && !panel.isVisible }
        expect(["remote shown", "remote interrupted"])
        let initial = CursorLocator(report: report)
        initial.configure(.orangeWhite)
        waitFor { initial.loadedSkin == .orangeWhite }
        let fallback = CursorLocator(artwork: file.appendingPathExtension("missing"), report: report)
        waitFor { fallback.loadedSkin == .ring }
        fallback.configureDisplays([main])
        fallback.land(at: center, from: .remote)
        tick(0.81)
        expect(["remote shown", "remote completed"])
        // Wake or reconfiguration invalidates even an identical layout. The
        // first landing must use a fresh panel. One stale server sample is OK.
        locator.configure(.black)
        waitFor { locator.loadedSkin == .black }
        windows.removeAll()
        locator.invalidateWindow()
        locator.configureDisplays([main])
        frozenReads = 1
        locator.land(at: center, from: .remote)
        tick(1.28)
        precondition(windows.count == 1 && !windows.contains(panel.windowNumber))
        expect(["remote shown", "remote completed"])
        // Stuck window metadata despite successful draws requires a bounded
        // rebuild on the same clock. Persistent failure cannot be completed.
        for stuck in [false, true] {
            windows.removeAll()
            frozenReads = stuck ? 100 : 3
            locator.land(at: center, from: .remote)
            for i in 1...12 {
                locator.move(to: CGPoint(x: center.x + CGFloat(i * 10), y: center.y), dragging: false)
                tick(0.04)
            }
            precondition(windows.count == 2)
            if stuck {
                precondition(NSApplication.shared.windows.allSatisfy { !($0 is LocatorPanel) || !$0.isVisible })
            }
            tick(0.8)
            expect(["remote shown", stuck ? "remote position" : "remote recovered"])
        }
        frozenReads = 0
        locator.land(at: center, from: .returning)
        point = center
        tick(1.28)
        expect(["return shown", "return completed"])
        let unavailable = CursorLocator(artwork: file.appendingPathComponent("missing"), report: report)
        waitFor { !reports.isEmpty }
        unavailable.land(at: center, from: .remote)
        expect(["startup asset", "remote asset"])
        print("PASS: 10 × 72 atlas tiles, skin selection and fallback, opaque start, click-through, follow, idle, display transitions, reseed, drag, toggle, rapid reversal, interruption, completion, recovery and faults")
    }
}
