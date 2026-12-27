// SPDX-License-Identifier: MPL-2.0
import AppKit
import ImageIO

enum LocatorSkin: String, Sendable {
    case off, black, orangeWhite, shorthair, siamese, oddWhite, tuxedo, ragdoll, bengal, lihua, ring

    init?(command: String) {
        if command == "cursor-locator 0" { self = .off; return }
        if command == "cursor-locator 1" { self = .black; return }
        let prefix = "cursor-locator 1 "
        guard command.hasPrefix(prefix),
              let skin = Self(rawValue: String(command.dropFirst(prefix.count))), skin != .off else { return nil }
        self = skin
    }

    // Only a known enum value can contribute to the executable-relative path.
    func file(beside black: URL) -> URL? {
        switch self {
        case .off: return nil
        case .black: return black
        default: return black.deletingLastPathComponent().appendingPathComponent("CursorLocator-\(rawValue).png")
        }
    }
}

// Shared atlas coordinates are measured from the top left at 2 pixels/point.
// Keep this calculation independent of the real cursor and the display server.
struct LocatorFrame {
    static let size: CGFloat = 96
    static func durationMS(ring: Bool) -> Int { ring ? 720 : 1200 }
    let index: Int
    let opacity: CGFloat
    let mirrored: Bool
    let origin: CGPoint
    let quartzOrigin: CGPoint

    init?(elapsed: TimeInterval, reduced: Bool, point: CGPoint, screen: CGRect,
          primaryHeight: CGFloat, wasMirrored: Bool, ring: Bool = false) {
        let ms = elapsed * 1000
        guard ms >= 0, ms < Double(Self.durationMS(ring: ring)) else { return nil }
        if ring {
            // Match the approved ripple. Reduced motion holds the radius
            // still, with the same single soft fade as the moving ripple.
            func smooth(_ from: Double, _ to: Double) -> Double {
                let t = min(1, max(0, (ms - from) / (to - from)))
                return t * t * (3 - 2 * t)
            }
            index = reduced ? 18 : Int(ms / 10)
            opacity = (0.62 + 0.36 * smooth(0, 56)) * (1 - smooth(86, 720))
        } else {
            // Start at the first opaque pose, rejoining the atlas at 200 ms.
            let moving = elapsed < 0.2 ? 4 + Int(elapsed * 40) : min(71, Int(elapsed * 60))
            index = reduced ? 18 : moving
            opacity = reduced ? min(1, (1.2 - elapsed) / 0.4) : 1
        }
        // A landing just inside the right seam would cut off the cat. Flip
        // around the tip with hysteresis, without ever moving the pointer.
        mirrored = screen.maxX - point.x < (wasMirrored ? 70 : 54)
        quartzOrigin = CGPoint(x: point.x - (mirrored ? Self.size - 36 : 36), y: point.y - 40)
        origin = CGPoint(x: quartzOrigin.x, y: primaryHeight - quartzOrigin.y - Self.size)
    }

    // Brand-free builds also ship the ripple under each pet filename. Only
    // the ripple has ink in tile zero. Check once on the decoding thread.
    static func isRipple(_ first: CGImage) -> Bool {
        guard let alpha = CGContext(data: nil, width: 192, height: 192, bitsPerComponent: 8,
                                   bytesPerRow: 192, space: CGColorSpaceCreateDeviceGray(),
                                   bitmapInfo: CGImageAlphaInfo.alphaOnly.rawValue), let data = alpha.data else { return false }
        let bounds = CGRect(x: 0, y: 0, width: 192, height: 192)
        alpha.clear(bounds)
        alpha.draw(first, in: bounds)
        return UnsafeBufferPointer(start: data.assumingMemoryBound(to: UInt8.self), count: 192 * 192).contains { $0 >= 96 }
    }

    static func load(_ file: URL) -> [CGImage]? {
        guard let source = CGImageSourceCreateWithURL(file as CFURL, nil),
              let info = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              info[kCGImagePropertyPixelWidth] as? Int == 8 * 192,
              info[kCGImagePropertyPixelHeight] as? Int == 9 * 192,
              let sheet = CGImageSourceCreateImageAtIndex(source, 0,
                [kCGImageSourceShouldCacheImmediately: true] as CFDictionary) else { return nil }
        var tiles: [CGImage] = []
        for index in 0..<72 {
            let rect = CGRect(x: (index % 8) * 192, y: (index / 8) * 192, width: 192, height: 192)
            guard let tile = sheet.cropping(to: rect) else { return nil }
            tiles.append(tile)
        }
        return tiles
    }
}

private final class LocatorSprite: NSView {
    var image: CGImage?
    var mirrored = false
    var submitted = false

