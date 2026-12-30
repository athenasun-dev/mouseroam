// SPDX-License-Identifier: MPL-2.0
import CoreGraphics
import Foundation

// The desktop host and the input adapter are separate processes. Each owns
// its own activity for the live session, independent of window visibility.
final class InputSessionActivity {
    private var activity: NSObjectProtocol?
    var active: Bool { activity != nil }

    func update(online: Bool, paused: Bool, peerPaused: Bool) {
        guard online && !paused && !peerPaused else { return stop() }
        guard !active else { return }
        activity = ProcessInfo.processInfo.beginActivity(
            options: .userInitiatedAllowingIdleSystemSleep,
            reason: "MouseRoam shared keyboard and pointer session")
    }

    func stop() {
        guard let activity else { return }
        ProcessInfo.processInfo.endActivity(activity)
        self.activity = nil
    }

    deinit { stop() }
}

// Only a boolean activity pulse leaves the adapter. This filter never
// participates in the handoff itself or accumulates a cursor path.
struct LocalPetActivity {
    private var next: TimeInterval = 0
    private var lastMotion: TimeInterval = 0
    private var delta = CGPoint.zero

    mutating func action(now: TimeInterval) -> Bool {
        guard now >= next else { return false }
        next = now + 0.3
        delta = .zero
        return true
    }

    mutating func move(dx: CGFloat, dy: CGFloat, now: TimeInterval) -> Bool {
        guard now >= next, dx != 0 || dy != 0 else { return false }
        if now - lastMotion > 0.25 { delta = .zero }
        lastMotion = now
        delta.x += dx
        delta.y += dy
        guard delta.x * delta.x + delta.y * delta.y >= 144 else { return false }
        return action(now: now)
    }
}

enum LocalGesture {
    // CoreGraphics uses different phase values than NSEvent. A resting hand
    // can produce MayBegin, and momentum continues after the fingers lift.
    static func scroll(phase: Int64, momentum: Int64, moved: Bool) -> Bool {
        guard moved, momentum == 0 else { return false }
        return phase == 0 || phase == Int64(CGScrollPhase.began.rawValue)
            || phase == Int64(CGScrollPhase.changed.rawValue)
    }

    static func active(hardware: Bool, moving: Bool, magnification: CGFloat = 0,
                       rotation: CGFloat = 0, swipe: CGPoint = .zero) -> Bool {
        guard hardware, moving else { return false }
        return abs(magnification) >= 0.002 || abs(rotation) >= 0.2
            || abs(swipe.x) >= 0.5 || abs(swipe.y) >= 0.5
    }
}

struct HandoffPolicy: Equatable {
    var mode = 0
    var convert = true
    var pauseFullscreen = false
    var excluded: Set<String> = []

    private static func appName(_ name: String) -> String {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return name.hasSuffix(".app") ? String(name.dropLast(4)) : name
    }

    mutating func update(_ parts: [Substring]) {
        guard [2, 5].contains(parts.count), let mode = Int(parts[1]), (0...5).contains(mode) else { return }
        if parts.count == 2 { self.mode = mode; return }
        guard ["0", "1"].contains(parts[2]), ["0", "1"].contains(parts[3]), parts[4].count <= 1368,
              let data = Data(base64Encoded: parts[4] == "-" ? "" : String(parts[4])),
              let names = String(data: data, encoding: .utf8), !names.utf8.contains(0) else { return }
        self = HandoffPolicy(mode: mode, convert: parts[2] == "1", pauseFullscreen: parts[3] == "1",
                             excluded: Set(names.split(separator: "\n").map { Self.appName(String($0)) }.filter { !$0.isEmpty }))
    }

    func excludes(_ names: [String?]) -> Bool {
        names.contains { name in name.map { excluded.contains(Self.appName($0)) } ?? false }
    }

    // An explicit file drag keeps the existing drag path. A held modifier
    // changes the OS drag operation, so never claim it as a drag trigger.
    func permits(keys: Set<Int>, drag: Bool, physical: (Int) -> Bool) -> Bool {
        if drag { return keys.isEmpty }
        if mode < 3 { return mode != 2 && keys.isEmpty }
        guard keys.count == 1, let key = keys.first, (224...231).contains(key),
              key % 4 == mode - 3 else { return false }
        return physical(key)
    }

    static func stillEligible(keys: Set<Int>, trigger: Int?) -> Bool {
        keys.isEmpty || (keys.count == 1 && keys.first == trigger)
    }

    static func coversScreen(_ window: CGRect, screen: CGRect) -> Bool {
        !screen.isEmpty && window.insetBy(dx: -1, dy: -1).contains(screen)
    }
}

// Keep key-up paired with the target chosen on key-down, including if the
// user releases Ctrl before Y or changes preferences during key repeat.
struct EditingKeys {
    struct Stroke: Equatable {
        let key: Int
        let flags: CGEventFlags
    }
    private var pressed: [Int: Stroke] = [:]
    private var passthrough: Set<Int> = []
    private var skipped: Set<Int> = []

