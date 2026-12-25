// SPDX-License-Identifier: LGPL-3.0-or-later
// Whether Java could have a thread of its own here (--two-engines): two script engines, each on its own thread, over
// one piece of the app's memory. It reports whether they run at once (each loop's time alone and together), whether
// Atomics on that memory are atomic between them (a counter both add to, beside a plain one that loses updates), and
// what Atomics.wait answers there (a browser's workers wait on shared memory; a buffer made by the app is not shared).
import Foundation
import JavaScriptCore
import QuartzCore

func twoEnginesCheck(_ say: (String) -> Void) {
    let bytes = 4096
    let mem = UnsafeMutableRawPointer.allocate(byteCount: bytes, alignment: 16)
    mem.initializeMemory(as: UInt8.self, repeating: 0, count: bytes)
    defer { mem.deallocate() }
    func context() -> JSContext {
        let ctx = JSContext(virtualMachine: JSVirtualMachine())!
        let buf = JSObjectMakeArrayBufferWithBytesNoCopy(ctx.jsGlobalContextRef, mem, bytes, { _, _ in }, nil, nil)
        ctx.setObject(JSValue(jsValueRef: buf, in: ctx), forKeyedSubscript: "shared" as NSString)
        let nowFn: @convention(block) () -> Double = { CACurrentMediaTime() * 1000 }
        ctx.setObject(nowFn, forKeyedSubscript: "now" as NSString)
        return ctx
    }
    let turns = 400_000
    let work = """
    (function () {
      const a = new Int32Array(shared);
      const t0 = now(); let spin = 0;
      for (let i = 0; i < \(turns); i++) { Atomics.add(a, 0, 1); a[1] = a[1] + 1; spin += i & 7; }
      const ms = now() - t0;
      let wait = 'allowed'; try { Atomics.wait(a, 2, 0, 0); } catch (e) { wait = 'refused'; }
      return Math.round(ms) + ' ms, Atomics.wait ' + wait;
    })()
    """
    let alone = context().evaluateScript(work)?.toString() ?? "?"
    let a = mem.bindMemory(to: Int32.self, capacity: 4)
    a[0] = 0; a[1] = 0
    let group = DispatchGroup()
    let lock = NSLock()
    var results = ["", ""]
    let t0 = CACurrentMediaTime()
    for n in 0..<2 {
        group.enter()
        let thread = Thread {
            let r = context().evaluateScript(work)?.toString() ?? "?"
            lock.lock(); results[n] = r; lock.unlock()
            group.leave()
        }
        thread.stackSize = 16 << 20
        thread.start()
    }
    group.wait()
    let wall = (CACurrentMediaTime() - t0) * 1000
    say("two engines: one alone \(alone); two at once \(results[0]) and \(results[1]), \(Int(wall)) ms in all")
    say("two engines: Atomics.add counted \(a[0]) of \(2 * turns); a plain add counted \(a[1]) (fewer shows they ran at once)")
    // the same without the shared words, which the two were fighting over: what one costs the other when each keeps to itself
    let own = "(function () { const t0 = now(); let x = 0; for (let i = 0; i < \(turns * 4); i++) { x = (x + (i & 7)) | 0; } return Math.round(now() - t0); })()"
    let ownAlone = context().evaluateScript(own)?.toInt32() ?? -1
    var ownTogether: [Int32] = [0, 0]
    for n in 0..<2 {
        group.enter()
        let thread = Thread {
            let r = context().evaluateScript(own)?.toInt32() ?? -1
            lock.lock(); ownTogether[n] = r; lock.unlock()
            group.leave()
        }
        thread.stackSize = 16 << 20
        thread.start()
    }
    group.wait()
    say("two engines: a loop of its own, alone \(ownAlone) ms; two at once \(ownTogether[0]) and \(ownTogether[1]) ms")
}