    override func draw(_ dirtyRect: NSRect) {
        guard let context = NSGraphicsContext.current?.cgContext, let image else { return }
        context.clear(bounds)
        if mirrored {
            context.translateBy(x: bounds.width, y: 0)
            context.scaleBy(x: -1, y: 1)
        }
        context.draw(image, in: bounds)
        submitted = true
    }
}

final class LocatorPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
    private let sprite = LocatorSprite()

    init() {
        super.init(contentRect: NSRect(x: 0, y: 0, width: LocatorFrame.size, height: LocatorFrame.size),
                   styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        contentView = sprite
        isReleasedWhenClosed = false
        isOpaque = false
        hasShadow = false
        ignoresMouseEvents = true
        hidesOnDeactivate = false
        backgroundColor = .clear
        level = .popUpMenu
        animationBehavior = .none
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle, .stationary]
    }

    func render(_ frame: LocatorFrame, tile: CGImage) -> Bool {
        if self.frame.origin != frame.origin { setFrameOrigin(frame.origin) }
        if alphaValue != frame.opacity { alphaValue = frame.opacity }
        if !isVisible || !sprite.submitted || sprite.image !== tile || sprite.mirrored != frame.mirrored {
            sprite.image = tile
            sprite.mirrored = frame.mirrored
            sprite.submitted = false
            // A window-level displayIfNeeded may defer drawing an occluded
            // panel. Submit just the small sprite before reporting success.
            sprite.display()
        }
        if !isVisible { orderFrontRegardless() }
        return sprite.submitted
    }

    func conceal() {
        if isVisible { orderOut(nil) }
        sprite.image = nil // Cropped images can retain the entire old atlas.
    }

    // AppKit's frame is the requested position. WindowServer may reject the
    // move after a display change even while the sprite is drawing normally.
    // Only request metadata for this window, never enumerate other apps.
    func serverOrigin() -> CGPoint? {
        guard windowNumber > 0,
              let info = CGWindowListCopyWindowInfo(.optionIncludingWindow, CGWindowID(windowNumber))
                  as? [[String: Any]],
              let window = info.first, window[kCGWindowIsOnscreen as String] as? Bool == true,
              let bounds = window[kCGWindowBounds as String] as? NSDictionary,
              let rect = CGRect(dictionaryRepresentation: bounds),
              abs(rect.width - LocatorFrame.size) <= 1, abs(rect.height - LocatorFrame.size) <= 1
        else { return nil }
        return rect.origin
    }
}

// Check the last submitted pose before the next move. A synchronous query
// immediately after setFrameOrigin can legitimately return the previous pose.
struct LocatorPlacement {
    enum Decision { case proceed, rebuild, stop }
    var target: CGPoint?
    private var nextCheck = 0
    private var misses = 0
    private var rebuilt = false

    mutating func check(at ms: Int, read: () -> CGPoint?) -> Decision {
        guard let target, ms >= nextCheck else { return .proceed }
        if let actual = read(), abs(actual.x - target.x) <= 2, abs(actual.y - target.y) <= 2 {
            nextCheck = ms + 65
            misses = 0
            return .proceed
        }
        // Allow two ticks of compositor lag. Bound recovery to one panel per
        // animation and never restart playback on a failed move.
        nextCheck = ms + 12
        misses += 1
        guard misses >= 3 else { return .proceed }
        guard !rebuilt else { return .stop }
        rebuilt = true
        misses = 0
        self.target = nil
        return .rebuild
    }
}

enum LocatorSource: String {
    case startup, local, remote, returning = "return"
}

enum LocatorResult: String {
    case shown, completed, recovered, interrupted, disabled, drag, cancelled, asset, window, draw, position, timeout
}

// The first submitted pose and the final outcome are different facts. As on
// Windows, a single frame, a long stall or just the fade cannot prove playback.
struct LocatorPlayback {
    private var first: Int?
    private var last = 0
    private var count = 0
    private var runStart = 0
    private var sustained = false
    private var recovered = false
    private var failure: LocatorResult?

    var cancellation: LocatorResult { first == nil ? .cancelled : .interrupted }
    var expectsPanel: Bool { first != nil && failure == nil }

    mutating func miss(_ reason: LocatorResult) { failure = reason }

    // Returns true exactly once, when the first clear frame is submitted.
    mutating func submit(at ms: Int) -> Bool {
        let initial = first == nil
        if initial { first = ms }
        let gap = failure != nil || ms - last > 200
        if gap { recovered = true }
        if initial || gap { runStart = ms }
        if ms - runStart >= 200 { sustained = true }
        failure = nil
        count += 1
        last = ms
        return initial
    }

