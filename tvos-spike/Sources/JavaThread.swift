// SPDX-License-Identifier: LGPL-3.0-or-later
// A thread for Java (the default; --one-thread turns it off). A browser runs BD-J in a worker beside the player; here both ran on the script's
// one thread, so a menu's frame and the player's frame shared each sixtieth of a second. With this the BD-J worker
// (js/java.ts) runs in a script engine of its own on its own thread, as the package was written to run: messages go
// between the two engines through the app (Mailbox), and the memory a browser would share between the workers (the
// registers, the status block, the graphics plane, the class library's bytes) is the app's own, seen by both (Shared).
import Foundation
import JavaScriptCore
import QuartzCore

/** Memory of the app's that either script engine may hold a buffer over: a message carries it by address, not by copy. */
enum Shared {
    private static let lock = NSLock()
    private static var blocks: [UnsafeMutableRawPointer: Int] = [:]

    static func register(_ at: UnsafeMutableRawPointer, _ bytes: Int) { lock.lock(); blocks[at] = bytes; lock.unlock() }

    /** Whether `bytes` at `at` is exactly a block registered here. */
    static func holds(_ at: UnsafeMutableRawPointer, _ bytes: Int) -> Bool { lock.lock(); defer { lock.unlock() }; return blocks[at] == bytes }

    /** `sharedBuffer(bytes)`: a zeroed buffer on memory of the app's, kept for the app's life (the script's SharedArrayBuffer here). */
    static func install(_ ctx: JSContext) {
        let make: @convention(block) (Double) -> JSValue? = { bytes in
            let c = JSContext.current()!
            guard bytes.isFinite, bytes >= 0, bytes < Double(1 << 30) else { return JSValue(undefinedIn: c) }
            let n = max(Int(bytes), 1)
            guard let at = calloc(n, 1) else { return JSValue(undefinedIn: c) }
            register(at, Int(bytes))
            guard let ref = JSObjectMakeArrayBufferWithBytesNoCopy(c.jsGlobalContextRef, at, Int(bytes), { _, _ in }, nil, nil) else { return JSValue(undefinedIn: c) }
            return JSValue(jsValueRef: ref, in: c)
        }
        ctx.setObject(make, forKeyedSubscript: "sharedBuffer" as NSString)
        let nap: @convention(block) (Double) -> Void = { us in usleep(UInt32(max(0, min(us, 5000)))) }
        ctx.setObject(nap, forKeyedSubscript: "napUs" as NSString)
    }
}

/** Wakes a thread waiting for its next piece of work: its run loop is stopped (a promise of the engine's may settle there) and its semaphore signalled. */
final class Waker {
    private let semaphore = DispatchSemaphore(value: 0)
    private let lock = NSLock()
    private var runLoop: CFRunLoop?

    /** Called once by the thread that will wait. */
    func own() { lock.lock(); runLoop = CFRunLoopGetCurrent(); lock.unlock() }

    func wake() {
        semaphore.signal()
        lock.lock(); let r = runLoop; lock.unlock()
        if let r = r { CFRunLoopStop(r) }
    }

    /** Waits up to `seconds`, less when woken. The caller looks for its work again after any return. */
    func wait(_ seconds: Double) {
        guard seconds > 0 else { return }
        // a run loop with nothing to watch returns at once: then the semaphore does the waiting
        if CFRunLoopRunInMode(.defaultMode, seconds, true) == .finished { _ = semaphore.wait(timeout: .now() + seconds) }
        while semaphore.wait(timeout: .now()) == .success {}
    }
}

/** One engine's inbox: messages as JSON with their buffers beside it, taken by the thread that owns it. */
final class Mailbox {
    struct Part { let at: UnsafeMutableRawPointer; let bytes: Int; let copied: Bool }
    struct Message { let json: String; let parts: [Part] }
    private let lock = NSLock()
    private var queue: [Message] = []
    let waker = Waker()
    /** Whether anything waits, without taking it. */
    var pending: Bool { lock.lock(); defer { lock.unlock() }; return !queue.isEmpty }

