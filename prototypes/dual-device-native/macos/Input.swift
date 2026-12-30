// SPDX-License-Identifier: MPL-2.0
import AppKit
import ApplicationServices
import Carbon.HIToolbox
import ColorSync
import CoreGraphics
import CryptoKit
import Foundation
import IOKit.pwr_mgt

func report(_ message: String) {
    FileHandle.standardError.write(Data("[macOS] \(message)\n".utf8))
}

let marker: Int64 = 0x43535052
let physicalToHID: [Int64: Int] = [
    0: 4, 11: 5, 8: 6, 2: 7, 14: 8, 3: 9, 5: 10, 4: 11, 34: 12, 38: 13,
    40: 14, 37: 15, 46: 16, 45: 17, 31: 18, 35: 19, 12: 20, 15: 21, 1: 22,
    17: 23, 32: 24, 9: 25, 13: 26, 7: 27, 16: 28, 6: 29,
    18: 30, 19: 31, 20: 32, 21: 33, 23: 34, 22: 35, 26: 36, 28: 37, 25: 38, 29: 39,
    36: 40, 53: 41, 51: 42, 48: 43, 49: 44, 27: 45, 24: 46, 33: 47, 30: 48,
    42: 49, 41: 51, 39: 52, 50: 53, 43: 54, 47: 55, 44: 56,
    122: 58, 120: 59, 99: 60, 118: 61, 96: 62, 97: 63, 98: 64, 100: 65, 101: 66, 109: 67, 103: 68, 111: 69,
    115: 74, 116: 75, 117: 76, 119: 77, 121: 78, 124: 79, 123: 80, 125: 81, 126: 82,
    Int64(kVK_ANSI_KeypadDivide): 84, Int64(kVK_ANSI_KeypadMultiply): 85, Int64(kVK_ANSI_KeypadMinus): 86,
    Int64(kVK_ANSI_KeypadPlus): 87, Int64(kVK_ANSI_KeypadEnter): 88,
    Int64(kVK_ANSI_Keypad1): 89, Int64(kVK_ANSI_Keypad2): 90, Int64(kVK_ANSI_Keypad3): 91,
    Int64(kVK_ANSI_Keypad4): 92, Int64(kVK_ANSI_Keypad5): 93, Int64(kVK_ANSI_Keypad6): 94,
    Int64(kVK_ANSI_Keypad7): 95, Int64(kVK_ANSI_Keypad8): 96, Int64(kVK_ANSI_Keypad9): 97,
    Int64(kVK_ANSI_Keypad0): 98, Int64(kVK_ANSI_KeypadDecimal): 99,
    59: 224, 56: 225, 58: 226, 55: 227, 62: 228, 60: 229, 61: 230, 54: 231
]
let hidToPhysical = Dictionary(uniqueKeysWithValues: physicalToHID.map { ($1, $0) })

// These values are local to MacInput. No permission probe requests access.
enum InputAuthority: Int32 {
    case ready = 0, listen = 10, post = 11, unavailable = 12

    init(listening: Bool, posting: Bool, trusted: Bool) {
        self = !listening ? .listen : (!posting || !trusted) ? .post : .ready
    }

    static func current() -> InputAuthority {
        #if INPUT_ACCESS_TESTS
        AccessFixture.authority
        #else
        InputAuthority(listening: CGPreflightListenEventAccess(), posting: CGPreflightPostEventAccess(),
                       trusted: AXIsProcessTrusted())
        #endif
    }

    var diagnostic: String {
        switch self {
        case .ready: return "ready"
        case .listen: return "input-monitoring"
        case .post: return "accessibility"
        case .unavailable: return "permission"
        }
    }
}

// A preflight in a long-lived process can lag the Settings UI. Only a new
// positive sample *and* a working replacement tap may reopen the input gate.
struct InputAccessGate {
    private(set) var state = InputAuthority.ready
    private(set) var generation: UInt64 = 0
    var blocked: Bool { state != .ready }

    mutating func block(_ reason: InputAuthority) {
        guard reason != .ready else { return }
        if state != reason { generation &+= 1 }
        state = reason
    }

    mutating func restore(_ ticket: UInt64, fresh: InputAuthority, current: InputAuthority, tapReady: Bool) -> Bool {
        guard blocked, ticket == generation, fresh == .ready, current == .ready, tapReady else { return false }
        generation &+= 1
        state = .ready
        return true
    }
}

final class InputBridge: @unchecked Sendable {
    private var edge: Edge
    private var layoutBlocked = false
    private struct Seam {
        let screen: CGRect
        let start: CGFloat
        let end: CGFloat
    }
    private var seams: [Seam]?
    private var seamStart: CGFloat = 0
    private var seamEnd: CGFloat = 0
    private var screenFrames: [CGRect] = []

    private let outbound = DispatchQueue(label: "cross-screen.wire")
    private let slots = DispatchSemaphore(value: 128)
    private let activitySlots = DispatchSemaphore(value: 32)
    private let source = CGEventSource(stateID: .privateState)
    private var tap: CFMachPort?
    private var rights = InputAccessGate()
    private var probe: Process?
    private var nextProbe: TimeInterval = 0
    private var nextMotionCheck: TimeInterval = 0
    private var gestureMonitor: Any?
    private let sessionActivity = InputSessionActivity()
    private var online = false { didSet { updateSessionActivity() } }
    private var pending = false
    private var sending = false
    private var sourceCursor = SourceCursor()
    private let cursorLocator: CursorLocator
    private var receiving: Edge?
    private var dragIn: String?
    private var dragOut: String?
    private var dragReturnReady = false
    private var dragOffered = false
    private var dragRelease = DragRelease()
    private var releaseTimer: Timer?
    private var returnedDrag: String?
    private var dropWitness: (id: String, origin: DragOrigin)?
    private var physicalLeft: Bool { CGEventSource.buttonState(.hidSystemState, button: .left) }
    private var dragReceiving = false
    private var localLocked = false
    private var remoteLocked = false
    private var localPaused = false { didSet { updateSessionActivity() } }
    private var peerPaused = false { didSet { updateSessionActivity() } }

    private func updateSessionActivity() {
        sessionActivity.update(online: online, paused: localPaused || rights.blocked, peerPaused: peerPaused)
    }

    private var keyboardOffer = false
    private var groupMode = false
    private var groupSides = Set<String>()
    private var pendingSlot: Int?
    private var jumpKeys = [Int: Int]()
    private var pendingJump: (handle: Int, until: TimeInterval)?
    private var policy = HandoffPolicy()
    private var edits = EditingKeys()
    private var edgeTrigger: Int?
    private var nextPolicyNotice: TimeInterval = 0
    private var fullscreenSample: (pid: pid_t, screen: CGRect, at: TimeInterval, covered: Bool)?
    private var edgeArmed = false
    private var takeoverDelta = CGPoint.zero
    private var needsRetreat = false
    private var takeoverUntil: TimeInterval = 0
    private var petActivity = LocalPetActivity()
    private var tracksLocalPet: Bool { reportsActivity && online && !rights.blocked && !pending && !sending && receiving == nil }

    private func physicalAction() {
        if receiving != nil { reclaimSeat() }
        else if tracksLocalPet && petActivity.action(now: ProcessInfo.processInfo.systemUptime) {
            write("pet-local", bestEffort: true)
        }
    }

    private func reclaimSeat() {
        guard receiving != nil else { return }
        releaseReceiver()
        takeoverUntil = ProcessInfo.processInfo.systemUptime + 0.8
        needsRetreat = true
        if reportsActivity { write("pet-takeover") }
        write("return")
    }
    private var edgePushTime: TimeInterval = 0
    private var queuedSwitch: TimeInterval?
    private var shortcutKeys: Set<Int> = []
    private var history = HistoryBinding()
    private var recordingUntil: TimeInterval = 0
    private var remoteHistoryHeld: Int?
    private var heldKeys: Set<Int> = []
    private var heldButtons: Set<Int> = []
    private var injectedKeys: Set<Int> = []
    private var injectedButtons: Set<Int> = []
    private var remotePosition = CGPoint.zero
    private struct IncomingHandoff {
        let started: TimeInterval
        let landing: CGPoint
        var firstMovement = false
        var returningEnabled = false
    }
    private var incomingHandoff: IncomingHandoff?
    private var suppressEdgeUntil = Date.distantPast
    private var initiatingPosition = CGPoint.zero
    private var request = 0
    private var observers: [NSObjectProtocol] = []
    private var permissionTimer: Timer?
    private var releaseSamples = ReleaseSamples()
    private var reportedHeld = false
    private var recoveryTicket: String?
    private var hasLocalInput: Bool { !heldKeys.isEmpty || !heldButtons.isEmpty || !shortcutKeys.isEmpty }
    private enum Console { case available, locked, inactive }
    private var console: Console {
        #if INPUT_ACCESS_TESTS
        return AccessFixture.inactive ? .inactive : AccessFixture.locked ? .locked : .available
        #else
        guard let session = CGSessionCopyCurrentDictionary() as? [String: Any],
              session["kCGSSessionOnConsoleKey"] as? Bool == true else { return .inactive }
        return session["CGSSessionScreenIsLocked"] as? Bool == true ? .locked : .available
        #endif
    }
    private var canCheckInput: Bool { console == .available }
    // A fresh offer can enter the login UI. A desktop grant never crosses
    // a lock boundary and a login grant never crosses into the desktop.
    private var allowLockedControl = false
    private var lockedReceiver = false
    private var lastMoveRead: UInt64 = 0
    private var nextMotionReport: UInt64 = 0
    private var motionCount = 0, longGaps = 0
    private var maxGapUs: UInt64 = 0, maxQueueUs: UInt64 = 0, maxPostUs: UInt64 = 0
    private var wakingConsole = Console.available
    private var awaitingDesktop = false
    private var nextWake: TimeInterval = 0
    private var wakeGeneration = 0
    private var wakingOffer: String?
    private var wakeDeadline: TimeInterval = 0
    private var displayObserver: NSObjectProtocol?
    private var displayGeneration = 0
    private var displayActivity: IOPMAssertionID = 0
    private var wakeOnlyButtons: Set<Int> = []
    private let finderPaste: FinderFilePaste?
    private var attachments: AttachmentPaste?
    private let managedControl = ProcessInfo.processInfo.environment["CROSSSCREEN_MANAGED_CONTROL"] == "1"
    private let reportsActivity = ProcessInfo.processInfo.environment["CROSSSCREEN_INPUT_ACTIVITY"] == "1"
    private var lastTypingReport: TimeInterval = -1