    func expiry(at ms: Int, ring: Bool = false) -> LocatorResult? {
        let duration = LocatorFrame.durationMS(ring: ring)
        guard let first else { return ms > duration - 400 ? failure ?? .timeout : nil }
        guard ms >= duration else { return nil }
        if let failure { return failure }
        guard last >= duration - 200, last - first >= 400, count >= 6, sustained else { return .timeout }
        return recovered ? .recovered : .completed
    }
}

// Keep messages ordered and all stderr I/O outside the event tap.
private let locatorReports = DispatchQueue(label: "cross-screen.locator")
private func reportLocator(_ source: LocatorSource, _ result: LocatorResult) {
    locatorReports.async {
        FileHandle.standardError.write(Data("[native-locator] \(source.rawValue) \(result.rawValue)\n".utf8))
    }
}

// Owned by the input bridge on its main run loop. Event-tap handlers only
// change state and enqueue a coalesced update. AppKit runs outside the tap.
final class CursorLocator: @unchecked Sendable {
    private let blackFile: URL
    private(set) var skin = LocatorSkin.black
    private(set) var loadedSkin: LocatorSkin?
    private var loading = false
    private var tiles: [CGImage] = []
    private var panel: LocatorPanel
    private var replaceWindow = false
    private var placement = LocatorPlacement()
    private var timer: Timer?
    private var scheduled = false
    private var start: TimeInterval?
    private var firstPoint: CGPoint?
    // The bridge already knows where it posted each remote move. The system
    // cursor sample can lag behind those events for the entire animation.
    private var motionPoint: CGPoint?
    private var mirrored = false
    private var reduced = false
    private var displays: [CGRect] = []
    private var currentDisplay: CGRect?
    private var activeSource: LocatorSource?
    private var playback = LocatorPlayback()
    private let report: (LocatorSource, LocatorResult) -> Void
    private let samplePosition: () -> CGPoint?
    private let readOrigin: @MainActor (LocatorPanel) -> CGPoint?

    @MainActor init(artwork: URL? = nil,
                    report: @escaping (LocatorSource, LocatorResult) -> Void = reportLocator,
                    readOrigin: @escaping @MainActor (LocatorPanel) -> CGPoint? = { $0.serverOrigin() },
                    samplePosition: @escaping () -> CGPoint? = { CGEvent(source: nil)?.location }) {
        self.samplePosition = samplePosition
        self.readOrigin = readOrigin
        self.report = report
        blackFile = artwork ?? URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath()
            .deletingLastPathComponent().appendingPathComponent("CursorLocator.png")
        NSApplication.shared.setActivationPolicy(.accessory)
        panel = LocatorPanel()
        preload()
    }

    func configure(_ next: LocatorSkin) {
        guard next != skin else { return }
        cancel()
        skin = next
        loadedSkin = nil
        tiles = []
        preload()
    }

