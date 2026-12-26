// SPDX-License-Identifier: LGPL-3.0-or-later
import Foundation
import JavaScriptCore
import QuartzCore
import UIKit

/** Writes a line to the app's log. An address or a token in it is left out, whoever wrote the line. */
func say(_ line: String) {
    var text = line
    for (secret, shown) in [("(?i)\\b(https?|wss?)://[^\\s\"'<>]+", "<address>"), ("(?i)\\bbearer\\s+\\S+", "<token>"), ("([?&]t=)[^&\\s]+", "$1<token>")] {
        text = text.replacingOccurrences(of: secret, with: shown, options: .regularExpression)
    }
    print(text)
    fflush(stdout)
}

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
        let make: (JSContext) -> Void
        let dropped: () -> Void
    }

    /** What is said when the script could not start: there is nothing left to ask it. */
    static let failedMessage = "Seikō couldn't start. Close the app and open it again."

    /** What other threads ask of the script, in order, taken by its thread. */
    private var calls: [Call] = []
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

    /** A host that has not been started keeps showing `state`. `script` is the file it runs. */
    init(state: ViewState = .starting(message: nil), script: URL? = Bundle.main.url(forResource: "main", withExtension: "js")) {
        self.state = state
        self.script = script
    }

    /** Starts the script (once), on the main thread. `NativeLoop.reserve()` comes before. */
    func start(invite: Invite? = nil) {
        guard !started else { return }
        started = true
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
        call { $0.objectForKeyedSubscript("act").call(withArguments: [text]) }
    }

    /** The app has left the screen (false) or is back on it (true). */
    func setActive(_ on: Bool) {
        call {
            if on { AudioOut.shared.resume() }
            $0.objectForKeyedSubscript("setActive").call(withArguments: [on])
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

    private func call(_ make: @escaping (JSContext) -> Void, dropped: @escaping () -> Void = {}) {
        let taken = lock.withLock {
            if !failed { calls.append(Call(make: make, dropped: dropped)) }
            return !failed
        }
        if taken { inbox.waker.wake() } else { dropped() }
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
        DispatchQueue.main.async { self.state = .starting(message: Self.failedMessage) }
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
        for call in taken { call.make(ctx) }
    }

    /** A new state from the script, on its thread. */
    private func show(_ json: String) {
        decoding.async { [self] in
            do {
                let next = try JSONDecoder().decode(ViewState.self, from: Data(json.utf8))
                DispatchQueue.main.async { self.state = next }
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