    mutating func stroke(_ key: Int, down: Bool, flags: CGEventFlags, convert: Bool) -> Stroke? {
        if !down {
            if skipped.remove(key) != nil { return nil }
            if passthrough.remove(key) != nil { return Stroke(key: key, flags: flags) }
            return pressed.removeValue(forKey: key)
        }
        if skipped.contains(key) { return nil }
        if passthrough.contains(key) { return Stroke(key: key, flags: flags) }
        if let previous = pressed[key] { return flags.contains(.maskControl) ? previous : nil }
        let modifiers = flags.intersection([.maskControl, .maskAlternate, .maskCommand, .maskShift])
        var translated: Stroke?
        if convert {
            if modifiers == .maskControl && [4, 6, 25, 27, 29].contains(key) {
                translated = Stroke(key: key, flags: .maskCommand)
            } else if (key == 28 && modifiers == .maskControl) || (key == 29 && modifiers == [.maskControl, .maskShift]) {
                translated = Stroke(key: 29, flags: [.maskCommand, .maskShift])
            }
        }
        // Ctrl+Y and Ctrl+Z may refer to the same physical key on the Mac.
        let target = translated?.key ?? key
        guard !passthrough.contains(target), !pressed.values.contains(where: { $0.key == target }) else {
            skipped.insert(key)
            return nil
        }
        if let translated { pressed[key] = translated; return translated }
        passthrough.insert(key)
        return Stroke(key: key, flags: flags)
    }
}

struct HistoryBinding {
    var mask = 4
    var key = 25

    func matches(_ code: Int, _ mods: Int) -> Bool { code == key && mods == mask }
    static func modifiers(_ keys: Set<Int>) -> Int {
        keys.reduce(0) { result, code in
            (224...231).contains(code) ? result | (1 << (code % 4)) : result
        }
    }
}

enum Edge: String {
    case left, right, up, down

    var opposite: Edge {
        switch self {
        case .left: .right
        case .right: .left
        case .up: .down
        case .down: .up
        }
    }

    var horizontal: Bool { self == .left || self == .right }
    private var leadingInQuartz: Bool { self == .left || self == .up }
    var outward: Int64 { leadingInQuartz ? -1 : 1 }

    func outwardMotion(dx: Int64, dy: Int64) -> Bool {
        let movement = horizontal ? dx : dy
        return leadingInQuartz ? movement < 0 : movement > 0
    }

    func touches(_ point: CGPoint, in bounds: CGRect, tolerance: CGFloat = 1) -> Bool {
        let position = horizontal ? point.x : point.y
        let lower = horizontal ? bounds.minX : bounds.minY
        let upper = horizontal ? bounds.maxX : bounds.maxY
        return leadingInQuartz ? position <= lower + tolerance : position >= upper - 1 - tolerance
    }

    func crosses(_ point: CGPoint, leaving bounds: CGRect) -> Bool {
        let position = horizontal ? point.x : point.y
        let lower = horizontal ? bounds.minX : bounds.minY
        let upper = horizontal ? bounds.maxX : bounds.maxY
        return leadingInQuartz ? position < lower : position >= upper
    }

    // Use the physical display boundary even if a drag starts at the edge
    // of the work area or the mouse is still within the edge tolerance.
    func beyondDisplay(_ point: CGPoint, in bounds: CGRect) -> CGPoint {
        switch self {
        case .left: CGPoint(x: bounds.minX - 1, y: point.y)
        case .right: CGPoint(x: bounds.maxX, y: point.y)
        case .up: CGPoint(x: point.x, y: bounds.minY - 1)
        case .down: CGPoint(x: point.x, y: bounds.maxY)
        }
    }

    func returnEnabled(afterLanding landing: CGPoint, position: CGPoint, elapsed: TimeInterval) -> Bool {
        let delta = horizontal ? position.x - landing.x : position.y - landing.y
        let inward = leadingInQuartz ? delta : -delta
        return elapsed >= 0.12 || inward >= 8
    }

    func spans(_ point: CGPoint, in bounds: CGRect) -> Bool {
        horizontal ? (bounds.minY..<bounds.maxY).contains(point.y) : (bounds.minX..<bounds.maxX).contains(point.x)
    }

    func fraction(_ point: CGPoint, in bounds: CGRect) -> Int {
        let offset = horizontal ? point.y - bounds.minY : point.x - bounds.minX
        let span = horizontal ? bounds.height : bounds.width
        return Int(max(0, min(1, offset / max(1, span - 1))) * 10_000)
    }