    @MainActor init(edge: Edge) {
        self.edge = edge
        cursorLocator = CursorLocator()
        if let value = ProcessInfo.processInfo.environment["CROSSSCREEN_NATIVE_STATUS_PORT"], let port = UInt16(value), port > 0 {
            finderPaste = FinderFilePaste(port: port)
            let client = AttachmentClient(port: port, session: ProcessInfo.processInfo.environment["CROSSSCREEN_APP_SESSION"] ?? "")
            let handler = AttachmentPaste(client: client) { message in
                // Keep stderr I/O out of the event tap. The notice contains
                // only a fixed outcome and an optional pasteboard revision.
                DispatchQueue.main.async {
                    FileHandle.standardError.write(Data("[native-attachment] \(message)\n".utf8))
                }
            }
            attachments = handler
            if !client.session.isEmpty {
                finderPaste?.supportsRelayFolders = true
                handler.relayPress = { [weak finderPaste] in finderPaste?.relayPress(id: $0, sequence: $1) }
            }
            finderPaste?.attachmentSelection = { handler.update($0) }
            finderPaste?.preparingAttachment = { handler.isPreparing }
            finderPaste?.allowsFailedAttachment = AttachmentPaste.foregroundAllowsPreparation
            finderPaste?.beginAttachment = { handler.begin($0, clipboard: $1) }
        } else { finderPaste = nil }
    }