    /**
     * `mailSend(json, buffers)` on the sender's context: each buffer of `buffers` goes by address when it is the app's
     * memory (Shared), else as a copy the receiver will own.
     */
    func installSend(_ ctx: JSContext) {
        let send: @convention(block) (String, JSValue) -> Void = { [weak self] json, buffers in
            guard let self = self else { return }
            let c = JSContext.current()!.jsGlobalContextRef!
            var parts: [Part] = []
            let n = Int(buffers.objectForKeyedSubscript("length")?.toInt32() ?? 0)
            for i in 0..<n {
                guard let o = buffers.objectAtIndexedSubscript(i)?.jsValueRef else { continue }
                let bytes = JSObjectGetArrayBufferByteLength(c, o, nil)
                guard let at = JSObjectGetArrayBufferBytesPtr(c, o, nil) else { parts.append(Part(at: malloc(1)!, bytes: 0, copied: true)); continue }
                if Shared.holds(at, bytes) { parts.append(Part(at: at, bytes: bytes, copied: false)); continue }
                let copy = malloc(max(bytes, 1))!
                memcpy(copy, at, bytes)
                parts.append(Part(at: copy, bytes: bytes, copied: true))
            }
            self.lock.lock(); self.queue.append(Message(json: json, parts: parts)); self.lock.unlock()
            self.waker.wake()
        }
        ctx.setObject(send, forKeyedSubscript: "mailSend" as NSString)
    }

    /** `mailTake()` on the owner's context: what arrived, as [json, [buffer…]] rows; a copied buffer is freed with its ArrayBuffer. */
    func installTake(_ ctx: JSContext) {
        let take: @convention(block) () -> JSValue? = { [weak self] in
            let ctx = JSContext.current()!
            let c = ctx.jsGlobalContextRef!
            let out = JSValue(newArrayIn: ctx)!
            guard let self = self else { return out }
            self.lock.lock(); let list = self.queue; self.queue.removeAll(); self.lock.unlock()
            for (i, m) in list.enumerated() {
                let buffers = JSValue(newArrayIn: ctx)!
                for (k, p) in m.parts.enumerated() {
                    let ref = p.copied
                        ? JSObjectMakeArrayBufferWithBytesNoCopy(c, p.at, p.bytes, { at, _ in free(at) }, nil, nil)
                        : JSObjectMakeArrayBufferWithBytesNoCopy(c, p.at, p.bytes, { _, _ in }, nil, nil)
                    buffers.setObject(JSValue(jsValueRef: ref, in: ctx), atIndexedSubscript: k)
                }
                let row = JSValue(newArrayIn: ctx)!
                row.setObject(m.json, atIndexedSubscript: 0)
                row.setObject(buffers, atIndexedSubscript: 1)
                out.setObject(row, atIndexedSubscript: i)
            }
            return out
        }
        ctx.setObject(take, forKeyedSubscript: "mailTake" as NSString)
    }
}

/** Java's thread: its script engine, its loop, and the two inboxes between it and the player's. */
final class JavaThread {
    static let shared = JavaThread()
    let toJava = Mailbox()
    let toEngine = Mailbox()
    private(set) var started = false
    private let statLock = NSLock()
    private var busy = 0.0
    private var worst = 0.0

    /** Java's time in its turns so far (ms), as the one-thread mode's idleTotal counts it. */
    var busyMs: Double { statLock.lock(); defer { statLock.unlock() }; return busy }
    /** The longest turn since the last asking (ms). */
    func takeWorstMs() -> Double { statLock.lock(); defer { statLock.unlock() }; let w = worst; worst = 0; return w }

    /** Starts the thread (once). `say` is the app's log. */
    func start(say: @escaping (String) -> Void) {
        guard !started else { return }
        started = true
        // the JVM's interpreter recurses deeply, as on the player's thread
        let thread = Thread { [weak self] in self?.run(say) }
        thread.stackSize = 64 << 20
        thread.name = "java"
        // a menu's frames are made here: the highest class, so the system gives it a fast core beside the player's
        thread.qualityOfService = .userInteractive
        thread.start()
    }