    // All state stays on the input bridge's main loop. At most one atlas
    // decodes in the background. Changes during decoding collapse to the
    // latest selection, including the first preference sent after launch.
    private func preload() {
        guard !loading, let file = skin.file(beside: blackFile) else { return }
        loading = true
        let requested = skin
        let fallback = requested == .ring ? nil : LocatorSkin.ring.file(beside: blackFile)
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let primary = LocatorFrame.load(file)
            let frames = primary ?? fallback.flatMap(LocatorFrame.load)
            let ring = requested == .ring || primary == nil || frames?.first.map(LocatorFrame.isRipple) == true
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.loading = false
                guard requested == self.skin else { self.preload(); return }
                guard let frames else { self.report(.startup, .asset); return }
                self.loadedSkin = ring ? .ring : requested
                self.tiles = frames
            }
        }
    }

    func configureDisplays(_ frames: [CGRect]) {
        cancel()
        displays = frames
        currentDisplay = nil
    }

    func invalidateWindow() {
        cancel()
        // Rebuild lazily after AppKit has processed the display change. Never
        // construct a panel in an event tap or while the machine is asleep.
        replaceWindow = true
    }

    @MainActor private func rebuildPanel() {
        panel.conceal()
        panel.close()
        panel = LocatorPanel()
        replaceWindow = false
    }

    // Coordinates use the same cached, non-mirrored Quartz frames as the
    // handoff code. No display-server call is needed in a movement callback.
    func seed(at point: CGPoint) {
        currentDisplay = displays.first { $0.contains(point) }
    }

    func move(to point: CGPoint, dragging: Bool) {
        if dragging { cancel() }
        if currentDisplay?.contains(point) != true {
            guard displays.count > 1,
                  let next = displays.first(where: { $0.contains(point) }) else { return }
            let crossed = currentDisplay != nil
            currentDisplay = next
            if crossed { begin(at: point, from: .local, dragging: dragging) }
        }
        // Coalesce input at the existing frame rate. Keep the last valid
        // position between moves, including after a local monitor crossing.
        if activeSource != nil { motionPoint = point }
    }

    func land(at position: CGPoint, from source: LocatorSource, dragging: Bool = false) {
        seed(at: position)
        begin(at: position, from: source, dragging: dragging)
    }

    private func begin(at position: CGPoint, from source: LocatorSource, dragging: Bool) {
        cancel()
        guard skin != .off else { report(source, .disabled); return }
        guard !dragging else { report(source, .drag); return }
        guard loading || !tiles.isEmpty else { report(source, .asset); return }
        guard currentDisplay != nil else { report(source, .position); return }
        activeSource = source
        playback = LocatorPlayback()
        placement = LocatorPlacement()
        start = ProcessInfo.processInfo.systemUptime
        firstPoint = position
        // An accepted peer already placed the pointer here. A sample taken
        // before its first delta can still refer to the previous desktop.
        motionPoint = source == .remote ? position : nil
        mirrored = false
        schedule()
    }

    private func resolve(_ result: LocatorResult) {
        guard let source = activeSource else { return }
        activeSource = nil
        motionPoint = nil
        report(source, result)
    }

    func cancel() {
        guard start != nil else { return }
        resolve(playback.cancellation)
        start = nil
        firstPoint = nil
        schedule()
    }

    private func schedule() {
        guard !scheduled else { return }
        scheduled = true
        DispatchQueue.main.async { [weak self] in
            self?.scheduled = false
            self?.refresh()
        }
    }

    @MainActor private func refresh() {
        func miss(_ reason: LocatorResult) {
            playback.miss(reason)
            // Don't leave a frozen cat over a stale pointer position.
            panel.conceal()
        }
        func finish(_ reason: LocatorResult) {
            resolve(reason)
            self.start = nil
            firstPoint = nil
            timer?.invalidate()
            timer = nil
            panel.conceal()
        }
        guard let start else { return finish(.cancelled) }
        if firstPoint != nil { reduced = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }
        let elapsed = ProcessInfo.processInfo.systemUptime - start
        let ring = (loadedSkin ?? skin) == .ring
        if let result = playback.expiry(at: Int(elapsed * 1000), ring: ring) { return finish(result) }
        // A missing sample or transient AppKit failure gets the next tick of
        // this attempt. Never restart the timer or replay a stale arrival.
        if timer == nil {
            let timer = Timer(timeInterval: 1 / 60, repeats: true) { [weak self] _ in
                MainActor.assumeIsolated { autoreleasepool { self?.refresh() } }
            }
            RunLoop.main.add(timer, forMode: .common)
            self.timer = timer
        }
        // An immediate crossing during a skin change can use the next tick,
        // but never the previous artwork or a fresh start time after loading.
        if tiles.isEmpty {
            panel.conceal()
            if !loading { finish(.asset) }
            return
        }
        // Local returns can use the system sample until movement starts.
        // Never replace an authoritative position with a lagging sample.
        let sample = motionPoint ?? (elapsed > 0.2 ? nil : firstPoint) ?? samplePosition()
        firstPoint = nil
        guard let primary = displays.first, let point = sample,
              let screen = displays.first(where: { $0.contains(point) }) else { return miss(.position) }
        guard let frame = LocatorFrame(elapsed: elapsed, reduced: reduced, point: point, screen: screen,
                                      primaryHeight: primary.height, wasMirrored: mirrored, ring: ring) else { return finish(.timeout) }
        mirrored = frame.mirrored
        // AppKit initializes a new panel's backing store on the next loop
        // turn. Let the existing timer draw it without restarting the clock.
        if replaceWindow { return rebuildPanel() }
        if panel.isVisible {
            switch placement.check(at: Int(elapsed * 1000), read: { readOrigin(panel) }) {
            case .proceed: break
            case .rebuild:
                playback.miss(.position)
                return rebuildPanel()
            case .stop:
                replaceWindow = true
                return finish(.position)
            }
        }
        if playback.expectsPanel && !panel.isVisible { playback.miss(.window) }
        let submitted = panel.render(frame, tile: tiles[frame.index])
        guard panel.isVisible else { return miss(.window) }
        guard submitted else { return miss(.draw) }
        placement.target = frame.quartzOrigin
        let ms = Int((ProcessInfo.processInfo.systemUptime - start) * 1000)
        if let result = playback.expiry(at: ms, ring: ring) { return finish(result) }
        if playback.submit(at: ms), let source = activeSource { report(source, .shown) }
    }
}