    private func installTap() -> Bool {
        #if INPUT_ACCESS_TESTS
        return AccessFixture.tap
        #else
        let types: [CGEventType] = [
            .mouseMoved, .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp,
            .otherMouseDown, .otherMouseUp, .leftMouseDragged, .rightMouseDragged,
            .otherMouseDragged, .scrollWheel, .keyDown, .keyUp, .flagsChanged
        ]
        let mask = types.reduce(CGEventMask(0)) { $0 | (1 << $1.rawValue) }
        guard let tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap,
            options: .defaultTap, eventsOfInterest: mask, callback: { _, type, event, context in
                guard let context else { return Unmanaged.passUnretained(event) }
                return Unmanaged<InputBridge>.fromOpaque(context).takeUnretainedValue().event(type, event)
            }, userInfo: Unmanaged.passUnretained(self).toOpaque()) else {
            return false
        }
        self.tap = tap
        let loopSource = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
        CFRunLoopAddSource(CFRunLoopGetMain(), loopSource, .commonModes)
        CGEvent.tapEnable(tap: tap, enable: true)
        guard tapReady else { removeTap(); return false }
        return true
        #endif
    }

    private var tapReady: Bool {
        #if INPUT_ACCESS_TESTS
        return AccessFixture.tap
        #else
        guard let tap else { return false }
        return CFMachPortIsValid(tap) && CGEvent.tapIsEnabled(tap: tap)
        #endif
    }

    private func removeTap() {
        guard let tap else { return }
        self.tap = nil
        CFMachPortInvalidate(tap)
    }

    func run() -> Bool {
        let initial = InputAuthority.current()
        if initial != .ready || !installTap() {
            let reason = initial == .ready ? InputAuthority.unavailable : initial
            guard managedControl else { emitAdapterDiagnostic(reason.diagnostic); return false }
            suspendControl(reason)
        }
        // Observe already recognized gestures without consuming them or
        // requesting raw finger positions from a private trackpad interface.
        gestureMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.magnify, .rotate, .swipe]) { [weak self] event in
            guard let self, self.receiving != nil || self.tracksLocalPet, let cg = event.cgEvent else { return }
            let hardware = cg.getIntegerValueField(.eventSourceUserData) != marker
                && cg.getIntegerValueField(.eventSourceUnixProcessID) == 0
            let swipe = event.type == .swipe
            let moving = event.phase == .began || event.phase == .changed || (swipe && event.phase.isEmpty)
            if LocalGesture.active(hardware: hardware, moving: moving,
                                   magnification: event.type == .magnify ? event.magnification : 0,
                                   rotation: event.type == .rotate ? CGFloat(event.rotation) : 0,
                                   swipe: swipe ? CGPoint(x: event.deltaX, y: event.deltaY) : .zero) {
                self.physicalAction()
            }
        }
        let notices: [NSNotification.Name] = [
            NSWorkspace.willSleepNotification, NSWorkspace.screensDidSleepNotification, NSWorkspace.sessionDidResignActiveNotification,
        ]
        let center = NSWorkspace.shared.notificationCenter
        observers = notices.map { name in
            center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                guard let self else { return }
                self.attachments?.update(nil)
                self.cancelWake()
                if self.pending || self.sending || self.receiving != nil || self.returnedDrag != nil {
                    self.localReturn(reason: "桌面会话暂停")
                }
            }
        }
        for name in [NSWorkspace.didWakeNotification, NSWorkspace.screensDidWakeNotification,
                     NSWorkspace.sessionDidBecomeActiveNotification] {
            observers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                self?.verifyAccess(forceProbe: true)
                self?.refreshDisplays()
                self?.reconcileLocalInput()
            })
        }
        Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { [weak self] _ in
            self?.checkConsole()
            self?.reconcileLocalInput()
        }
        observers.append(center.addObserver(forName: NSWorkspace.didDeactivateApplicationNotification,
                                            object: nil, queue: .main) { [weak self] note in
            let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
            if app?.bundleIdentifier == "com.apple.systempreferences" { self?.verifyAccess(forceProbe: true) }
        })
        let timer = Timer(timeInterval: 0.5, repeats: true) { [weak self] _ in
            self?.verifyAccess()
        }
        permissionTimer = timer
        RunLoop.main.add(timer, forMode: .common)
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let measure = ProcessInfo.processInfo.environment["MOUSEROAM_MOTION_STATS"] == "1"
            while let line = readLine() {
                let readAt = measure && line.hasPrefix("move ") ? DispatchTime.now().uptimeNanoseconds : 0
                DispatchQueue.main.async { [weak self] in self?.receive(line, readAt: readAt) }
            }
            DispatchQueue.main.async { [weak self] in
                self?.localReturn(reason: "会话已结束")
                stopAdapter()
            }
        }
        displayObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main
        ) { [weak self] _ in
            self?.refreshDisplays()
        }
        reportDisplays()
        if !rights.blocked { emitAdapterDiagnostic("ready") }
        write("ready")
        report("输入适配器已启动")
        return true
    }

    // Keep the network session and committed transfers alive. Returning the
    // current seat also cancels an in-flight offer at the other computer.
    private func suspendControl(_ reason: InputAuthority) {
        guard reason != .ready, rights.state != reason else { return }
        let first = !rights.blocked
        rights.block(reason)
        emitAdapterDiagnostic(reason.diagnostic)
        guard first else { return }
        removeTap()
        // The permission failure below is the cause. A queued source-cancel
        // for the same offer would replace it in the user's diagnostics.
        localReturn(reason: "跨屏控制权限不可用", pendingExit: nil)
        attachments?.update(nil)
        finderPaste?.setOnline(false)
        if let ticket = recoveryTicket { write("input-result \(ticket) unavailable") }
        pendingJump = nil; pendingSlot = nil; recoveryTicket = nil
        dragIn = nil; dragOut = nil; dragReturnReady = false
        localLocked = false; edgeArmed = false; edgePushTime = 0; needsRetreat = true
        updateSessionActivity()
        handoffDiagnostic("input-unavailable")
        nextProbe = 0
    }

    // Only synchronous, non-prompting preflights here. Never spawn or wait
    // for a process on the event tap thread.
    private func mayControl() -> Bool {
        guard !rights.blocked else { return false }
        let current = InputAuthority.current()
        if current != .ready { suspendControl(current); return false }
        if !tapReady { suspendControl(.unavailable); return false }
        return true
    }

    // A busy pointer must not outrun the timer or make a system call for
    // every pixel. Button and key transitions always check immediately.
    private func mayMove() -> Bool {
        guard !rights.blocked else { return false }
        if lockedReceiver { return mayControl() && checkConsole() }
        let now = ProcessInfo.processInfo.systemUptime
        guard now >= nextMotionCheck else { return true }
        nextMotionCheck = now + 0.05
        return mayControl() && checkConsole()
    }

    @discardableResult private func checkConsole() -> Bool {
        guard online, pending || sending || receiving != nil || returnedDrag != nil || awaitingDesktop else { return true }
        let state = console
        if lockedReceiver {
            if state == .locked && allowLockedControl && receiving != nil && !localPaused &&
                !peerPaused && !layoutBlocked && mayControl() { return true }
            awaitingDesktop = true
            localReturn(reason: "锁屏会话已结束")
            return false
        }
        guard state == .available else {
            if !awaitingDesktop || pending || sending || receiving != nil || returnedDrag != nil {
                awaitingDesktop = true
                localReturn(reason: "桌面会话暂停")
            }
            return false
        }
        if awaitingDesktop && !hasLocalInput && mayControl() {
            awaitingDesktop = false
            handoffDiagnostic("input-resumed")
        }
        return true
    }

    private func verifyAccess(forceProbe: Bool = false) {
        guard canCheckInput else { return }
        _ = mayControl()
        let now = ProcessInfo.processInfo.systemUptime
        if forceProbe { nextProbe = 0 }
        guard probe == nil else { return }
        let settings = NSWorkspace.shared.frontmostApplication?.bundleIdentifier == "com.apple.systempreferences"
        let interval: TimeInterval = settings ? 1 : rights.blocked ? 3 : 60
        nextProbe = min(nextProbe, now + interval)
        guard now >= nextProbe, let executable = CommandLine.arguments.first else { return }
        nextProbe = now + interval
        let ticket = rights.generation
        let child = Process()
        child.executableURL = URL(fileURLWithPath: executable).standardizedFileURL
        child.environment = ProcessInfo.processInfo.environment.filter {
            ["HOME","TMPDIR","PATH","USER","LANG"].contains($0.key)
        }
        child.arguments = ["--check-runtime"]
        child.standardInput = FileHandle.nullDevice
        child.standardOutput = FileHandle.nullDevice
        child.standardError = FileHandle.nullDevice
        child.terminationHandler = { [weak self] process in
            DispatchQueue.main.async { [weak self] in
                guard let self, self.probe === process else { return }
                self.probe = nil
                guard process.terminationReason == .exit, self.canCheckInput,
                      let result = InputAuthority(rawValue: process.terminationStatus) else { return }
                self.checkedAccess(result, ticket: ticket)
            }
        }
        do { try child.run(); probe = child }
        catch { nextProbe = now + 3; return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self, weak child] in
            if let child, self?.probe === child, child.isRunning { child.terminate() }
        }
    }

    private func checkedAccess(_ result: InputAuthority, ticket: UInt64) {
        guard ticket == rights.generation else { return }
        guard result == .ready else { suspendControl(result); return }
        guard rights.blocked else { return }
        let current = InputAuthority.current()
        guard current == .ready else { suspendControl(current); return }
        guard installTap() else { suspendControl(.unavailable); return }
        guard rights.restore(ticket, fresh: result, current: current, tapReady: tapReady) else { removeTap(); return }
        takeoverUntil = ProcessInfo.processInfo.systemUptime + 0.8
        nextMotionCheck = 0
        needsRetreat = true
        reconcileLocalInput()
        finderPaste?.setOnline(online)
        updateSessionActivity()
        emitAdapterDiagnostic("ready")
        handoffDiagnostic("input-resumed")
    }

    // A wake can precede the final display reconfiguration. Never restore a
    // cached display layout. Coalesce the short follow-up check across notices.
    private func refreshDisplays() {
        displayGeneration += 1
        let generation = displayGeneration
        fullscreenSample = nil
        cursorLocator.invalidateWindow()
        reportDisplays()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { [weak self] in
            guard let self, self.displayGeneration == generation else { return }
            self.reportDisplays(onlyIfChanged: true)
        }
    }

    private func reportDisplays(onlyIfChanged: Bool = false) {
        let primary = CGMainDisplayID()
        var active = [CGDirectDisplayID](repeating: 0, count: 32)
        var activeCount: UInt32 = 0
        guard CGGetActiveDisplayList(32, &active, &activeCount) == .success,
              activeCount > 0, primary != kCGNullDirectDisplay else { return }
        let live = Array(active.prefix(Int(activeCount)))
        let ids = NSScreen.screens.compactMap { screen in
            (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value
        }
        var seen: Set<CGDirectDisplayID> = []
        var online = [CGDirectDisplayID](repeating: 0, count: 32)
        var count: UInt32 = 0
        if CGGetOnlineDisplayList(32, &online, &count) != .success { count = 0 }
        // A mirror follower is not another pointer destination.
        // Keep the existing AppKit order, but discard disconnected IDs and
        // include newly online displays even if AppKit has not listed them yet.
        let displays = ([primary] + ids + live).filter { live.contains($0) }.map { id -> CGDirectDisplayID in
            let leader = CGDisplayMirrorsDisplay(id)
            return leader == kCGNullDirectDisplay ? id : leader
        }.filter { seen.insert($0).inserted }.prefix(8)
        let frames = displays.map(CGDisplayBounds)
        guard displays.first == primary, !frames.isEmpty, frames.allSatisfy({ !$0.isEmpty }) else { return }
        if onlyIfChanged && frames == screenFrames { return }
        if frames != screenFrames && (sending || pending || receiving != nil || returnedDrag != nil) {
            localReturn(reason: "显示器配置变化")
        }
        cursorLocator.configureDisplays(frames)
        screenFrames = frames
        let screens = frames.map { [Int($0.minX), Int($0.minY), Int($0.width), Int($0.height)] }
        let builtin = displays.firstIndex { CGDisplayIsBuiltin($0) != 0 } ?? -1
        let mirrors = displays.map { id in
            let copies = online.prefix(Int(count)).filter { CGDisplayMirrorsDisplay($0) == id }.count
            return min(8, max(1 + copies, CGDisplayIsInMirrorSet(id) != 0 ? 2 : 1))
        }
        var info: [String: Any] = ["screens":screens, "builtin":builtin, "mirrors":mirrors]
        // The local stderr stream may be retained in diagnostics. Never put
        // device UUIDs or raw monitor serial numbers on that stream.
        if count > 0 && count < online.count && mirrors.allSatisfy({ $0 == 1 }) && seen.count == displays.count {
            let fingerprints = displays.compactMap { id -> String? in
                let uuid = CGDisplayCreateUUIDFromDisplayID(id).takeRetainedValue()
                guard CGDisplayGetDisplayIDFromUUID(uuid) == id,
                      let string = CFUUIDCreateString(nil, uuid) as String?,
                      string != "00000000-0000-0000-0000-000000000000" else { return nil }
                return SHA256.hash(data: Data(string.utf8)).prefix(16).map { String(format: "%02x", $0) }.joined()
            }
            if fingerprints.count == screens.count && Set(fingerprints).count == screens.count {
                info["ids"] = fingerprints
            }
        }
        guard let data = try? JSONSerialization.data(withJSONObject: info),
              let payload = String(data: data, encoding: .utf8) else { return }
        FileHandle.standardError.write(Data("[native-display] \(payload)\n".utf8))
    }

    private func write(_ line: String, bestEffort: Bool = false) {
        #if INPUT_ACCESS_TESTS
        AccessFixture.output.append(line)
        #else
        if bestEffort && activitySlots.wait(timeout: .now()) != .success { return }
        guard slots.wait(timeout: .now()) == .success else {
            if bestEffort { activitySlots.signal() }
            if !bestEffort { offline(reason: "输入队列拥塞") }
            return
        }
        outbound.async { [slots, activitySlots] in
            defer { slots.signal(); if bestEffort { activitySlots.signal() } }
            try? FileHandle.standardOutput.write(contentsOf: Data((line + "\n").utf8))
        }
        #endif
    }

    private func petInput(_ event: String) {
        if !lockedReceiver && reportsActivity && online && !sending { write("pet-input \(event)", bestEffort: true) }
    }

    private func reportTyping(key: Int, flags: CGEventFlags) {
        guard reportsActivity, online,
              (4...39).contains(key) || (44...56).contains(key) || ((84...99).contains(key) && key != 88),
              flags.intersection([.maskControl, .maskCommand]).isEmpty else { return }
        let now = ProcessInfo.processInfo.systemUptime
        guard now - lastTypingReport >= 0.35 else { return }
        lastTypingReport = now
        write("activity typing", bestEffort: true)
    }

    // A lost key-up must not veto every future offer. Only prune cached local
    // downs, never synthesize releases or touch a captured outbound gesture.
    private func reconcileLocalInput() {
        guard !rights.blocked, !sending, !pending, receiving == nil else { return }
        if reportedHeld && !hasLocalInput {
            reportedHeld = false
            FileHandle.standardError.write(Data("[input-state] clear\n".utf8))
        }
        guard hasLocalInput, canCheckInput else { return }
        let now = ProcessInfo.processInfo.systemUptime
        var samples = releaseSamples
        let recovered = reconcileHandoffInput(keys: &heldKeys, buttons: &heldButtons, shortcuts: &shortcutKeys,
            keyDown: { key in
                guard let code = hidToPhysical[key] else { return true }
                return samples.retain(key, down: CGEventSource.keyState(.hidSystemState, key: CGKeyCode(code))
                    || CGEventSource.keyState(.combinedSessionState, key: CGKeyCode(code)), now: now)
            }, buttonDown: { index in
                let button: CGMouseButton = [.left, .right, .center][index]
                return samples.retain(-1-index, down: CGEventSource.buttonState(.hidSystemState, button: button)
                    || CGEventSource.buttonState(.combinedSessionState, button: button), now: now)
            })
        releaseSamples = samples
        if recovered {
            // Clear a missing release in the shortcut dispatcher too. Otherwise
            // a later V press can be mistaken for a repeat of the first paste.
            if !heldKeys.contains(25) {
                _ = finderPaste?.handlesPasteKey(down: false, flags: [], origin: .local, allow: false)
            }
            queuedSwitch = nil
            pendingSlot = nil; pendingJump = nil
            handoffDiagnostic("local-state-repaired")
        }
    }

    private func handoffDiagnostic(_ reason: String) {
        guard managedControl else { return }
        if reason == "local-input-held" { reportedHeld = true }
        FileHandle.standardError.write(Data("[handoff-check] \(reason)\n".utf8))
    }

    private func decline(_ reason: String) {
        handoffDiagnostic(reason)
        if reason == "desktop-locked" { awaitingDesktop = true; write("return locked") }
        else if reason == "display-dark" { write("return dark") }
        else { write("return") }
    }

    // Keep the original offer gate order. localLocked is a screen pin,
    // independent of the macOS lock screen checked after resolving the seam.
    private var handoffBlock: String? {
        if ProcessInfo.processInfo.systemUptime < takeoverUntil { return "takeover-guard" }
        if sending { return "control-sending" }
        if pending { return "handoff-pending" }
        if localPaused { return "local-paused" }
        if peerPaused { return "peer-paused" }
        if localLocked { return "control-locked" }
        return nil
    }

    private func offline(reason: String) {
        online = false
        wakeGeneration += 1
        wakingOffer = nil
        awaitingDesktop = false
        peerPaused = false
        localLocked = false
        finderPaste?.setOnline(false)
        restoreSource()
        releaseReceiver()
        dragIn = nil
        dragOut = nil
        report(reason)
    }

    private enum PendingExit: String {
        case cancelled = "source-cancel", retreat = "source-retreat", timeout = "source-timeout"
        case inputHeld = "source-input-held", peerReturned = "peer-return"
        case locked = "peer-locked", dark = "peer-dark"
    }

    private func localReturn(reason: String, keyboard: Bool = false, pendingExit: PendingExit? = .cancelled) {
        if localLocked && !pending && !sending && receiving == nil {
            localLocked = false
            if online { write("screen-lock 0") }
        }
        if pending || sending { write("leave") }
        if receiving != nil { write("return") }
        let home = restoreSource(pendingExit: pendingExit)
        releaseReceiver()
        if keyboard, let home { cursorLocator.land(at: home, from: .returning) }
        report(reason)
    }

    func releaseCursorOnExit() {
        permissionTimer?.invalidate()
        if let probe, probe.isRunning { probe.terminate() }
        self.probe = nil
        removeTap()
        sessionActivity.stop()
        if let gestureMonitor { NSEvent.removeMonitor(gestureMonitor); self.gestureMonitor = nil }
        sourceCursor.release()
    }

    // A declined offer or forced reset is not a new pointer landing. Only a
    // normal return or the user's switch shortcut can consume this location.
    @discardableResult
    private func restoreSource(landing: CGPoint? = nil, pendingExit: PendingExit? = .cancelled) -> CGPoint? {
        // Only unfinished offers are failures. A normal return from an
        // accepted session must not overwrite the last handoff diagnostic.
        if pending, let pendingExit {
            DispatchQueue.main.async { [weak self] in self?.handoffDiagnostic(pendingExit.rawValue) }
        }
        var home: CGPoint?
        petActivity = LocalPetActivity()
        edgeTrigger = nil
        releaseTimer?.invalidate()
        releaseTimer = nil
        dragRelease = DragRelease()
        if sending {
            let bounds = screen(at: initiatingPosition)
            let point = landing ?? edge.landing(edge.fraction(initiatingPosition, in: bounds),
                                                 in: bounds, workArea: quartzWorkArea(bounds), inset: 24)
            sourceCursor.release(at: point)
            cursorLocator.seed(at: point)
            if landing == nil, !dragOffered, heldButtons.isEmpty, online, !layoutBlocked, !localLocked,
               !localPaused, !peerPaused { home = point }
            localLocked = false
        }
        pending = false
        sending = false
        dragOffered = false
        keyboardOffer = false
        queuedSwitch = nil
        request += 1
        suppressEdgeUntil = Date().addingTimeInterval(0.35)
        return home
    }

    private func screen(at point: CGPoint) -> CGRect {
        screenFrames.first { $0.contains(point) } ?? CGDisplayBounds(CGMainDisplayID())
    }

    private func across(_ point: CGPoint) -> CGFloat { edge.horizontal ? point.y : point.x }

    private func seam(at point: CGPoint, in bounds: CGRect? = nil, tolerance: CGFloat = 1) -> Seam? {
        seams?.first {
            (bounds == nil || $0.screen == bounds) && $0.screen.insetBy(dx: -tolerance, dy: -tolerance).contains(point)
                && ($0.start..<$0.end).contains(across(point))
                && edge.touches(point, in: $0.screen, tolerance: tolerance)
        }
    }

    private func seamFraction(_ point: CGPoint) -> Int {
        Int(((across(point) - seamStart) * 10_000 / max(1, seamEnd - seamStart)).rounded())
    }

    private func entrance(_ fraction: Int, inset: CGFloat) -> CGPoint? {
        let primary = CGDisplayBounds(CGMainDisplayID())
        guard let seams else { return edge.landing(fraction, in: primary, workArea: quartzWorkArea(primary), inset: inset) }
        let coordinate = seamStart + CGFloat(fraction) * (seamEnd - seamStart) / 10_000
        guard let seam = seams.first(where: { coordinate >= $0.start - 0.5 && coordinate <= $0.end + 0.5 }) else { return nil }
        let position = min(seam.end - 1, max(seam.start, coordinate))
        let projection = edge.horizontal ? CGPoint(x: seam.screen.midX, y: position) : CGPoint(x: position, y: seam.screen.midY)
        return edge.landing(edge.fraction(projection, in: seam.screen), in: seam.screen,
                            workArea: quartzWorkArea(seam.screen), inset: inset)
    }

    private func quartzWorkArea(_ bounds: CGRect) -> CGRect {
        guard let screen = NSScreen.screens.first(where: { screen in
            guard let id = (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value else { return false }
            return CGDisplayBounds(id) == bounds
        }) else { return bounds }
        let frame = screen.frame
        let visible = screen.visibleFrame
        if visible.isEmpty { return bounds }
        return CGRect(x: bounds.minX + visible.minX - frame.minX,
                      y: bounds.minY + frame.maxY - visible.maxY,
                      width: visible.width, height: visible.height)
    }

    // Only the adapter can distinguish a normal up from releaseReceiver's
    // synthetic cleanup. Consume each ticket once, before dispatching any
    // callback. The desktop worker consumes this private pipe record locally.
    private func finishDrop(_ origin: DragOrigin? = nil, at point: CGPoint = .zero) {
        guard let witness = dropWitness else { return }
        dropWitness = nil
        let line: String
        if origin == witness.origin, dragIn == witness.id, injectedButtons == [0],
           online, !rights.blocked, !layoutBlocked, !localPaused, !peerPaused,
           let x = Int32(exactly: point.x.rounded()), let y = Int32(exactly: point.y.rounded()) {
            line = "[native-drag] released \(witness.id) \(witness.origin.rawValue) \(x) \(y)"
        } else {
            line = "[native-drag] cancelled \(witness.id)"
        }
        #if INPUT_ACCESS_TESTS
        AccessFixture.drops.append(line)
        #else
        guard finderPaste?.supportsRelayFolders == true else { return }
        outbound.async { try? FileHandle.standardError.write(contentsOf: Data((line + "\n").utf8)) }
        #endif
    }

    private func releaseReceiver() {
        finishDrop()
        cursorLocator.cancel()
        petActivity = LocalPetActivity()
        remoteHistoryHeld = nil
        if (dragReceiving || returnedDrag != nil) && injectedButtons.contains(0) { cancelSystemDrag() }
        returnedDrag = nil
        for key in Array(injectedKeys) { postKey(key, false) }
        edits = EditingKeys()
        for button in Array(injectedButtons) {
            if heldButtons.contains(button) { injectedButtons.remove(button) } else { postButton(button, false) }
        }
        wakeOnlyButtons.removeAll()
        lockedReceiver = false
        lastMoveRead = 0
        if displayActivity != 0 {
            IOPMAssertionRelease(displayActivity)
            displayActivity = 0
        }
        receiving = nil
        incomingHandoff = nil
        dragReceiving = false
        remoteLocked = false
    }

    private func cancelSystemDrag() {
        post(CGEvent(keyboardEventSource: source, virtualKey: 53, keyDown: true))
        post(CGEvent(keyboardEventSource: source, virtualKey: 53, keyDown: false))
    }

    private func startForwardedDrag() {
        // Esc cancels Finder. Posting an artificial left-up here can consume the
        // subsequent physical release before it reaches the event tap.
        dragRelease.start(physicalDown: physicalLeft)
        cancelSystemDrag()
        write("button 0 1")
        guard sending else { return }
        let timer = Timer(timeInterval: 0.02, repeats: true) { [weak self] timer in
            guard let self, self.sending, self.dragRelease.active else { timer.invalidate(); return }
            let down = self.physicalLeft
            if self.dragRelease.sample(down: down) {
                self.heldButtons.remove(0)
                self.write("button 0 0")
                timer.invalidate()
            }
        }
        RunLoop.main.add(timer, forMode: .common)
        releaseTimer = timer
    }

    private func event(_ type: CGEventType, _ event: CGEvent) -> Unmanaged<CGEvent>? {
        let original = Unmanaged.passUnretained(event)
        guard !rights.blocked else { return original }
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            localReturn(reason: "系统暂停了事件监听")
            cursorLocator.configureDisplays(screenFrames)
            let current = InputAuthority.current()
            guard current == .ready else { suspendControl(current); return original }
            if let tap { CGEvent.tapEnable(tap: tap, enable: true) }
            guard tapReady else { suspendControl(.unavailable); return original }
            nextProbe = 0
            reconcileLocalInput()
            return original
        }
        if type == .leftMouseDown || type == .rightMouseDown || type == .otherMouseDown {
            cursorLocator.cancel()
        }
        let eventTag = event.getIntegerValueField(.eventSourceUserData)
        guard eventTag != marker, eventTag != dropWitness.flatMap({ $0.origin.downTag($0.id) }),
              event.getIntegerValueField(.eventSourceUnixProcessID) == 0 else { return original }
        if type == .keyDown || type == .keyUp || type == .flagsChanged {
            guard canCheckInput, !lockedReceiver else {
                if pending || sending || receiving != nil { localReturn(reason: "本机键盘接管") }
                return original
            }
        }
        if (type == .keyDown && event.getIntegerValueField(.keyboardEventKeycode) == 53)
            || type == .leftMouseDown || type == .rightMouseDown || type == .otherMouseDown {
            finishDrop()
        }
        if sending || pending {
            switch type {
            case .keyDown, .keyUp, .flagsChanged, .leftMouseDown, .rightMouseDown, .otherMouseDown,
                 .leftMouseUp, .rightMouseUp, .otherMouseUp:
                guard mayControl() else { return original }
            default:
                guard mayMove() else { return original }
            }
        }
        let pasteChord = type == .keyDown && event.getIntegerValueField(.keyboardEventKeycode) == 9 &&
            event.flags.intersection([.maskCommand,.maskShift,.maskControl,.maskAlternate]) == .maskCommand
        if receiving != nil || tracksLocalPet {
            switch type {
            case .keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown:
                // Standalone modifiers arrive as flagsChanged, never as local actions.
                physicalAction()
            case .scrollWheel:
                let moved = event.getIntegerValueField(.scrollWheelEventPointDeltaAxis1) != 0
                    || event.getIntegerValueField(.scrollWheelEventPointDeltaAxis2) != 0
                    || event.getIntegerValueField(.scrollWheelEventDeltaAxis1) != 0
                    || event.getIntegerValueField(.scrollWheelEventDeltaAxis2) != 0
                if LocalGesture.scroll(phase: event.getIntegerValueField(.scrollWheelEventScrollPhase),
                                       momentum: event.getIntegerValueField(.scrollWheelEventMomentumPhase),
                                       moved: moved) { physicalAction() }
            case .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged:
                let dx = CGFloat(event.getIntegerValueField(.mouseEventDeltaX))
                let dy = CGFloat(event.getIntegerValueField(.mouseEventDeltaY))
                if receiving != nil {
                    takeoverDelta.x += dx
                    takeoverDelta.y += dy
                    if hypot(takeoverDelta.x, takeoverDelta.y) >= 12 { reclaimSeat() }
                } else if petActivity.move(dx: dx, dy: dy, now: ProcessInfo.processInfo.systemUptime) {
                    write("pet-local", bestEffort: true)
                }
            default: break
            }
        }
        switch type {
        case .keyDown, .keyUp, .flagsChanged:
            let code = event.getIntegerValueField(.keyboardEventKeycode)
            if !managedControl && code == 53 && type == .keyDown && event.flags.contains([.maskControl, .maskAlternate]) {
                localReturn(reason: "已回到本机")
                return nil
            }
            guard let key = physicalToHID[code] else { return sending ? nil : original }
            releaseSamples.reset(key)
            // The aggregate flag going low is unambiguously a release, even
            // when its matching press happened while the event tap was disabled.
            let down: Bool
            if type == .flagsChanged, (224...231).contains(key) {
                let mask: CGEventFlags = [.maskControl, .maskShift, .maskAlternate, .maskCommand][key % 4]
                down = event.flags.contains(mask) && !heldKeys.contains(key)
            } else {
                down = type == .keyDown
            }
            defer { completeKeyboardSwitch() }
            if handleShortcut(key, down: down, flags: event.flags) { return nil }
            let flags: [CGEventFlags] = [.maskControl, .maskShift, .maskAlternate, .maskCommand]
            let mods = flags.enumerated().reduce(0) { result, item in
                event.flags.contains(item.element) ? result | (1 << item.offset) : result
            }
            if type == .keyDown && shortcutKeys.contains(key) { return nil }
            if managedControl, type == .keyDown, !heldKeys.contains(key), online, !pending, !localLocked,
               !localPaused, !peerPaused, heldButtons.isEmpty, ProcessInfo.processInfo.systemUptime >= recordingUntil,
               let handle = jumpKeys[mods * 256 + key] {
                shortcutKeys.insert(key)
                pendingJump = (handle, ProcessInfo.processInfo.systemUptime + 1.5)
                queuedSwitch = nil
                return nil
            }
            if managedControl, !sending, type == .keyDown, !heldKeys.contains(key), ProcessInfo.processInfo.systemUptime >= recordingUntil, history.matches(key, mods) {
                if shortcutKeys.insert(key).inserted { write("history-open") }
                return nil
            }
            if type == .keyUp, shortcutKeys.remove(key) != nil { return nil }
            if type == .keyDown { queuedSwitch = nil; pendingJump = nil }
            if down { heldKeys.insert(key) } else { heldKeys.remove(key) }
            // This modifier went down locally, before the offer. Its matching
            // up must also reach the local OS, even after control has moved.
            if edgeTrigger == key {
                if !down { edgeTrigger = nil }
                return original
            }
            if sending { write("key \(key) \(down ? 1 : 0)"); return nil }
            if key == 25 && type != .flagsChanged,
               finderPaste?.handlesPasteKey(down: down, flags: event.flags, origin: .local,
                                            allow: online && !pending && !localPaused && !peerPaused) == true { return nil }
            if pasteChord && event.getIntegerValueField(.keyboardEventAutorepeat) == 0 { attachments?.passedPaste() }
            if receiving == nil { petInput("key \(key) \(down ? 1 : 0)") }
            if type == .keyDown { reportTyping(key: key, flags: event.flags) }
        case .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp, .otherMouseDown, .otherMouseUp:
            let button = Int(event.getIntegerValueField(.mouseEventButtonNumber))
            guard (0...2).contains(button) else { return sending ? nil : original }
            releaseSamples.reset(-1-button)
            let down = type == .leftMouseDown || type == .rightMouseDown || type == .otherMouseDown
            if down { queuedSwitch = nil }
            if button == 0 && !down && returnedDrag != nil {
                if type == .leftMouseUp, heldButtons == [0], returnedDrag == dragIn, mayControl() {
                    finishDrop(.physical, at: event.location)
                } else { finishDrop() }
                returnedDrag = nil
                injectedButtons.remove(0) // AppKit receives this physical release directly.
            }
            if sending && button == 0 {
                if down && dragRelease.finish() { write("button 0 0") }
                if !down {
                    guard heldButtons.contains(0) else { return nil }
                    _ = dragRelease.finish()
                }
            }
            if down { heldButtons.insert(button) } else { heldButtons.remove(button) }
            if sending { write("button \(button) \(down ? 1 : 0)"); return nil }
            if receiving == nil { petInput("button \(button) \(down ? 1 : 0)") }
            if pending && dragOffered && button == 0 && !down {
                localReturn(reason: "拖拽交接前已松手", pendingExit: .inputHeld)
            }
        case .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged:
            let dx = event.getIntegerValueField(.mouseEventDeltaX), dy = event.getIntegerValueField(.mouseEventDeltaY)
            if sending {
                // Forward hardware deltas, never a difference from the parked location.
                sourceCursor.hold(at: event.location)
                if dx != 0 || dy != 0 { write("move \(max(-9999, min(9999, dx))) \(max(-9999, min(9999, dy)))") }
                return nil
            }
            // Local displays remain useful with the peer offline. Remote
            // movement is tracked directly in receive(), never via its echo.
            if receiving == nil {
                cursorLocator.move(to: event.location, dragging: type != .mouseMoved ||
                    !heldButtons.isEmpty || returnedDrag != nil)
            }
            if type == .mouseMoved || type == .leftMouseDragged { considerHandoff(event.location, dx: dx, dy: dy) }
        case .scrollWheel:
            let v = event.getIntegerValueField(.scrollWheelEventDeltaAxis1)
            if receiving == nil && v != 0 { petInput("wheel \(v > 0 ? 1 : -1)") }
            if sending {
                let v = event.getIntegerValueField(.scrollWheelEventDeltaAxis1)
                let h = event.getIntegerValueField(.scrollWheelEventDeltaAxis2)
                write("wheel \(max(-9999, min(9999, v))) \(max(-9999, min(9999, h)))")
                return nil
            }
        default: break
        }
        return original
    }

    private func policyBlocked() {
        let now = ProcessInfo.processInfo.systemUptime
        guard now >= nextPolicyNotice else { return }
        nextPolicyNotice = now + 1.2
        handoffDiagnostic("edge-policy")
    }

    private func excludesForeground(on screen: CGRect) -> Bool {
        guard policy.pauseFullscreen || !policy.excluded.isEmpty,
              let app = NSWorkspace.shared.frontmostApplication else { return false }
        if !policy.excluded.isEmpty && policy.excludes([app.localizedName, app.bundleIdentifier,
            app.bundleURL?.lastPathComponent, app.executableURL?.lastPathComponent]) { return true }
        guard policy.pauseFullscreen else { return false }
        let now = ProcessInfo.processInfo.systemUptime
        let pid = app.processIdentifier
        if let cache = fullscreenSample, cache.pid == pid, cache.screen == screen, now - cache.at < 0.15 {
            return cache.covered
        }
        // Read window geometry only, at a seam. No screenshots, titles, or
        // synchronous Accessibility calls to a possibly stalled application.
        let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                 kCGNullWindowID) as? [[String: Any]] ?? []
        let covered = windows.contains { info in
            guard info[kCGWindowOwnerPID as String] as? pid_t == pid, info[kCGWindowLayer as String] as? Int == 0,
                  let rect = info[kCGWindowBounds as String] as? [String: Any],
                  let window = CGRect(dictionaryRepresentation: rect as CFDictionary) else { return false }
            return HandoffPolicy.coversScreen(window, screen: screen)
        }
        fullscreenSample = (pid, screen, now, covered)
        return covered
    }

    private func considerHandoff(_ location: CGPoint, dx: Int64, dy: Int64) {
        let drag = heldButtons == [0] && returnedDrag == nil ? dragOut : nil
        guard online, !layoutBlocked, !localPaused, !peerPaused, !localLocked, !keyboardOffer, receiving == nil,
              shortcutKeys.isEmpty, heldButtons.isEmpty || drag != nil,
              Date() >= suppressEdgeUntil else { return }
        let bounds = screen(at: location)
        let activation = drag == nil ? bounds : quartzWorkArea(bounds)
        if needsRetreat {
            if activation.insetBy(dx: 2, dy: 2).contains(location) { needsRetreat = false }
            return
        }
        guard ProcessInfo.processInfo.systemUptime >= takeoverUntil else { return }
        // A side facing another computer may also include seams between our
        // own displays. Keep those local before an offer can hide the locator.
        func localSeam(_ side: Edge) -> Bool {
            guard screenFrames.count > 1 else { return false }
            let beyond = side.beyondDisplay(location, in: bounds)
            return screenFrames.contains { $0.contains(beyond) }
        }
        let choosingSide = groupMode && drag == nil && !pending
        if choosingSide {
            guard let side = [Edge.left, .right, .up, .down].first(where: {
                groupSides.contains($0.rawValue) && $0.touches(location, in: activation, tolerance: 1) && !localSeam($0)
            }) else { edgeArmed = true; return }
            edge = side
        }
        let near = bounds.insetBy(dx: -1, dy: -1).contains(location)
            && edge.touches(location, in: activation, tolerance: drag == nil ? 1 : 10)
        let atEdge = groupMode || seams == nil ? near : seam(at: location, tolerance: drag == nil ? 1 : 10) != nil
        let allowed = atEdge && (choosingSide || !localSeam(edge))
        if pending && !allowed {
            write("leave")
            restoreSource(pendingExit: .retreat)
            return
        }
        if !allowed { edgeArmed = true }
        guard allowed, edge.outwardMotion(dx: dx, dy: dy), !pending else { return }
        guard policy.permits(keys: heldKeys, drag: drag != nil, physical: { key in
            guard let code = hidToPhysical[key] else { return false }
            return CGEventSource.keyState(.hidSystemState, key: CGKeyCode(code))
        }), !excludesForeground(on: bounds) else {
            if policy.mode >= 2 || heldKeys.isEmpty { policyBlocked() }
            edgePushTime = 0
            return
        }
        if drag == nil {
            if policy.mode == 1 {
                guard edgeArmed else { return }
                edgeArmed = false
                let now = ProcessInfo.processInfo.systemUptime
                if now - edgePushTime > 0.5 { edgePushTime = now; return }
                edgePushTime = 0
            }
        }
        beginHandoff(location, drag: drag, keyboard: false)
    }

    private func returnFileDrag(at point: CGPoint) -> Bool {
        guard let receiving, let id = dragOut, dragReturnReady, !dragReceiving, injectedButtons == [0],
              injectedKeys.isEmpty, !layoutBlocked, !localPaused, !peerPaused, !remoteLocked else { return false }
        let bounds = screen(at: point)
        guard receiving.touches(point, in: quartzWorkArea(bounds), tolerance: 10)
                || receiving.touches(point, in: bounds, tolerance: 10) else { return false }
        let projection = receiving.landing(0, in: bounds, workArea: bounds, inset: 0)
        let edgePoint = receiving.horizontal ? CGPoint(x: projection.x, y: point.y) : CGPoint(x: point.x, y: projection.y)
        let beyond = receiving.beyondDisplay(point, in: bounds)
        guard !screenFrames.contains(where: { $0.contains(beyond) }) else { return false }
        let fraction: Int
        if seams == nil {
            fraction = receiving.fraction(point, in: bounds)
        } else {
            guard seam(at: edgePoint, in: bounds) != nil else { return false }
            fraction = seamFraction(point)
        }
        guard mayControl() else { return true }
        write("return-drag \(min(10000, max(0, fraction))) \(id)")
        cancelSystemDrag()
        releaseReceiver()
        report("已将文件拖回主控")
        return true
    }

    private func handleShortcut(_ key: Int, down: Bool, flags: CGEventFlags) -> Bool {
        let slot = groupMode && (30...38).contains(key)
        guard slot || (63...65).contains(key) else { return false }
        if !down { return shortcutKeys.remove(key) != nil }
        if shortcutKeys.contains(key) { return true }
        let modifiers: CGEventFlags = [.maskControl, .maskAlternate, .maskShift, .maskCommand]
        guard flags.intersection(modifiers) == [.maskControl, .maskAlternate, .maskShift] else { return false }
        if slot {
            shortcutKeys.insert(key)
            pendingSlot = key == 38 ? 0 : key - 29
            return true
        }
        if key == 63 {
            shortcutKeys.insert(key)
            queuedSwitch = nil
            write("control-toggle-pause")
            return true
        }
        guard online, !layoutBlocked, !pending, !localPaused, !peerPaused, receiving == nil else { return false }
        shortcutKeys.insert(key)
        if key == 65 {
            queuedSwitch = nil
            localLocked.toggle()
            if localLocked { cursorLocator.cancel() }
            write(localLocked ? "screen-lock 1" : "screen-lock 0")
        } else if !localLocked && heldButtons.isEmpty {
            queuedSwitch = ProcessInfo.processInfo.systemUptime + 1.5
        }
        return true
    }

    private func completeKeyboardSwitch() {
        guard !rights.blocked else { return }
        if pendingJump != nil || pendingSlot != nil || queuedSwitch != nil {
            guard mayControl() else { return }
        }
        if let target = pendingJump, heldKeys.isEmpty, shortcutKeys.isEmpty {
            pendingJump = nil
            if online, !pending, !localLocked, !localPaused, !peerPaused, heldButtons.isEmpty,
               ProcessInfo.processInfo.systemUptime < target.until { write("group-jump k\(target.handle)") }
            return
        }
        if let slot = pendingSlot, heldKeys.isEmpty, shortcutKeys.isEmpty {
            pendingSlot = nil; pendingJump = nil
            if online && heldButtons.isEmpty && !pending && !localLocked { write("group-jump \(slot)") }
        }
        guard let deadline = queuedSwitch else { return }
        if ProcessInfo.processInfo.systemUptime >= deadline { queuedSwitch = nil; return }
        guard heldKeys.isEmpty, shortcutKeys.isEmpty else { return }
        queuedSwitch = nil
        guard online, !layoutBlocked, !pending, !localPaused, !peerPaused, !localLocked, receiving == nil, heldButtons.isEmpty else { return }
        if sending {
            localReturn(reason: "已用快捷键回到本机", keyboard: true)
        } else if let point = CGEvent(source: nil)?.location {
            beginHandoff(point, drag: nil, keyboard: true)
        }
    }

    private func beginHandoff(_ location: CGPoint, drag: String?, keyboard: Bool) {
        guard mayControl(), canCheckInput else { return }
        let bounds = screen(at: location)
        let fraction: Int
        if let seams, !groupMode {
            if keyboard {
                guard let first = seams.first else { return }
                let middle = (first.start + first.end) / 2
                let midpoint = edge.horizontal ? CGPoint(x: first.screen.midX, y: middle) : CGPoint(x: middle, y: first.screen.midY)
                fraction = seamFraction(midpoint)
            } else {
                fraction = seamFraction(location)
            }
        } else {
            fraction = edge.fraction(location, in: bounds)
        }
        cursorLocator.cancel()
        initiatingPosition = location
        edgeTrigger = keyboard || drag != nil ? nil : heldKeys.first
        pending = true
        dragOffered = drag != nil
        keyboardOffer = keyboard
        request += 1
        let attempt = request
        if groupMode && !keyboard { write("group-point \(Int(floor(location.x))) \(Int(floor(location.y)))") }
        write("offer \(edge.rawValue) \(fraction)" + (drag.map { " \($0)" } ?? ""))
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.55) { [weak self] in
            guard let self, self.pending, self.request == attempt else { return }
            self.localReturn(reason: "对侧未确认切屏", pendingExit: .timeout)
        }
    }

    private func receive(_ line: String, readAt: UInt64 = 0) {
        let dispatched = readAt == 0 ? 0 : DispatchTime.now().uptimeNanoseconds
        let parts = line.split(separator: " ")
        guard let command = parts.first else { return }
        if command == "mac-lock-control" {
            allowLockedControl = line == "mac-lock-control 1"
            if !allowLockedControl {
                if wakingConsole == .locked { cancelWake() }
                if lockedReceiver { localReturn(reason: "已关闭锁屏控制") }
            }
            return
        }
        if (command == "history-paste" || command == "drag-arm" || command == "return-drag")
            && (lockedReceiver || !canCheckInput) { return }
        if ["offline", "reset-control", "recover-control", "leave"].contains(command) { wakingOffer = nil }
        if ["layout-block", "layout-edge", "layout-spans", "drag-disarm"].contains(command) ||
            line == "local-paused 1" || line == "peer-paused 1" { cancelWake() }
        switch command {
        case "offer":
            guard !rights.blocked else { return decline("input-unavailable") }
            // Newly lost permission was already diagnosed by suspendControl.
            guard mayControl() else { write("return"); return }
        case "accepted", "return-drag", "history-paste", "jump-local", "group-jump", "drag-arm":
            guard mayControl() else { return }
        case "button", "key":
            guard receiving != nil, mayControl(), checkConsole() else { return }
        case "move", "wheel":
            guard receiving != nil, mayMove() else { return }
        case "recover-control":
            guard mayControl() else {
                if parts.count == 3 && parts[2].count == 32 { write("input-result \(parts[2]) unavailable") }
                nextProbe = 0
                return
            }
        default: break
        }
        if command == "group-sides", parts.count == 2 {
            groupSides = Set(parts[1].split(separator: ",").map(String.init))
            return
        }
        if command == "group-mode" { groupMode = parts.last == "1"; return }
        if command == "cursor-locator" {
            if let skin = LocatorSkin(command: line) { cursorLocator.configure(skin) }
            return
        }
        if command == "edge-policy" {
            let previous = policy
            policy.update(parts)
            if previous != policy {
                edgePushTime = 0
                fullscreenSample = nil
                if pending && !keyboardOffer { localReturn(reason: "切屏设置已更改") }
            }
            return
        }
        if command == "jump-keys" {
            jumpKeys.removeAll(); pendingJump = nil
            guard parts.count >= 2, let count = Int(parts[1]), (0...8).contains(count), parts.count == 2 + count * 2 else { return }
            for i in 0..<count {
                if let code = Int(parts[2 + i * 2]), let handle = Int(parts[3 + i * 2]) { jumpKeys[code] = handle }
            }
            return
        }
        if (command == "group-jump" && groupMode) || (command == "jump-local" && !groupMode && !sending) {
            queuedSwitch = ProcessInfo.processInfo.systemUptime + 0.6
            completeKeyboardSwitch()
            return
        }
        if command == "history-key", parts.count == 6, let mask = Int(parts[1]), (1...15).contains(mask),
           let code = Int(parts[2]), (4...69).contains(code) {
            history = HistoryBinding(mask: mask, key: code)
            recordingUntil = parts[4] == "1" ? ProcessInfo.processInfo.systemUptime + 15 : 0
            return
        }
        if command == "history-paste", (2...3).contains(parts.count), let pid = Int32(parts[1]),
           NSWorkspace.shared.frontmostApplication?.processIdentifier == pid {
            if parts.count == 3 {
                finderPaste?.pasteHistorical(String(parts[2]), in: pid)
            } else {
                for down in [true, false] {
                    let event = CGEvent(keyboardEventSource: source, virtualKey: 9, keyDown: down)
                    event?.flags = .maskCommand
                    post(event)
                }
            }
            return
        }
        if command == "layout-block" {
            finishDrop()
            cursorLocator.cancel()
            layoutBlocked = true
            if returnedDrag != nil { releaseReceiver() }
            dragIn = nil
            dragOut = nil
            queuedSwitch = nil
            return
        }
        if command == "layout-spans", parts.count >= 4, (parts.count - 4) % 6 == 0, parts[1] == edge.rawValue {
            let numbers = parts.dropFirst(2).compactMap { Int($0).map(CGFloat.init) }
            guard numbers.count == parts.count - 2 else { return }
            seamStart = numbers[0]
            seamEnd = numbers[1]
            seams = stride(from: 2, to: numbers.count, by: 6).map { index in
                Seam(screen: CGRect(x: numbers[index], y: numbers[index + 1], width: numbers[index + 2], height: numbers[index + 3]),
                     start: numbers[index + 4], end: numbers[index + 5])
            }
            return
        }
        if command == "layout-edge", parts.count == 2, let choice = Edge(rawValue: String(parts[1])) {
            edge = choice
            seams = nil
            layoutBlocked = false
            return
        }
        if command == "recover-control", parts.count == 3, parts[2].count == 32 {
            let ticket = String(parts[2])
            recoveryTicket = ticket
            if dragOut != nil && !sending && receiving == nil && heldButtons.contains(0) {
                cancelSystemDrag()
            }
            restoreSource()
            releaseReceiver()
            localLocked = parts[1] == "1"
            dragIn = nil
            dragOut = nil
            dragReturnReady = false
            pendingSlot = nil; pendingJump = nil
            needsRetreat = true
            edgePushTime = 0
            reconcileLocalInput()
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.16) { [weak self] in
                guard let self, self.recoveryTicket == ticket, self.mayControl() else { return }
                self.recoveryTicket = nil
                self.reconcileLocalInput()
                self.reportedHeld = self.hasLocalInput
                let state = !self.canCheckInput ? "unavailable" : self.hasLocalInput ? "held" : "clear"
                self.write("input-result \(ticket) \(state)")
            }
            return
        }
        if (command == "local-paused" || command == "peer-paused"), parts.last == "1" {
            if lockedReceiver { localReturn(reason: "锁屏会话已暂停") }
            finishDrop()
            cursorLocator.cancel()
            attachments?.update(nil)
        }
        if command == "reset-control" {
            localLocked = false
            restoreSource()
            releaseReceiver()
            reconcileLocalInput()
            return
        }
        if command == "local-paused", parts.count == 2 { localPaused = parts[1] == "1"; return }
        if command == "peer-paused", parts.count == 2 { peerPaused = parts[1] == "1"; return }
        if command == "online" {
            online = true
            guard !rights.blocked else { return }
            reconcileLocalInput()
            finderPaste?.setOnline(true)
            report("对侧已就绪")
            return
        }
        if command == "offline" { pendingJump = nil; offline(reason: "对侧已离线"); return }
        guard online, !rights.blocked else {
            if command == "offer", !online { handoffDiagnostic("peer-offline") }
            return
        }
        if command == "screen-lock", parts.count == 2, receiving != nil {
            remoteLocked = parts[1] == "1"
            if remoteLocked { cursorLocator.cancel() }
            return
        }
        if command == "drag-arm", parts.count == 3 || parts.count == 4 {
            if parts[1] == "incoming", parts.count == 3 {
                if dragIn != String(parts[2]) { finishDrop() }
                dragIn = String(parts[2])
            }
            else if parts[1] == "outgoing" {
                dragOut = String(parts[2])
                dragReturnReady = parts.count == 4 && parts[3] == "return"
                if receiving != nil {
                    _ = returnFileDrag(at: remotePosition)
                } else if heldButtons == [0], !sending, let point = CGEvent(source: nil)?.location {
                    considerHandoff(point, dx: edge.horizontal ? edge.outward : 0, dy: edge.horizontal ? 0 : edge.outward)
                }
            }
            return
        }
        if command == "drag-disarm", parts.count == 2 {
            let id = String(parts[1])
            if returnedDrag == id { releaseReceiver() }
            if dragIn == id { finishDrop(); dragIn = nil }
            if dragOut == id { dragOut = nil }
            return
        }
        if command == "offer" {
            guard (3...4).contains(parts.count), let toward = Edge(rawValue: String(parts[1])),
                  let fraction = Int(parts[2]), (0...10000).contains(fraction) else { return }
            guard !layoutBlocked, toward.opposite == edge else { return decline("layout-mismatch") }
            if let handoffBlock { return decline(handoffBlock) }
            if parts.count == 4 && dragIn != String(parts[3]) { return decline("drag-not-ready") }
            guard let arrival = entrance(fraction, inset: 18) else { return decline("no-seam") }
            let desktop = console
            guard desktop != .inactive else { return decline("input-unavailable") }
            if desktop == .locked && (!allowLockedControl || parts.count != 3) {
                _ = wakeDisplayIfAsleep(at: arrival)
                return decline("desktop-locked")
            }
            reconcileLocalInput()
            guard heldButtons.isEmpty, heldKeys.isEmpty else { return decline("local-input-held") }
            if wakeDisplayIfAsleep(at: arrival) {
                wakingOffer = line
                wakingConsole = desktop
                wakeDeadline = ProcessInfo.processInfo.systemUptime + 0.30
                waitForDisplay(arrival)
                return
            }
            guard console == desktop else { return decline("input-unavailable") }
            releaseReceiver()
            takeoverDelta = .zero
            receiving = toward.opposite
            lockedReceiver = desktop == .locked
            dragReceiving = parts.count == 4
            if dragReceiving { dropWitness = (String(parts[3]), .remote) }
            remotePosition = arrival
            incomingHandoff = IncomingHandoff(started: ProcessInfo.processInfo.systemUptime, landing: arrival,
                                              returningEnabled: dragReceiving)
            postMove(remotePosition)
            // Waking a display may invalidate access between offer and ACK.
            // suspendControl sends return instead of confirming this handoff.
            guard mayControl(), checkConsole() else { return }
            nextMotionCheck = 0
            write(lockedReceiver ? "accepted-locked" : "accepted")
            if receiving != nil && !lockedReceiver { cursorLocator.land(at: arrival, from: .remote, dragging: dragReceiving) }
            reportHandoff("landed")
            report("已接受切屏")
        } else if command == "accepted", pending {
            guard checkConsole() else { return }
            guard HandoffPolicy.stillEligible(keys: heldKeys, trigger: edgeTrigger), shortcutKeys.isEmpty,
                  dragOffered ? heldButtons == [0] && dragOut != nil : heldButtons.isEmpty else {
                localReturn(reason: "本机按键仍按下，已取消切屏", pendingExit: .inputHeld)
                return
            }
            pending = false
            sending = true
            nextMotionCheck = 0
            cursorLocator.cancel()
            sourceCursor.capture(at: initiatingPosition)
            if dragOffered { startForwardedDrag() }
            report("已切到对侧")
        } else if command == "return-drag", parts.count == 3, sending {
            let id = String(parts[2])
            guard let fraction = Int(parts[1]), (0...10000).contains(fraction),
                  let point = entrance(fraction, inset: 18),
                  canResumeFileDrag(ticket: id, armed: dragIn, sending: sending,
                      allowed: !dragRelease.active && !layoutBlocked && !localPaused && !peerPaused && !localLocked,
                      buttons: heldButtons, hasKeys: !heldKeys.isEmpty, physicalDown: physicalLeft) else {
                restoreSource()
                if id == dragIn { FileHandle.standardError.write(Data("[native-drag] rejected \(id)\n".utf8)) }
                return
            }
            restoreSource(landing: point)
            remotePosition = point
            returnedDrag = id
            dropWitness = (id, .physical)
            cursorLocator.land(at: point, from: .returning, dragging: true)
            postButton(0, true)
            report("已接手回拖文件")
        } else if command == "return" {
            let reason: PendingExit = line == "return locked" ? .locked : line == "return dark" ? .dark : .peerReturned
            if let home = restoreSource(pendingExit: reason) { cursorLocator.land(at: home, from: .returning) }
        } else if command == "leave" {
            if incomingHandoff != nil { reportHandoff("source-left") }
            releaseReceiver()
        } else if let receiving, parts.count == 3, let a = Int(parts[1]), let b = Int(parts[2]) {
            switch command {
            case "move":
                let uptime = ProcessInfo.processInfo.systemUptime
                if let handoff = incomingHandoff, !handoff.firstMovement, (a != 0 || b != 0) {
                    reportHandoff("first-motion", since: handoff.started, now: uptime)
                    incomingHandoff?.firstMovement = true
                }
                let bounds = screen(at: remotePosition)
                let target = CGPoint(x: remotePosition.x + CGFloat(a), y: remotePosition.y + CGFloat(b))
                let hasLocalTarget = screenFrames.contains { $0.contains(target) }
                let atSeam = seams == nil || seam(at: remotePosition, in: bounds, tolerance: max(abs(CGFloat(a)), abs(CGFloat(b))) + 1) != nil
                if groupMode && !hasLocalTarget && !remoteLocked && injectedKeys.isEmpty && injectedButtons.isEmpty
                    && incomingHandoff?.returningEnabled != false {
                    for side in [Edge.left, .right, .up, .down] where side != receiving && side.crosses(target, leaving: bounds) {
                        guard mayControl() else { return }
                        write("group-point \(Int(floor(remotePosition.x))) \(Int(floor(remotePosition.y)))")
                        write("group-next \(side.rawValue) \(side.fraction(remotePosition, in: bounds))")
                        break
                    }
                }
                let crossed = !hasLocalTarget && atSeam && receiving.crosses(target, leaving: bounds)
                if receiving.outwardMotion(dx: Int64(a), dy: Int64(b)), returnFileDrag(at: remotePosition) { return }
                if let handoff = incomingHandoff, !handoff.returningEnabled,
                   receiving.returnEnabled(afterLanding: handoff.landing, position: target, elapsed: uptime - handoff.started) {
                    incomingHandoff?.returningEnabled = true
                }
                if crossed && incomingHandoff?.returningEnabled != false && !remoteLocked && injectedKeys.isEmpty
                    && (injectedButtons.isEmpty || (dragReceiving && injectedButtons == [0])) {
                    reportHandoff("returned")
                    releaseReceiver()
                    write("return")
                } else {
                    remotePosition = hasLocalTarget ? target : CGPoint(x: max(bounds.minX, min(bounds.maxX - 1, target.x)),
                                             y: max(bounds.minY, min(bounds.maxY - 1, target.y)))
                    let sample = readAt > 0 && !lockedReceiver && !remoteLocked && !awaitingDesktop
                    let before = sample ? DispatchTime.now().uptimeNanoseconds : 0
                    postMove(remotePosition)
                    if sample {
                        let after = DispatchTime.now().uptimeNanoseconds
                        let gap = lastMoveRead > 0 && readAt > lastMoveRead ? (readAt - lastMoveRead) / 1000 : 0
                        lastMoveRead = readAt
                        motionCount += 1
                        if gap >= 50000 { longGaps += 1 }
                        maxGapUs = max(maxGapUs, gap)
                        maxQueueUs = max(maxQueueUs, (dispatched - readAt) / 1000)
                        maxPostUs = max(maxPostUs, (after - before) / 1000)
                        if nextMotionReport == 0 { nextMotionReport = after + 2_000_000_000 }
                        if after >= nextMotionReport {
                            let summary = "[motion-stats] mac \(motionCount) \(longGaps) \(maxGapUs) \(maxQueueUs) \(maxPostUs) 0\n"
                            DispatchQueue.global(qos: .utility).async { FileHandle.standardError.write(Data(summary.utf8)) }
                            motionCount = 0; longGaps = 0
                            maxGapUs = 0; maxQueueUs = 0; maxPostUs = 0
                            nextMotionReport = after + 2_000_000_000
                        }
                    }
                    cursorLocator.move(to: remotePosition, dragging: dragReceiving || !injectedButtons.isEmpty)
                }
            case "button":
                receiveButton(a, down: b != 0)
            case "key":
                receiveKey(a, down: b != 0)
                petInput("key \(a) \(b)")
            case "wheel":
                if a != 0 { petInput("wheel \(a > 0 ? 1 : -1)") }
                post(CGEvent(scrollWheelEvent2Source: source, units: .line, wheelCount: 2,
                             wheel1: Int32(a), wheel2: Int32(b), wheel3: 0))
            default: break
            }
        }
    }

    private func reportHandoff(_ phase: String, since: TimeInterval? = nil, now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        guard managedControl, let started = since ?? incomingHandoff?.started else { return }
        let milliseconds = Int(max(0, now - started) * 1_000)
        FileHandle.standardError.write(Data("[native-handoff] \(phase) \(milliseconds)\n".utf8))
    }

    private func post(_ event: CGEvent?, tag: Int64 = marker) {
        #if INPUT_ACCESS_TESTS
        if let event { AccessFixture.posted.append(event.type) }
        #else
        event?.setIntegerValueField(.eventSourceUserData, value: tag)
        event?.post(tap: .cghidEventTap)
        #endif
    }

    private func cancelWake() {
        guard wakingOffer != nil else { return }
        wakingOffer = nil
        write("return")
    }

    private func waitForDisplay(_ point: CGPoint) {
        let deadline = wakeDeadline
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.04) { [weak self] in
            guard let self, let offer = self.wakingOffer, deadline == self.wakeDeadline else { return }
            let state = self.console
            if state != self.wakingConsole || (state == .locked && !self.allowLockedControl) {
                self.cancelWake()
            } else if ProcessInfo.processInfo.systemUptime >= deadline {
                self.wakingOffer = nil
                self.decline("display-dark")
            } else if self.displayAsleep(at: point) {
                self.waitForDisplay(point)
            } else {
                self.wakingOffer = nil
                self.receive(offer)
            }
        }
    }

    private func displayAsleep(at point: CGPoint) -> Bool {
        #if INPUT_ACCESS_TESTS
        return AccessFixture.asleep
        #else
        var display = CGMainDisplayID()
        var count: UInt32 = 0
        var target: CGDirectDisplayID = 0
        if CGGetDisplaysWithPoint(point, 1, &target, &count) == .success && count != 0 {
            display = target
        }
        return CGDisplayIsAsleep(display) != 0
        #endif
    }

    private func displayResult(_ value: String) {
        if managedControl { FileHandle.standardError.write(Data("[display-check] \(value)\n".utf8)) }
    }

    // Return true for a dark display even when the request failed. A click
    // intended only to wake the screen must never reach an unseen control.
    private func wakeDisplayIfAsleep(at point: CGPoint) -> Bool {
        guard displayAsleep(at: point) else { return false }
        let now = ProcessInfo.processInfo.systemUptime
        guard now >= nextWake else { return true }
        nextWake = now + 3
        wakeGeneration += 1
        let generation = wakeGeneration
        #if INPUT_ACCESS_TESTS
        AccessFixture.wakes += 1
        #else
        guard IOPMAssertionDeclareUserActivity("MouseRoam remote input" as CFString,
            kIOPMUserActiveRemote, &displayActivity) == kIOReturnSuccess else {
            displayResult("failed")
            return true
        }
        #endif
        displayResult("requested")
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { [weak self] in
            guard let self, generation == self.wakeGeneration, self.online else { return }
            self.displayResult(self.displayAsleep(at: point) ? "unconfirmed" : "lit")
        }
        return true
    }

    private func receiveButton(_ button: Int, down: Bool) {
        guard (0...2).contains(button) else { return }
        if down { cursorLocator.cancel() }
        if wakeOnlyButtons.contains(button) {
            if !down { wakeOnlyButtons.remove(button) }
            return
        }
        // Consume both halves of a wake click so it cannot activate an unseen control.
        if down, !dragReceiving, !injectedButtons.contains(button), wakeDisplayIfAsleep(at: remotePosition) {
            wakeOnlyButtons.insert(button)
            return
        }
        if dragReceiving {
            if button == 0, !down { finishDrop(.remote, at: remotePosition) }
            else if button != 0 || injectedButtons.contains(0) { finishDrop() }
        }
        postButton(button, down)
        petInput("button \(button) \(down ? 1 : 0)")
        if button == 0 && !down { dragReceiving = false }
    }

    private func receiveKey(_ key: Int, down: Bool) {
        if lockedReceiver {
            guard down || injectedKeys.contains(key) else { return }
            postKey(key, down)
            return
        }
        if down && key == 41 { finishDrop() }
        if key == remoteHistoryHeld {
            if !down { remoteHistoryHeld = nil }
            return
        }
        if key >= 224 && !down && !injectedKeys.contains(key) { return }
        if down && !injectedKeys.contains(key) && ProcessInfo.processInfo.systemUptime >= recordingUntil && history.matches(key, HistoryBinding.modifiers(injectedKeys)) {
            remoteHistoryHeld = key
            // Release remote modifiers before the first click in the picker.
            for mod in Array(injectedKeys) where (224...231).contains(mod) { postKey(mod, false) }
            write("history-open")
            return
        }
        postKey(key, down)
    }

    private func postKey(_ key: Int, _ down: Bool) {
        guard hidToPhysical[key] != nil else { return }
        let firstPasteDown = key == 25 && down && !injectedKeys.contains(key)
        if down { injectedKeys.insert(key) } else { injectedKeys.remove(key) }
        var flags: CGEventFlags = []
        for (left, right, flag): (Int, Int, CGEventFlags) in [
            (224, 228, .maskControl), (225, 229, .maskShift),
            (226, 230, .maskAlternate), (227, 231, .maskCommand)
        ] where injectedKeys.contains(left) || injectedKeys.contains(right) { flags.insert(flag) }
        if (84...99).contains(key) { flags.insert(.maskNumericPad) }
        var output = key
        if key < 224 && !lockedReceiver {
            guard let stroke = edits.stroke(key, down: down, flags: flags, convert: policy.convert) else { return }
            output = stroke.key
            flags = stroke.flags
        }
        guard let code = hidToPhysical[output] else { return }
        if !lockedReceiver, key == 25, finderPaste?.handlesPasteKey(down: down, flags: flags, origin: .peer,
            allow: flags == .maskCommand && online && receiving != nil && !pending && !sending
                && !localPaused && !peerPaused) == true { return }
        if !lockedReceiver && firstPasteDown && flags == .maskCommand { attachments?.passedPaste() }
        if !down && heldKeys.contains(output) { return }
        let event = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(code), keyDown: down)
        event?.flags = flags
        if key >= 224 { event?.type = .flagsChanged }
        post(event)
        if down && !lockedReceiver { reportTyping(key: key, flags: flags) }
    }

    private func postButton(_ button: Int, _ down: Bool) {
        let buttons: [CGMouseButton] = [.left, .right, .center]
        let types: [(CGEventType, CGEventType)] = [
            (.leftMouseDown, .leftMouseUp), (.rightMouseDown, .rightMouseUp), (.otherMouseDown, .otherMouseUp)
        ]
        guard buttons.indices.contains(button) else { return }
        if down { injectedButtons.insert(button) } else { injectedButtons.remove(button) }
        let event = CGEvent(mouseEventSource: source, mouseType: down ? types[button].0 : types[button].1,
                            mouseCursorPosition: remotePosition, mouseButton: buttons[button])
        let tag = down && button == 0 ? dropWitness.flatMap { $0.origin.downTag($0.id) } : nil
        post(event, tag: tag ?? marker)
    }

    private func postMove(_ position: CGPoint) {
        let type: CGEventType
        let button: CGMouseButton
        if injectedButtons.contains(0) { type = .leftMouseDragged; button = .left }
        else if injectedButtons.contains(1) { type = .rightMouseDragged; button = .right }
        else if injectedButtons.contains(2) { type = .otherMouseDragged; button = .center }
        else { type = .mouseMoved; button = .left }
        post(CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: position, mouseButton: button))
    }
}