    private func run(_ say: @escaping (String) -> Void) {
        let args = ProcessInfo.processInfo.arguments
        guard let ctx = JSContext(virtualMachine: JSVirtualMachine()) else { return say("Java's thread: no JSContext") }
        toJava.waker.own()
        ctx.exceptionHandler = { _, e in say("Java's thread, exception: \(e?.toString() ?? "?") \(e?.objectForKeyedSubscript("stack")?.toString() ?? "")") }
        let sayFn: @convention(block) (String) -> Void = { say($0) }
        let nowFn: @convention(block) () -> Double = { CACurrentMediaTime() * 1000 }
        ctx.setObject(sayFn, forKeyedSubscript: "say" as NSString)
        ctx.setObject(nowFn, forKeyedSubscript: "now" as NSString)
        ctx.setObject(bundledFileReader(), forKeyedSubscript: "readBin" as NSString)
        // its own HTTP (the disc's files, read by the BD-J worker's own reader), which wakes this thread when a read ends
        let net = Net()
        net.onDone = { [weak self] in self?.toJava.waker.wake() }
        let netStart: @convention(block) (Int, String, String, String, String) -> Void = { id, url, range, auth, body in net.start(id, url, range: range, auth: auth, body: body) }
        let netCancel: @convention(block) (Int) -> Void = { net.cancel($0) }
        let netTake: @convention(block) () -> [Any] = { net.take(JSContext.current()!) }
        ctx.setObject(netStart, forKeyedSubscript: "netStart" as NSString)
        ctx.setObject(netCancel, forKeyedSubscript: "netCancel" as NSString)
        ctx.setObject(netTake, forKeyedSubscript: "netTake" as NSString)
        Shared.install(ctx)
        toEngine.installSend(ctx)
        toJava.installTake(ctx)
        NativeLoop.install(ctx)
        installJavaNatives(ctx)
        if let i = args.firstIndex(of: "--slice"), i + 1 < args.count, let n = Int(args[i + 1]) { ctx.setObject(n, forKeyedSubscript: "BDJ_SLICE" as NSString) }
        if args.contains("--trail") { ctx.setObject(true, forKeyedSubscript: "TRAIL" as NSString) }
        if args.contains("--bdj-verify-off") { ctx.evaluateScript("globalThis.process = { env: { BDJ_VERIFY: 'off' } };") }
        guard let url = Bundle.main.url(forResource: "java", withExtension: "js"), let src = try? String(contentsOf: url, encoding: .utf8) else { return say("Java's thread: no java.js") }
        ctx.evaluateScript(src, withSourceURL: url)
        guard let turn = ctx.objectForKeyedSubscript("turn"), !turn.isUndefined, let waitMs = ctx.objectForKeyedSubscript("waitMs"), !waitMs.isUndefined else { return say("Java's thread: java.js made no turn()") }
        say("Java's thread: started")
        // turn() does what is due (messages, timers, reads that ended, Java's queued slices); the promise jobs it
        // settled run as its call returns, and they are what queue Java's next slices, so the wait is asked for after:
        // waitMs() answers the milliseconds this thread may wait, 0 when more is queued, -1 when nothing is scheduled
        while true {
            let t0 = CACurrentMediaTime()
            turn.call(withArguments: [])
            let next = waitMs.call(withArguments: [])?.toDouble() ?? -1
            let ms = (CACurrentMediaTime() - t0) * 1000
            // a turn that found nothing to do is waiting, not work
            if next == 0 || ms > 0.2 { statLock.lock(); busy += ms; worst = max(worst, ms); statLock.unlock() }
            if next == 0 { continue }
            if toJava.pending { continue }
            toJava.waker.wait(next > 0 ? min(next, 50) / 1000 : 0.05)
        }
    }
}