    func landing(_ fraction: Int, in bounds: CGRect, workArea: CGRect, inset: CGFloat) -> CGPoint {
        let ratio = CGFloat(max(0, min(10_000, fraction))) / 10_000
        let across = horizontal ? bounds.minY + max(0, bounds.height - 1) * ratio
                                : bounds.minX + max(0, bounds.width - 1) * ratio
        let span = horizontal ? workArea.width : workArea.height
        let padding = min(inset, max(0, (span - 1) / 2))
        let edge = leadingInQuartz
            ? (horizontal ? workArea.minX : workArea.minY) + padding
            : (horizontal ? workArea.maxX : workArea.maxY) - 1 - padding
        if horizontal {
            return CGPoint(x: edge, y: min(workArea.maxY - 1, max(workArea.minY, across)))
        }
        return CGPoint(x: min(workArea.maxX - 1, max(workArea.minX, across)), y: edge)
    }

    // AppKit measures Y upward. The strip stays inside the usable screen area.
    func appKitStrip(in area: CGRect, thickness: CGFloat, trim: CGFloat = 0) -> CGRect {
        switch self {
        case .left, .right:
            CGRect(x: self == .left ? area.minX : area.maxX - thickness,
                   y: area.minY + trim, width: thickness, height: max(0, area.height - 2 * trim))
        case .up, .down:
            CGRect(x: area.minX + trim, y: self == .up ? area.maxY - thickness : area.minY,
                   width: max(0, area.width - 2 * trim), height: thickness)
        }
    }
}

struct ReleaseSamples {
    private var firstUp: [Int: TimeInterval] = [:]
    mutating func reset(_ code: Int) { firstUp[code] = nil }
    mutating func retain(_ code: Int, down: Bool, now: TimeInterval) -> Bool {
        if down { reset(code); return true }
        guard let first = firstUp[code], now >= first, now - first <= 2 else {
            firstUp[code] = now
            return true
        }
        if now - first < 0.1 { return true }
        reset(code)
        return false
    }
}

// Only query controls previously seen down. Never scan the keyboard or log its contents.
func reconcileHandoffInput(keys: inout Set<Int>, buttons: inout Set<Int>, shortcuts: inout Set<Int>,
                           keyDown: (Int) -> Bool, buttonDown: (Int) -> Bool) -> Bool {
    let before = keys.count + buttons.count + shortcuts.count
    keys = keys.filter(keyDown)
    shortcuts = shortcuts.filter(keyDown)
    buttons = buttons.filter(buttonDown)
    return before != keys.count + buttons.count + shortcuts.count
}


// A session event tap can swallow motion after the system pointer has moved.
// Keep one balanced hide per accepted handoff, independent of the foreground app.
struct SourceCursor {
    private var anchor: CGPoint?
    private var hidden = false
    var hide: () -> Bool = { CGDisplayHideCursor(CGMainDisplayID()) == .success }
    var show: () -> Void = { _ = CGDisplayShowCursor(CGMainDisplayID()) }
    var warp: (CGPoint) -> Void = { _ = CGWarpMouseCursorPosition($0) }

    init() {}

    mutating func capture(at point: CGPoint) {
        guard anchor == nil else { return }
        anchor = point
        hidden = hide()
        warp(point)
    }

    func hold(at location: CGPoint) {
        guard let anchor, location != anchor else { return }
        warp(anchor)
    }

    mutating func release(at point: CGPoint? = nil) {
        guard let anchor else { return }
        self.anchor = nil
        warp(point ?? anchor)
        if hidden { show() }
        hidden = false
    }
}

// A forwarded Windows drag ends with a peer button frame. If the Mac
// controls Windows and brings a selection home, the up is physical here.
// The tag links the initial injected down to the preview on the edge panel.
// It is never sufficient to prove release: that requires the full ticket.
enum DragOrigin: String, CaseIterable {
    case remote, physical

    func downTag(_ ticket: String) -> Int64? {
        guard ticket.utf8.count == 32, let bits = Int64(ticket.prefix(11), radix: 16), bits >= 0 else { return nil }
        return (bits << 16) | (self == .remote ? 0x4d52 : 0x4d50)
    }
}

// Watch only a left button already held during file handoff. A missed tap-up
// needs an observed physical press followed by two consecutive up samples.
struct DragRelease {
    private(set) var active = false
    private var sawDown = false
    private var missed = 0

    mutating func start(physicalDown: Bool) {
        active = true
        sawDown = physicalDown
        missed = 0
    }
    mutating func sample(down: Bool) -> Bool {
        guard active else { return false }
        if down { sawDown = true; missed = 0; return false }
        guard sawDown else { return false }
        missed += 1
        return missed >= 2 && finish()
    }
    mutating func finish() -> Bool {
        defer { active = false }
        return active
    }
}

func canResumeFileDrag(ticket: String, armed: String?, sending: Bool, allowed: Bool,
                       buttons: Set<Int>, hasKeys: Bool, physicalDown: Bool) -> Bool {
    sending && allowed && ticket == armed && buttons == [0] && !hasKeys && physicalDown
}
