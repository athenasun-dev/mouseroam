// SPDX-License-Identifier: MPL-2.0
// Compile only with -D INPUT_ACCESS_TESTS, appended to a temporary copy
// of Input.swift for access to the bridge's private state. No hardware tap,
// system posting, permission requests or changes to pointer visibility.
#if INPUT_ACCESS_TESTS
enum AccessFixture {
    static var authority = InputAuthority.ready
    static var tap = true
    static var output: [String] = []
    static var revokeOnLanding: InputAuthority?
    static var posted: [CGEventType] = [] {
        didSet {
            if posted.last == .mouseMoved, let failure = revokeOnLanding {
                authority = failure
                revokeOnLanding = nil
            }
        }
    }
}

extension InputBridge {
    @MainActor static func simulate() {
        let bridge = InputBridge(edge: .left)
        bridge.screenFrames = [CGRect(x:0,y:0,width:1280,height:800)]
        bridge.cursorLocator.configure(.off)
        var hidden = false
        bridge.sourceCursor.hide = { hidden = true; return true }
        bridge.sourceCursor.show = { hidden = false }
        bridge.sourceCursor.warp = { _ in }
        bridge.receive("online")
        let here = CGPoint(x: 0, y: 300)
        func restore() {
            AccessFixture.tap = true
            AccessFixture.authority = .ready
            bridge.checkedAccess(.ready, ticket: bridge.rights.generation)
            precondition(bridge.mayControl() && bridge.needsRetreat)
            precondition(!bridge.pending && !bridge.sending && bridge.receiving == nil)
            precondition(bridge.online && !hidden)
        }
        func start() {
            AccessFixture.output = []
            bridge.beginHandoff(here, drag:nil, keyboard:false)
            precondition(bridge.pending && AccessFixture.output.count == 1 && AccessFixture.output[0].hasPrefix("offer "))
        }
        for failure in [InputAuthority.listen,.post] {
            for command in ["offer right 5000","group-jump","jump-local","history-paste 1","drag-arm incoming foo"] {
                AccessFixture.output = []
                AccessFixture.authority = failure
                bridge.receive(command)
                precondition(bridge.rights.state == failure && !hidden && !bridge.pending)
                precondition(AccessFixture.output == (command.hasPrefix("offer") ? ["return"] : []))
                restore()
            }
            AccessFixture.output = []
            AccessFixture.authority = failure
            bridge.beginHandoff(here, drag:nil, keyboard:true)
            precondition(AccessFixture.output.isEmpty && !bridge.pending)
            restore()
            start()
            AccessFixture.authority = failure
            bridge.receive("accepted")
            precondition(AccessFixture.output.last == "leave" && !bridge.sending && !hidden)
            restore()
            start()
            bridge.receive("accepted")
            precondition(bridge.sending && hidden)
            bridge.pendingSlot = 2
            bridge.pendingJump = (handle:3,until:100)
            bridge.dragIn = "old"
            bridge.dragOut = "old"
            bridge.dragReturnReady = true
            let old = bridge.rights.generation
            bridge.checkedAccess(failure,ticket:old)
            precondition(!hidden && bridge.rights.blocked && !bridge.sending && bridge.online)
            precondition(bridge.pendingSlot == nil && bridge.pendingJump == nil && !bridge.dragReturnReady)
            precondition(bridge.dragIn == nil && bridge.dragOut == nil && AccessFixture.output.last == "leave")
            bridge.checkedAccess(.ready, ticket:old)
            precondition(bridge.rights.blocked)
            AccessFixture.output = []
            AccessFixture.posted = []
            let ticket = String(repeating:"a",count:32)
            for command in ["online","accepted","offer right 5000","move 10 10","button 0 1","key 4 1","wheel 1 0",
                            "recover-control 0 " + ticket,"jump-local","history-paste 1","drag-arm outgoing foo"] {
                bridge.receive(command)
            }
            precondition(AccessFixture.output == ["return","input-result " + ticket + " unavailable"])
            precondition(AccessFixture.posted.isEmpty && bridge.rights.blocked && bridge.online)
            bridge.receive("local-paused 1")
            restore()
            precondition(bridge.localPaused)
            bridge.receive("local-paused 0")
            // Remote keys already held must be released. Do not synthesize
            // an up for a key or button the person is still holding locally.
            bridge.receiving = .left
            bridge.postKey(4,true); bridge.postKey(5,true)
            bridge.postButton(0,true); bridge.postButton(1,true)
            precondition(bridge.injectedKeys == [4,5] && bridge.injectedButtons == [0,1])
            AccessFixture.posted = []
            bridge.heldKeys = [5]
            bridge.heldButtons = [1]
            AccessFixture.authority = failure
            bridge.receive("key 6 1")
            precondition(bridge.receiving == nil && bridge.injectedKeys.isEmpty && bridge.injectedButtons.isEmpty)
            precondition(bridge.heldKeys == [5] && bridge.heldButtons == [1])
            precondition(AccessFixture.posted == [.keyUp,.leftMouseUp] && AccessFixture.output.last == "return",
                         "Release events: \(AccessFixture.posted.map { $0.rawValue })")
            bridge.heldKeys = []; bridge.heldButtons = []
            restore()
            print("PASS:",failure.diagnostic,"source, receiver, late frames, recovery, local holds, manual pause")
            // Lose access between the initial pointer move and the ACK.
            bridge.takeoverUntil = 0
            AccessFixture.output = []
            AccessFixture.revokeOnLanding = failure
            bridge.receive("offer right 5000")
            precondition(AccessFixture.output == ["return"] && bridge.receiving == nil && bridge.rights.blocked)
            restore()
            // A new handoff works after the protection interval. A loss
            // while dragging must cancel the drag before releasing left.
            bridge.takeoverUntil = 0
            bridge.receive("drag-arm incoming sample")
            bridge.receive("offer right 5000 sample")
            precondition(AccessFixture.output.last == "accepted" && bridge.dragReceiving)
            bridge.receive("button 0 1")
            AccessFixture.posted = []
            AccessFixture.authority = failure
            bridge.receive("move 10 10")
            precondition(!bridge.dragReceiving && bridge.injectedButtons.isEmpty && bridge.receiving == nil)
            precondition(AccessFixture.posted == [.keyDown,.keyUp,.leftMouseUp] && AccessFixture.output.last == "return")
            restore()
            AccessFixture.output = []
            bridge.receive("recover-control 0 " + ticket)
            precondition(bridge.recoveryTicket == ticket)
            bridge.checkedAccess(failure, ticket:bridge.rights.generation)
            precondition(bridge.recoveryTicket == nil && AccessFixture.output == ["input-result " + ticket + " unavailable"])
            restore()
            print("PASS:",failure.diagnostic,"pre-ACK revocation, fresh handoff, drag cancellation, interrupted recovery")
        }
        AccessFixture.tap = false
        bridge.receive("offer right 4000")
        precondition(bridge.rights.state == .unavailable && AccessFixture.output.last == "return")
        bridge.checkedAccess(.ready,ticket:bridge.rights.generation)
        precondition(bridge.rights.blocked)
        restore()
        bridge.receive("offline")
        precondition(!bridge.online)
        print("PASS: disabled tap remains closed until rebuilt")
    }
}

@main struct MacInputAccessTests {
    @MainActor static func main() {
        for listen in [false,true] {
            for post in [false,true] {
                for trusted in [false,true] {
                    let grant = InputAuthority(listening:listen,posting:post,trusted:trusted)
                    precondition(grant == (!listen ? .listen : post && trusted ? .ready : .post))
                }
            }
        }
        var gate = InputAccessGate()
        gate.block(.listen)
        let previous = gate.generation
        gate.block(.post)
        precondition(!gate.restore(previous,fresh:.ready,current:.ready,tapReady:true))
        for current in [InputAuthority.ready,.post,.listen,.unavailable] {
            for fresh in [InputAuthority.ready,.post,.listen,.unavailable] {
                var copy = gate
                precondition(!copy.restore(copy.generation,fresh:fresh,current:current,tapReady:false))
                precondition(copy.restore(copy.generation,fresh:fresh,current:current,tapReady:true) ==
                    (current == .ready && fresh == .ready))
            }
        }
        print("PASS: listen, post, AX trust, stale positives and failed tap")
        InputBridge.simulate()
    }
}
#endif
