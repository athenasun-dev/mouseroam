// SPDX-License-Identifier: MPL-2.0
import CoreGraphics
import Foundation

@main
struct EdgeGeometryCheck {
    static func policies() {
        var policy = HandoffPolicy()
        func allows(_ keys: Set<Int>, drag: Bool = false, physical: Bool = true) -> Bool {
            policy.permits(keys: keys, drag: drag, physical: { _ in physical })
        }
        precondition(allows([]) && !allows([224]))
        let excluded = Data("Game Name.app\n编辑器\ncom.apple.Terminal".utf8).base64EncodedString()
        policy.update("edge-policy 2 0 1 \(excluded)".split(separator: " "))
        precondition(!allows([]) && allows([], drag: true) && policy.pauseFullscreen && !policy.convert)
        precondition(policy.excludes([nil, "GAME NAME"]) && policy.excludes(["编辑器.app"]))
        precondition(policy.excludes(["com.apple.terminal"]) && !policy.excludes(["Game", "Name.app"]))
        for bad in ["edge-policy 3 1 0 A?", "edge-policy 9 1 0 -", "edge-policy 0 1 1 AA==", "edge-policy 1 0 1"] {
            let previous = policy
            policy.update(bad.split(separator: " "))
            precondition(policy == previous)
        }
        for mode in 3...5 {
            let left = mode + 221
            policy.update("edge-policy \(mode)".split(separator: " "))
            precondition(!policy.convert && policy.pauseFullscreen && !allows([]))
            precondition(allows([left]) && allows([left+4]) && !allows([left], physical: false))
            precondition(!allows([left+1]) && !allows([left, 4]) && !allows([left, left+4]))
            precondition(allows([], drag: true) && !allows([left], drag: true))
            precondition(HandoffPolicy.stillEligible(keys: [left], trigger: left))
            precondition(HandoffPolicy.stillEligible(keys: [], trigger: left))
            precondition(!HandoffPolicy.stillEligible(keys: [left, 4], trigger: left))
            precondition(!HandoffPolicy.stillEligible(keys: [left], trigger: nil))
        }
        policy.update("edge-policy 0 1 0 -".split(separator: " "))
        precondition(policy == HandoffPolicy())
        let display = CGRect(x: -1920, y: 100, width: 1920, height: 1080)
        precondition(HandoffPolicy.coversScreen(display, screen: display))
        precondition(!HandoffPolicy.coversScreen(display.offsetBy(dx: 1920, dy: 0), screen: display))
        precondition(!HandoffPolicy.coversScreen(display.insetBy(dx: 0, dy: 20), screen: display))
        print("PASS: edge policy, exact physical modifiers, handoff release, app and fullscreen exclusions")
    }

    static func shortcuts() {
        var edits = EditingKeys()
        for key in [4, 6, 25, 27, 29] {
            let expected = EditingKeys.Stroke(key: key, flags: .maskCommand)
            precondition(edits.stroke(key, down: true, flags: .maskControl, convert: true) == expected)
            precondition(edits.stroke(key, down: true, flags: .maskControl, convert: false) == expected)
            precondition(edits.stroke(key, down: false, flags: [], convert: false) == expected)
            precondition(edits.stroke(key, down: false, flags: [], convert: true) == nil)
            precondition(edits.stroke(key, down: true, flags: .maskControl, convert: false)?.flags == .maskControl)
            precondition(edits.stroke(key, down: false, flags: [], convert: true)?.flags == [])
            let mixed: CGEventFlags = [.maskControl, .maskAlternate]
            precondition(edits.stroke(key, down: true, flags: mixed, convert: true)?.flags == mixed)
            precondition(edits.stroke(key, down: false, flags: [], convert: true)?.flags == [])
        }
        let redo = EditingKeys.Stroke(key: 29, flags: [.maskCommand, .maskShift])
        precondition(edits.stroke(28, down: true, flags: .maskControl, convert: true) == redo)
        precondition(edits.stroke(29, down: true, flags: .maskControl, convert: true) == nil)
        precondition(edits.stroke(28, down: false, flags: [], convert: false) == redo)
        precondition(edits.stroke(29, down: false, flags: [], convert: false) == nil)
        precondition(edits.stroke(29, down: true, flags: [.maskControl, .maskShift], convert: true) == redo)
        precondition(edits.stroke(29, down: false, flags: [], convert: false) == redo)
        print("PASS: Windows editing keys, raw mode, redo, repeat, release order and target collision")
    }

    static func petActivity() {
        var pet = LocalPetActivity()
        for i in 0..<40 {
            precondition(!pet.move(dx: i % 2 == 0 ? 6 : -6, dy: 0, now: Double(i) / 100))
        }
        precondition(!pet.move(dx: 6, dy: 0, now: 0.4))
        precondition(!pet.move(dx: 6, dy: 0, now: 0.7))
        precondition(pet.move(dx: 6, dy: 0, now: 0.8))
        precondition(!pet.move(dx: -20, dy: 0, now: 0.86))
        precondition(!pet.action(now: 1.05))
        precondition(pet.action(now: 1.11))
        pet = LocalPetActivity()
        precondition(pet.action(now: 1.12))
        print("PASS: local pet movement, jitter, sample gap, throttling and first action after handoff")
    }

