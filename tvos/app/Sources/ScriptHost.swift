// SPDX-License-Identifier: LGPL-3.0-or-later
import AVFoundation
import Foundation
import JavaScriptCore
import QuartzCore
import UIKit

/**
 * The app's script (js/main.ts) on a thread of its own: it decides every screen and runs the player, and this passes
 * its screens out and the viewer's actions in. Both are handed over as they happen, and each wakes its reader.
 */
final class ScriptHost: ObservableObject {
    /** A NAS to pair with at the start, by its API's address and a pairing code. */
    struct Invite {
        let nas: String
        let code: String
    }

    /** What the screen shows now. Published on the main thread. */
    @Published private(set) var state: ViewState

    /** Something asked of the script; `dropped` answers for it when there is no script to ask. */
    private struct Call {
        let number: Int
        let make: (JSContext) -> Void
        let dropped: () -> Void
    }

    /** What is said when the script could not start: there is nothing left to ask it. */
    static let failedMessage = "Seikō couldn't start. Close the app and open it again."

    /** What is said when the script has stopped taking what is asked of it. Its screen leaves Menu to the system. */
    static let stoppedMessage = "Seikō stopped responding. Close the app and open it again."

    /** What other threads ask of the script, in order, taken by its thread. */
    private var calls: [Call] = []
    private var lastCall = 0
    /** How often the app has left the screen. */
    private var leaves = 0
    /** The script could not start: nothing will ever take a call. */
    private var failed = false
    private let lock = NSLock()
    /** Views waiting for a picture's address, by the number their question went with. */
    private var asks: [Int: CheckedContinuation<URL?, Never>] = [:]
    private var lastAsk = 0
    /** States are decoded here, in order, rather than on the player's thread. */
    private let decoding = DispatchQueue(label: "dev.seikou.tv.states", qos: .userInitiated)
    private var started = false
    /** Its waker is what this thread waits on, for Java's messages and for everything else that may arrive. */
    private let inbox = JavaThread.shared.toEngine
    private let script: URL?

    /** A `back` the script has yet to take, and how long it still has, not counting time off screen. Main thread, as the two below. */
    private var back: (call: Int, left: Double, since: Double, timer: Timer?)?
    private var active = true
    /** The screen that the words of a stopped script took the place of. */
    private var stopped: ViewState?
    private let patience: Double

    /**
     * A host that has not been started keeps showing `state`. `script` is the file it runs, and `patience` how many
     * seconds it has to take a `back`.
     */
    init(state: ViewState = .starting(message: nil), script: URL? = Bundle.main.url(forResource: "main", withExtension: "js"), patience: Double = 5) {
        self.state = state
        self.script = script
        self.patience = patience
    }