#if !INPUT_ACCESS_TESTS
@main
enum MacInput {
    static func main() {
        // Only the explicit permission buttons invoke these modes. Never prompt during preflight.
        if CommandLine.arguments.dropFirst().first == "--request-listen" {
            _ = CGRequestListenEventAccess()
            return
        }
        if CommandLine.arguments.dropFirst().first == "--request-post" {
            _ = CGRequestPostEventAccess()
            return
        }
        if CommandLine.arguments.dropFirst().first == "--check-runtime" {
            exit(InputAuthority.current().rawValue)
        }
        if CommandLine.arguments.contains("--check") {
            print("Input Monitoring: \(CGPreflightListenEventAccess() ? "available" : "missing")")
            print("Accessibility / event posting: \(CGPreflightPostEventAccess() && AXIsProcessTrusted() ? "available" : "missing")")
            return
        }
        guard let argument = CommandLine.arguments.dropFirst().first, let edge = Edge(rawValue: argument) else {
            report("用法：Input <left|right|up|down>，或 Input --check")
            exit(2)
        }
        let bridge = InputBridge(edge: edge)
        guard bridge.run() else { exit(4) }
        defer { bridge.releaseCursorOnExit() }
        // CFRunLoop alone dispatches the event tap but not AppKit's window
        // server events. Keep the nonactivating helper's display state current.
        withExtendedLifetime(bridge) { NSApplication.shared.run() }
    }
}
#endif

private func stopAdapter() {
    // NSApplication.stop can wait for one more event when called by a timer
    // or the stdin reader. Wake only this process, never post a system event.
    DispatchQueue.main.async {
        let app = NSApplication.shared
        app.stop(nil)
        if let wake = NSEvent.otherEvent(with: .applicationDefined, location: .zero,
                modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: 0, context: nil, subtype: 0, data1: 0, data2: 0) {
            app.postEvent(wake, atStart: true)
        }
    }
}

private func emitAdapterDiagnostic(_ result: String) {
    FileHandle.standardError.write(Data("[native-diagnostic] adapter \(result)\n".utf8))
}