    static func main() {
        let session = InputSessionActivity()
        precondition(!session.active)
        for online in [false, true, false, true] {
            for paused in [false, true, false] {
                for peerPaused in [true, false, false] {
                    session.update(online: online, paused: paused, peerPaused: peerPaused)
                    precondition(session.active == (online && !paused && !peerPaused))
                }
            }
        }
        session.stop()
        session.stop()
        precondition(!session.active)
        print("PASS: process activity follows live sharing and releases on pause, disconnect and exit")
        let display = CGRect(x: -1200, y: -800, width: 1200, height: 800)
        let midpoint = CGPoint(x: -600, y: -400)
        for (side, outside): (Edge, CGPoint) in [
            (.left, CGPoint(x: -1201, y: -400)), (.right, CGPoint(x: 0, y: -400)),
            (.up, CGPoint(x: -600, y: -801)), (.down, CGPoint(x: -600, y: 0))
        ] {
            precondition(side.beyondDisplay(midpoint, in: display) == outside)
        }
        let lower = CGRect(x: -1000, y: 0, width: 800, height: 600)
        for (x, overlaps) in [(-1001,false), (-1000,true), (-201,true), (-200,false)] {
            let point = CGPoint(x: x, y: -10)
            precondition(lower.contains(Edge.down.beyondDisplay(point, in: display)) == overlaps)
        }
        print("PASS: local display precedence at negative origins and partially shared edges")
        petActivity()
        precondition(LocalGesture.scroll(phase: 0, momentum: 0, moved: true))
        for phase: Int64 in [1, 2] {
            precondition(LocalGesture.scroll(phase: phase, momentum: 0, moved: true))
            precondition(!LocalGesture.scroll(phase: phase, momentum: 0, moved: false))
        }
        for phase: Int64 in [4, 8, 128] {
            precondition(!LocalGesture.scroll(phase: phase, momentum: 0, moved: true))
        }
        for momentum: Int64 in [1, 2, 3] {
            precondition(!LocalGesture.scroll(phase: 0, momentum: momentum, moved: true))
        }
        precondition(!LocalGesture.active(hardware: false, moving: true, magnification: 0.1))
        precondition(!LocalGesture.active(hardware: true, moving: false, rotation: 1))
        precondition(!LocalGesture.active(hardware: true, moving: true, magnification: 0.0001, rotation: 0.01))
        precondition(LocalGesture.active(hardware: true, moving: true, magnification: -0.05))
        precondition(LocalGesture.active(hardware: true, moving: true, rotation: 0.4))
        precondition(LocalGesture.active(hardware: true, moving: true, swipe: CGPoint(x: 0, y: -1)))
        print("PASS: active scroll and gestures exclude stationary, injected, jitter and inertial input")
        policies()
        shortcuts()
        var samples = ReleaseSamples()
        precondition(samples.retain(224,down:false,now:1))
        precondition(samples.retain(224,down:true,now:1.2))
        precondition(samples.retain(224,down:false,now:1.4))
        precondition(samples.retain(224,down:false,now:1.45))
        precondition(!samples.retain(224,down:false,now:1.6))
        precondition(samples.retain(-1,down:false,now:2))
        samples.reset(-1)
        precondition(samples.retain(-1,down:false,now:2.5))
        var drag = DragRelease()
        drag.start(physicalDown: true)
        precondition(drag.finish() && !drag.finish())
        drag.start(physicalDown: true)
        precondition(!drag.sample(down: false))
        precondition(!drag.sample(down: true))
        precondition(!drag.sample(down: false))
        precondition(drag.sample(down: false))
        precondition(!drag.finish() && !drag.sample(down: false))
        drag.start(physicalDown: false)
        precondition(!drag.sample(down: false) && !drag.sample(down: false))
        drag = DragRelease()
        precondition(!drag.finish())
        func resume(_ ticket: String = "one", sending: Bool = true, allowed: Bool = true,
                    buttons: Set<Int> = [0], keys: Bool = false, held: Bool = true) -> Bool {
            canResumeFileDrag(ticket: ticket, armed: "one", sending: sending, allowed: allowed,
                              buttons: buttons, hasKeys: keys, physicalDown: held)
        }
        precondition(resume() && !resume("old") && !resume(sending: false) && !resume(allowed: false))
        precondition(!resume(buttons: [0,1]) && !resume(keys: true) && !resume(held: false))
        print("PASS: single drag release, missed up, stale return, pause, early release")
        var cursor = SourceCursor()
        var hides = 0, shows = 0, positions: [CGPoint] = []
        cursor.hide = { hides += 1; return true }
        cursor.show = { shows += 1 }
        cursor.warp = { positions.append($0) }
        let anchor = CGPoint(x: -1, y: 140)
        let landing = CGPoint(x: -25, y: 140)
        cursor.hold(at: landing)
        cursor.release()
        precondition(positions.isEmpty && shows == 0)
        cursor.capture(at: anchor)
        cursor.capture(at: landing)
        cursor.hold(at: anchor)
        cursor.hold(at: CGPoint(x: -180, y: 450))
        cursor.release(at: landing)
        cursor.release()
        cursor.hold(at: anchor)
        precondition(positions == [anchor, anchor, landing] && hides == 1 && shows == 1)
        cursor.hide = { false }
        cursor.capture(at: landing)
        cursor.hold(at: anchor)
        cursor.release()
        precondition(positions.suffix(3) == [landing, landing, landing] && shows == 1)
        print("PASS: source pointer parking, balanced restoration and hide failure")
        let binding = HistoryBinding()
        precondition(binding.matches(25, HistoryBinding.modifiers([226])))
        precondition(binding.matches(25, HistoryBinding.modifiers([230])))
        precondition(!binding.matches(25, 1) && !binding.matches(25, 8) && !binding.matches(25, 5))
        precondition(HistoryBinding(mask: 9, key: 58).matches(58, HistoryBinding.modifiers([228,227])))
        var keys: Set<Int> = [4, 225, 230]
        var buttons: Set<Int> = [0, 1]
        var shortcuts: Set<Int> = [63, 64]
        let repaired = reconcileHandoffInput(keys: &keys, buttons: &buttons, shortcuts: &shortcuts,
            keyDown: { [225, 64].contains($0) }, buttonDown: { $0 == 0 })
        precondition(repaired && keys == [225] && buttons == [0] && shortcuts == [64])
        precondition(!reconcileHandoffInput(keys: &keys, buttons: &buttons, shortcuts: &shortcuts,
            keyDown: { _ in true }, buttonDown: { _ in true }))
        precondition(reconcileHandoffInput(keys: &keys, buttons: &buttons, shortcuts: &shortcuts,
            keyDown: { _ in false }, buttonDown: { _ in false }))
        precondition(keys.isEmpty && buttons.isEmpty && shortcuts.isEmpty)
        print("PASS: stale input removed, held keys, shortcuts and drag buttons preserved")
        let screen = CGRect(x: 0, y: 0, width: 1920, height: 1080)
        let quartzWork = CGRect(x: 0, y: 28, width: 1920, height: 1000)
        let appKitWork = CGRect(x: 0, y: 52, width: 1920, height: 1000)
        precondition(Edge.up.opposite == .down && Edge.down.opposite == .up)
        precondition(Edge.up.outwardMotion(dx: 0, dy: -3) && !Edge.down.outwardMotion(dx: 0, dy: -3))
        precondition(Edge.up.touches(CGPoint(x: 900, y: 34), in: quartzWork, tolerance: 10))
        precondition(!Edge.up.touches(CGPoint(x: 900, y: 47), in: quartzWork, tolerance: 10))
        precondition(Edge.up.crosses(CGPoint(x: 900, y: -1), leaving: screen))
        precondition(Edge.down.crosses(CGPoint(x: 900, y: 1080), leaving: screen))
        precondition(!Edge.down.crosses(CGPoint(x: 900, y: 1079), leaving: screen))

        let above = Edge.up.landing(3500, in: screen, workArea: quartzWork, inset: 18)
        let below = Edge.down.landing(3500, in: screen, workArea: quartzWork, inset: 18)
        precondition(above.x == below.x && above.y == 46 && below.y == 1009)
        precondition(Edge.down.fraction(CGPoint(x: 1919, y: 1079), in: screen) == 10_000)
        let topStrip = Edge.up.appKitStrip(in: appKitWork, thickness: 34)
        let bottomStrip = Edge.down.appKitStrip(in: appKitWork, thickness: 34)
        precondition(topStrip.contains(CGPoint(x: above.x, y: screen.maxY - above.y)))
        precondition(bottomStrip.contains(CGPoint(x: below.x, y: screen.maxY - below.y)))
        let rightLanding = CGPoint(x: 1901, y: 500)
        precondition(!Edge.right.returnEnabled(afterLanding: rightLanding, position: CGPoint(x: 1921, y: 500), elapsed: 0.01))
        precondition(Edge.right.returnEnabled(afterLanding: rightLanding, position: CGPoint(x: 1892, y: 500), elapsed: 0.01))
        precondition(Edge.right.returnEnabled(afterLanding: rightLanding, position: CGPoint(x: 1921, y: 500), elapsed: 0.13))
        print("PASS: Quartz vertical edges and AppKit handoff strips match outside system chrome")
    }
}