    /** Starts the script (once), on the main thread. `NativeLoop.reserve()` comes before. */
    func start(invite: Invite? = nil) {
        guard !started else { return }
        started = true
        // an output that put itself away tells the script on the script's next turn
        AudioOut.shared.onRemake = { [weak self] in
            self?.call { ctx in
                // a change of route read meanwhile has told the script already
                AudioOut.shared.ifAwaited { ctx.objectForKeyedSubscript("soundRouteChanged").call(withArguments: []) }
            }
        }
        // the output is the script thread's: a change of the sound's route is taken there, and the script then told
        NotificationCenter.default.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: nil) { [weak self] _ in
            self?.call {
                if AudioOut.shared.routeChanged() { $0.objectForKeyedSubscript("soundRouteChanged").call(withArguments: []) }
            }
        }
        let name = UIDevice.current.name
        let thread = Thread { [self] in run(deviceName: name, invite: invite) }
        // the player's parsers recurse deeply, and there is no JIT to make their frames small
        thread.stackSize = 64 << 20
        thread.name = "script"
        thread.qualityOfService = .userInteractive
        thread.start()
    }

    /** Tells the script what the viewer did. From any thread; the answer is the next `state`, if anything changes. */
    func send(_ action: Action) {
        guard let json = try? JSONEncoder().encode(action) else { return }
        let text = String(decoding: json, as: UTF8.self)
        let number = call { $0.objectForKeyedSubscript("act").call(withArguments: [text]) }
        if case .back = action, let number { DispatchQueue.main.async { self.expect(number) } }
    }

    // MARK: - A script that has stopped

    /**
     * Every screen leaves Menu to the script, so one that has stopped would hold the viewer there. What counts is that
     * it takes the call: a `back` that changes nothing, or takes long to, is no sign of trouble.
     */
    private func expect(_ call: Int) {
        // an earlier one that still waits runs out first
        guard started, !(back.map { waits($0.call) } ?? false) else { return }
        back?.timer?.invalidate()
        back = (call, patience, 0, nil)
        if active { runDown() }
    }

    private func runDown() {
        guard let left = back?.left else { return }
        back?.since = CACurrentMediaTime()
        back?.timer = .scheduledTimer(withTimeInterval: left, repeats: false) { [weak self] _ in self?.giveUp() }
    }

    private func giveUp() {
        guard let call = back?.call else { return }
        back = nil
        guard waits(call), stopped == nil else { return }
        say("the script has stopped answering")
        stopped = state
        state = .starting(message: Self.stoppedMessage)
    }

    private func waits(_ call: Int) -> Bool { lock.withLock { calls.contains { $0.number == call } } }

    /** The script goes on after all. Its next screen may be long in coming, so the one before the words is back until then. */
    private func recover() {
        guard let before = stopped else { return }
        put(before)
    }

    #if DEBUG
    /** Shows a state no script made, for a test of the app. On the main thread. */
    func show(_ next: ViewState) { put(next) }
    #endif

    private func put(_ next: ViewState) {
        stopped = nil
        state = next
    }

    /** The app has left the screen (false) or is back on it (true). On the main thread. */
    func setActive(_ on: Bool) {
        if on != active {
            active = on
            if on {
                runDown()
            } else if let waiting = back {
                waiting.timer?.invalidate()
                back?.left = max(0, waiting.left - (CACurrentMediaTime() - waiting.since))
            }
        }
        // the deinterlacer stops before the system takes the decoder and the GPU away
        let left = lock.withLock {
            if !on {
                leaves += 1
                Deinterlace.setAppOnScreen(false)
            }
            return leaves
        }
        call { [self] in
            if on { AudioOut.shared.resume() }
            $0.objectForKeyedSubscript("setActive").call(withArguments: [on])
            // and goes on once the script has had the lost pictures decoded again, unless the app has left meanwhile
            if on { lock.withLock { if leaves == left { Deinterlace.setAppOnScreen(true) } } }
        }
    }

    /**
     * Where the picture `id` of a state is fetched from now, or nil when there is none to be had. The address carries
     * the session's token: ask again for each fetch, and neither keep nor log it.
     */
    func artAddress(_ id: String, large: Bool) async -> URL? {
        await withCheckedContinuation { asked in
            lock.lock()
            lastAsk += 1
            let ask = lastAsk
            asks[ask] = asked
            lock.unlock()
            call({ $0.objectForKeyedSubscript("art").call(withArguments: [ask, id, large ? "large" : "small"]) }, dropped: { self.answerArt(ask, nil) })
        }
    }

    #if DEBUG
    /** How many calls the script has yet to take; of a host that was never started, all there were. */
    var callsWaiting: Int { lock.withLock { calls.count } }
    #endif

    /** What the pairing code field shows for `typed` (the site's grouping, by the script). Never logged. */
    func groupedCode(_ typed: String) async -> String {
        await withCheckedContinuation { answered in
            call({
                let grouped = $0.objectForKeyedSubscript("groupCode").call(withArguments: [typed])
                answered.resume(returning: grouped?.isString == true ? grouped!.toString() : typed)
            }, dropped: { answered.resume(returning: typed) })
        }
    }

    /** The call's number; nil when there is no script to take it. */
    @discardableResult
    private func call(_ make: @escaping (JSContext) -> Void, dropped: @escaping () -> Void = {}) -> Int? {
        let number: Int? = lock.withLock {
            if failed { return nil }
            lastCall += 1
            calls.append(Call(number: lastCall, make: make, dropped: dropped))
            return lastCall
        }
        if number != nil { inbox.waker.wake() } else { dropped() }
        return number
    }

    /** There is no script, and there will be none: the screen says so, and what was asked, or is from now on, gets no answer. */
    private func fail(_ why: String) {
        say(why)
        let left = lock.withLock {
            failed = true
            defer { calls.removeAll() }
            return calls
        }
        for call in left { call.dropped() }
        DispatchQueue.main.async { self.put(.starting(message: Self.failedMessage)) }
    }

    // MARK: - The script's thread

    private func run(deviceName: String, invite: Invite?) {
        inbox.waker.own()
        guard let ctx = JSContext(), let script, let source = try? String(contentsOf: script, encoding: .utf8) else { return fail("the app has no script to run") }
        ctx.exceptionHandler = { _, e in say("exception: \(e?.toString() ?? "?") \(e?.objectForKeyedSubscript("stack")?.toString() ?? "")") }
        say(NativeLoop.status)
        install(ctx, deviceName: deviceName, invite: invite)
        ctx.evaluateScript(source, withSourceURL: script)
        guard let frame = ctx.objectForKeyedSubscript("frame"), let idle = ctx.objectForKeyedSubscript("idle"),
              let nextTimerMs = ctx.objectForKeyedSubscript("nextTimerMs"), !frame.isUndefined else { return fail("the script did not start") }
        JavaThread.shared.start(say: say)

        var next = CACurrentMediaTime()
        while true {
            // what the calls leave to be released goes with each frame
            autoreleasepool {
                deliver(ctx)
                frame.call(withArguments: [])
                // promises the system settles (a compiled WebAssembly module) are handed over by the run loop, also
                // when a slow frame leaves no time to wait
                CFRunLoopRunInMode(.defaultMode, 0, true)
                next = max(next + 1.0 / 60, CACurrentMediaTime())
                between(until: next, ctx, idle, nextTimerMs)
            }
        }
    }

    /** What is due before the next frame, then a wait for it that ends early when something arrives. */
    private func between(until next: Double, _ ctx: JSContext, _ idle: JSValue, _ nextTimerMs: JSValue) {
        while true {
            deliver(ctx)
            let left = next - CACurrentMediaTime()
            if left <= 0 { return }
            var wait = left
            // a turn of the engine's work takes a few milliseconds: none is begun that the frame would wait for
            if left > 0.003 {
                if idle.call(withArguments: []).toBool() { continue }
                let ms = nextTimerMs.call(withArguments: []).toDouble()
                if ms == 0 { continue }
                if ms > 0 { wait = min(left, ms / 1000) }
            }
            inbox.waker.wait(wait)
        }
    }

    private func deliver(_ ctx: JSContext) {
        lock.lock()
        let taken = calls
        calls.removeAll()
        lock.unlock()
        if taken.isEmpty { return }
        DispatchQueue.main.async { self.recover() }
        for call in taken { call.make(ctx) }
    }

    /** A new state from the script, on its thread. */
    private func show(_ json: String) {
        decoding.async { [self] in
            do {
                let next = try JSONDecoder().decode(ViewState.self, from: Data(json.utf8))
                DispatchQueue.main.async { self.put(next) }
            } catch {
                say("a screen could not be read: \(error)")
            }
        }
    }

    private func answerArt(_ ask: Int, _ address: String?) {
        lock.lock()
        let asked = asks.removeValue(forKey: ask)
        lock.unlock()
        asked?.resume(returning: address.flatMap { URL(string: $0) })
    }

    /** Puts everything js/main.ts asks of the app (`AppGlobals`) on its context. */
    private func install(_ ctx: JSContext, deviceName: String, invite: Invite?) {
        let set = { (name: String, value: Any) in ctx.setObject(value, forKeyedSubscript: name as NSString) }

        let sayFn: @convention(block) (String) -> Void = { say($0) }
        let nowFn: @convention(block) () -> Double = { CACurrentMediaTime() * 1000 }
        set("say", sayFn)
        set("now", nowFn)
        set("readBin", bundledFileReader())
        // a finished request is taken at once, not at the next frame
        let net = Net()
        net.onDone = { [inbox] in inbox.waker.wake() }
        net.install(ctx)
        installPlayerNatives(ctx)
        Deinterlace.setAppNews { [inbox] in inbox.waker.wake() }
        // Java's thread: messages, the memory both engines see, and the graphics plane
        Shared.install(ctx)
        JavaThread.shared.toJava.installSend(ctx)
        inbox.installTake(ctx)
        NativeLoop.install(ctx)

        let showFn: @convention(block) (String) -> Void = { [self] in show($0) }
        let artFn: @convention(block) (Int, JSValue) -> Void = { [self] ask, address in answerArt(ask, address.isString ? address.toString() : nil) }
        set("hostShow", showFn)
        set("hostArt", artFn)

        // the app's preferences: tvOS gives an app no other storage that it does not empty when space is short
        let getFn: @convention(block) (String) -> Any = { UserDefaults.standard.string(forKey: "keep.\($0)") ?? NSNull() }
        let setFn: @convention(block) (String, JSValue) -> Void = { UserDefaults.standard.set($1.isString ? $1.toString() : nil, forKey: "keep.\($0)") }
        set("hostKeepGet", getFn)
        set("hostKeepSet", setFn)

        let makeFn: @convention(block) () -> Any = { DeviceKeys.make() ?? NSNull() }
        let signFn: @convention(block) (String, JSValue) -> Any = { handle, data in
            guard let b = typedArrayBytes(data) else { return errSecParam }
            switch DeviceKeys.sign(handle, Data(b)) {
            case let .signed(signature): return uint8Array(signature, in: JSContext.current()!) ?? errSecAllocate
            case .noKey: return NSNull()
            case let .unreadable(status): return status
            }
        }
        let forgetFn: @convention(block) (String) -> Void = { DeviceKeys.forget($0) }
        let allFn: @convention(block) () -> [String] = { DeviceKeys.all() }
        set("hostKeysMake", makeFn)
        set("hostKeysSign", signFn)
        set("hostKeysForget", forgetFn)
        set("hostKeysAll", allFn)

        set("HOST_LANGUAGE", Locale.preferredLanguages.first ?? "en")
        set("HOST_DEVICE_NAME", deviceName)
        if let invite { set("HOST_INVITE", ["nas": invite.nas, "code": invite.code]) }
    }
}
