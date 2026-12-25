// SPDX-License-Identifier: LGPL-3.0-or-later
// A throwaway measurement: Seikou's demuxer and BD-J JVM in JavaScriptCore on an Apple TV, where it runs without a JIT.
import JavaScriptCore
import SwiftUI

final class Bench: ObservableObject {
    /** Whether the app is on screen (set on the main thread, read by the script's thread). */
    static var active = true
    /** The longest turn of queued work since the script last asked (milliseconds). */
    static var idleWorst = 0.0
    /** All the time queued work has taken (milliseconds). */
    static var idleTotal = 0.0

    @Published var lines: [String] = ["starting…"]
    @Published var paused = false
    @Published var front = FrontState()

    func start() {
        // the JVM's interpreter recurses deeply, so the script gets a thread with a large stack
        let thread = Thread { [weak self] in self?.run() }
        thread.stackSize = 64 << 20
        thread.start()
    }

    private func say(_ s: String) {
        print(s)
        fflush(stdout)
        DispatchQueue.main.async { self.lines.append(s) }
    }

    private func run() {
        // --script audio|engine|bench runs a measurement in place of the player
        let args = ProcessInfo.processInfo.arguments
        let script = args.contains("--native-smoke") ? "native-smoke" : args.firstIndex(of: "--script").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } ?? "play"
        say(NativeLoop.status)
        if CommandLine.arguments.contains("--reserve") { reserveProbe { self.say($0) }; return }
        if CommandLine.arguments.contains("--swift-loop") { swiftLoopBench { self.say($0) }; crossingBench { self.say($0) }; say("swift loop done"); return }
        guard let ctx = JSContext() else { return say("no JSContext") }
        // --bdj-ts: BD-J on the TypeScript interpreter, the C module left out of the context
        if args.contains("--bdj-ts") { ctx.setObject("native mode off: --bdj-ts", forKeyedSubscript: "__bdjNativeStatus" as NSString) } else { NativeLoop.install(ctx) }
        // whether this context has a JIT, as the Mac native host checks: a counting loop's time a turn, in a function
        // called often enough to be compiled (about 4.5 ns a turn in JavaScriptCore's interpreter on an M-series Mac,
        // 0.3 with its JIT). The Apple TV has none; the simulator has one unless launched with --jit-off.
        let loopNs = ctx.evaluateScript("(() => { const now = () => Date.now(); function f(n) { let s = 0; for (let i = 0; i < n; i++) s = (s + i) | 0; return s; } for (let k = 0; k < 200; k++) f(1e4); const t0 = now(); const s = f(2e7); return (now() - t0) * 1e6 / 2e7 + (s & 0); })()")?.toDouble() ?? 0
        say("JavaScript: a counting loop takes \(String(format: "%.2f", loopNs)) ns a turn, so the JIT is \(loopNs > 2 ? "off" : "ON")\(args.contains("--jit-off") ? " (launched with --jit-off)" : "")")
        if args.contains("--two-engines") { twoEnginesCheck(say) }
        // --bench-args "<arguments>": the arguments of --script interp (tools/bdj-bench/interp-bench.ts: [rounds [micro|each|count]])
        ctx.setObject(args.firstIndex(of: "--bench-args").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } ?? "", forKeyedSubscript: "BENCH_ARGS" as NSString)
        ctx.exceptionHandler = { [weak self] _, e in self?.say("exception: \(e?.toString() ?? "?") \(e?.objectForKeyedSubscript("stack")?.toString() ?? "")") }
        let sayFn: @convention(block) (String) -> Void = { [weak self] s in self?.say(s) }
        let nowFn: @convention(block) () -> Double = { CACurrentMediaTime() * 1000 }
        // a bundled file as a Uint8Array over a copy the context owns
        let readFn: @convention(block) (String) -> JSValue? = { name in
            let c = JSContext.current()!
            let file = name as NSString
            guard let url = Bundle.main.url(forResource: file.deletingPathExtension, withExtension: file.pathExtension),
                  let data = try? Data(contentsOf: url, options: .alwaysMapped) else { return JSValue(nullIn: c) }
            // mapped, not copied (a packed disc is hundreds of megabytes); the context reads it for the app's life
            let held = Unmanaged.passRetained(data as NSData)
            let ref = JSObjectMakeTypedArrayWithBytesNoCopy(c.jsGlobalContextRef, kJSTypedArrayTypeUint8Array, UnsafeMutableRawPointer(mutating: held.takeUnretainedValue().bytes), data.count, { _, _ in }, nil, nil)
            return JSValue(jsValueRef: ref, in: c)
        }
        let netStart: @convention(block) (Int, String, String, String, String) -> Void = { id, url, range, auth, body in Net.shared.start(id, url, range: range, auth: auth, body: body) }
        let jwkFn: @convention(block) () -> String = { Auth.jwk() }
        let signFn: @convention(block) (String) -> String = { Auth.sign($0) }
        let getFn: @convention(block) (String) -> String = { UserDefaults.standard.string(forKey: $0) ?? "" }
        let setFn: @convention(block) (String, String) -> Void = { UserDefaults.standard.set($1, forKey: $0) }
        let uiStateFn: @convention(block) (String) -> Void = { [weak self] json in
            guard let st = try? JSONDecoder().decode(FrontState.self, from: Data(json.utf8)) else { return }
            DispatchQueue.main.async {
                if st.screen != "playing" { for o in Overlay.planes { o.layer.contents = nil } }
                self?.front = st
            }
        }
        let uiTakeFn: @convention(block) () -> String = { Front.shared.take() }
        ctx.setObject(uiStateFn, forKeyedSubscript: "uiState" as NSString)
        ctx.setObject(uiTakeFn, forKeyedSubscript: "uiTake" as NSString)
        // tests: --nas <API base> pairs there without the lookup; --ui <command> and --ui-after <seconds> <command> stand in for the remote
        let at = { (k: String, n: Int) -> String in args.firstIndex(of: k).flatMap { $0 + n < args.count ? args[$0 + n] : nil } ?? "" }
        ctx.setObject(at("--nas", 1), forKeyedSubscript: "PAIR_NAS" as NSString)
        if let n = Int(at("--slice", 1)) { ctx.setObject(n, forKeyedSubscript: "BDJ_SLICE" as NSString) }
        if args.contains("--bdj-profile") { ctx.setObject(true, forKeyedSubscript: "BDJ_PROFILE" as NSString) }
        if args.contains("--timers-at-frame") { ctx.setObject(true, forKeyedSubscript: "TIMERS_AT_FRAME" as NSString) }
        // --trail: after each key, a line for every drawing, network read and call from Java, and the threads sampled on
        // every frame; without it only a summary of the drawings' gaps, so that measuring does not slow what it measures
        if args.contains("--trail") { ctx.setObject(true, forKeyedSubscript: "TRAIL" as NSString) }
        if args.contains("--bdj-profile-keys") { ctx.setObject("keys", forKeyedSubscript: "BDJ_PROFILE" as NSString) }
        if !at("--bdj-jit", 1).isEmpty { ctx.setObject(at("--bdj-jit", 1), forKeyedSubscript: "BDJ_JIT" as NSString) }
        if !at("--ui", 1).isEmpty { Front.shared.push(at("--ui", 1)) }
        for (i, a) in args.enumerated() where a == "--key-after" && i + 2 < args.count { if let secs = Double(args[i + 1]) { let k = args[i + 2]; DispatchQueue.main.asyncAfter(deadline: .now() + secs) { Keys.shared.push(k) } } }
        for (i, a) in args.enumerated() where a == "--ui-after" && i + 2 < args.count { if let secs = Double(args[i + 1]) { let c = args[i + 2]; DispatchQueue.main.asyncAfter(deadline: .now() + secs) { Front.shared.push(c) } } }
        ctx.setObject(jwkFn, forKeyedSubscript: "authJwk" as NSString)
        ctx.setObject(signFn, forKeyedSubscript: "authSign" as NSString)
        ctx.setObject(getFn, forKeyedSubscript: "storeGet" as NSString)
        ctx.setObject(setFn, forKeyedSubscript: "storeSet" as NSString)
        // --pair <NAS API base> <code> pairs this device; --nas-disc <id> (or --nas-first) opens a disc of the paired NAS
        let pairAt = args.firstIndex(of: "--pair")
        ctx.setObject(pairAt.flatMap { $0 + 2 < args.count ? args[$0 + 1] : nil } ?? "", forKeyedSubscript: "PAIR_BASE" as NSString)
        ctx.setObject(pairAt.flatMap { $0 + 2 < args.count ? args[$0 + 2] : nil } ?? "", forKeyedSubscript: "PAIR_CODE" as NSString)
        ctx.setObject(args.contains("--nas-first"), forKeyedSubscript: "NAS_FIRST" as NSString)
        ctx.setObject(args.contains("--renew-test"), forKeyedSubscript: "RENEW_TEST" as NSString)
        let netCancel: @convention(block) (Int) -> Void = { Net.shared.cancel($0) }
        let netTake: @convention(block) () -> [Any] = { Net.shared.take(JSContext.current()!) }
        ctx.setObject(netStart, forKeyedSubscript: "netStart" as NSString)
        ctx.setObject(netCancel, forKeyedSubscript: "netCancel" as NSString)
        ctx.setObject(netTake, forKeyedSubscript: "netTake" as NSString)
        // --nas-base <API base of one disc> --nas-token <session token>: the disc is read from a NAS
        let arg = { (k: String) -> String in args.firstIndex(of: k).flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } ?? "" }
        ctx.setObject(arg("--nas-base"), forKeyedSubscript: "NAS_BASE" as NSString)
        ctx.setObject(arg("--nas-token"), forKeyedSubscript: "NAS_TOKEN" as NSString)
        ctx.setObject(arg("--nas-disc"), forKeyedSubscript: "NAS_DISC" as NSString)
        ctx.setObject(arg("--playlist"), forKeyedSubscript: "PLAYLIST" as NSString)
        ctx.setObject(Int(arg("--held")) ?? 0, forKeyedSubscript: "HELD" as NSString)
        ctx.setObject(sayFn, forKeyedSubscript: "say" as NSString)
        ctx.setObject(nowFn, forKeyedSubscript: "now" as NSString)
        ctx.setObject(readFn, forKeyedSubscript: "readBin" as NSString)
        let decodeFn: @convention(block) (JSValue, Double, Bool, Bool) -> Void = { data, pts, key, hevc in
            let c = JSContext.current()!.jsGlobalContextRef
            guard let obj = data.jsValueRef, let base = JSObjectGetTypedArrayBytesPtr(c, obj, nil) else { return }
            let off = JSObjectGetTypedArrayByteOffset(c, obj, nil), len = JSObjectGetTypedArrayByteLength(c, obj, nil)
            VideoOut.shared.decode(base.assumingMemoryBound(to: UInt8.self) + off, len, ptsUs: pts, key: key, hevc: hevc)
        }
        let flushFn: @convention(block) () -> Void = { VideoOut.shared.flush() }
        let clockFn: @convention(block) (Double, Bool) -> Void = { us, playing in VideoOut.shared.clock(us: us, playing: playing) }
        let statusFn: @convention(block) () -> String = { VideoOut.shared.status() }
        let floats: (JSValue) -> (UnsafePointer<Float>, Int)? = { v in
            let c = JSContext.current()!.jsGlobalContextRef
            guard let obj = v.jsValueRef, let base = JSObjectGetTypedArrayBytesPtr(c, obj, nil) else { return nil }
            let at: UnsafeMutableRawPointer = base.advanced(by: JSObjectGetTypedArrayByteOffset(c, obj, nil))
            return (UnsafePointer(at.assumingMemoryBound(to: Float.self)), JSObjectGetTypedArrayByteLength(c, obj, nil) / 4)
        }
        let pushFn: @convention(block) (JSValue, JSValue) -> Void = { l, r in
            guard let (lp, n) = floats(l), let (rp, m) = floats(r) else { return }
            AudioOut.shared.push(lp, rp, min(n, m))
        }
        // the stereo ring's frames from `at` (wrapping at `capacity`), then silence up to `frames`, copied here and not by the script
        let pushRingFn: @convention(block) (JSValue, Int, Int, Int, Int) -> Double = { ring, at, available, capacity, frames in
            guard let (p, n) = floats(ring), capacity > 0, n >= capacity * 2, at >= 0, at < capacity, available >= 0, available <= frames, frames > 0, frames <= 96_000 else { return 0 }
            return Double(AudioOut.shared.pushRing(p, at: at, available: min(available, capacity), capacity: capacity, frames: frames))
        }
        ctx.setObject(pushRingFn, forKeyedSubscript: "audioPushRing" as NSString)
        let playedFn: @convention(block) () -> Double = { AudioOut.shared.played() }
        let latencyFn: @convention(block) () -> Double = { AudioOut.shared.latency() }
        let routeFn: @convention(block) () -> String = { AudioOut.shared.route() }
        ctx.setObject(routeFn, forKeyedSubscript: "audioRoute" as NSString)
        let idleWorstFn: @convention(block) () -> Double = { let w = Bench.idleWorst; Bench.idleWorst = 0; return w }
        ctx.setObject(idleWorstFn, forKeyedSubscript: "idleWorst" as NSString)
        let idleTotalFn: @convention(block) () -> Double = { Bench.idleTotal }
        ctx.setObject(idleTotalFn, forKeyedSubscript: "idleTotal" as NSString)
        let audioStateFn: @convention(block) () -> String = { AudioOut.shared.failure.isEmpty ? (AudioOut.shared.started ? "on" : "off") : "FAILED " + AudioOut.shared.failure }
        ctx.setObject(pushFn, forKeyedSubscript: "audioPush" as NSString)
        ctx.setObject(playedFn, forKeyedSubscript: "audioPlayed" as NSString)
        ctx.setObject(latencyFn, forKeyedSubscript: "audioLatency" as NSString)
        ctx.setObject(audioStateFn, forKeyedSubscript: "audioState" as NSString)
        let overlayFn: @convention(block) (Int, JSValue, Int, Int, Int, Int, Int, Int, Bool) -> Void = { which, rgba, x, y, w, h, pw, ph, bt601 in
            let c = JSContext.current()!.jsGlobalContextRef
            guard which >= 0, which < Overlay.planes.count, let obj = rgba.jsValueRef, let base = JSObjectGetTypedArrayBytesPtr(c, obj, nil), JSObjectGetTypedArrayByteLength(c, obj, nil) >= w * h * 4 else { return }
            let at: UnsafeMutableRawPointer = base.advanced(by: JSObjectGetTypedArrayByteOffset(c, obj, nil))
            Overlay.planes[which].update(UnsafePointer(at.assumingMemoryBound(to: UInt8.self)), x: x, y: y, w: w, h: h, planeW: pw, planeH: ph, bt601: bt601)
        }
        let keysFn: @convention(block) () -> String = { Keys.shared.take() }
        ctx.setObject(overlayFn, forKeyedSubscript: "overlayRect" as NSString)
        let rgbaFn: @convention(block) (Int, JSValue, Int, Int, Int, Int, Int, Int) -> Void = { which, rgba, x, y, w, h, pw, ph in
            let c = JSContext.current()!.jsGlobalContextRef
            guard which >= 0, which < Overlay.planes.count, let obj = rgba.jsValueRef, let base = JSObjectGetTypedArrayBytesPtr(c, obj, nil), JSObjectGetTypedArrayByteLength(c, obj, nil) >= w * h * 4 else { return }
            Overlay.planes[which].updateRgba(UnsafePointer(base.assumingMemoryBound(to: UInt8.self)), x: x, y: y, w: w, h: h, planeW: pw, planeH: ph)
        }
        let hideFn: @convention(block) (Int) -> Void = { which in if which >= 0, which < Overlay.planes.count { Overlay.planes[which].hide() } }
        ctx.setObject(rgbaFn, forKeyedSubscript: "overlayRgba" as NSString)
        let argbFn: @convention(block) (Int, JSValue, Int, Int, Int, Int, Int, Int) -> Void = { which, buf, x, y, w, h, pw, ph in
            let c = JSContext.current()!.jsGlobalContextRef
            guard which >= 0, which < Overlay.planes.count, let obj = buf.jsValueRef, let base = JSObjectGetArrayBufferBytesPtr(c, obj, nil), JSObjectGetArrayBufferByteLength(c, obj, nil) >= 64 + 1920 * 1080 * 4 else { return }
            Overlay.planes[which].updateArgb(UnsafeRawPointer(base), x: x, y: y, w: w, h: h, planeW: pw, planeH: ph)
        }
        ctx.setObject(argbFn, forKeyedSubscript: "overlayArgb" as NSString)
        // Java's Inflater over the system's zlib (Sources/Zlib.swift)
        let bytes = { (v: JSValue) -> UnsafeMutablePointer<UInt8>? in
            let c = JSContext.current()!.jsGlobalContextRef
            guard let o = v.jsValueRef, let p = JSObjectGetTypedArrayBytesPtr(c, o, nil) else { return nil }
            return p.advanced(by: JSObjectGetTypedArrayByteOffset(c, o, nil)).assumingMemoryBound(to: UInt8.self)
        }
        let zInitFn: @convention(block) (Bool) -> Int = { Inflaters.shared.create(nowrap: $0) }
        let zInflateFn: @convention(block) (Int, JSValue, Int, Int, JSValue, Int, Int) -> [Int] = { id, inp, inOff, inLen, out, outOff, outLen in
            guard let o = bytes(out) else { return [-1, 0, 0, 0] }
            return Inflaters.shared.inflate(id, inLen > 0 ? bytes(inp).map { $0 + inOff } : nil, inLen, o + outOff, outLen)
        }
        let zErrorFn: @convention(block) () -> String = { Inflaters.shared.lastError }
        let zAdlerFn: @convention(block) (Int) -> Int = { Inflaters.shared.adler($0) }
        let zResetFn: @convention(block) (Int) -> Void = { Inflaters.shared.reset($0) }
        let zEndFn: @convention(block) (Int) -> Void = { Inflaters.shared.end($0) }
        ctx.setObject(zInitFn, forKeyedSubscript: "zInit" as NSString)
        ctx.setObject(zInflateFn, forKeyedSubscript: "zInflate" as NSString)
        ctx.setObject(zErrorFn, forKeyedSubscript: "zError" as NSString)
        ctx.setObject(zAdlerFn, forKeyedSubscript: "zAdler" as NSString)
        ctx.setObject(zResetFn, forKeyedSubscript: "zReset" as NSString)
        ctx.setObject(zEndFn, forKeyedSubscript: "zEnd" as NSString)
        // BD-J's pixel loops (Sources/Pixels.swift)
        let words = { (v: JSValue) -> (UnsafeMutablePointer<UInt32>, Int)? in
            let c = JSContext.current()!.jsGlobalContextRef
            guard let o = v.jsValueRef, let p = JSObjectGetTypedArrayBytesPtr(c, o, nil) else { return nil }
            return (p.advanced(by: JSObjectGetTypedArrayByteOffset(c, o, nil)).assumingMemoryBound(to: UInt32.self), JSObjectGetTypedArrayByteLength(c, o, nil) / 4)
        }
        let spanColorFn: @convention(block) (JSValue, Int, Int, Double, Int) -> Void = { data, start, length, rgb, rule in
            guard let (d, count) = words(data), start >= 0, length > 0, start + length <= count else { return }
            Pixels.spanColor(d + start, length, UInt32(truncatingIfNeeded: Int64(rgb)), rule)
        }
        let spanPixelsFn: @convention(block) (JSValue, Int, JSValue, Int, Int, Int, Double, Bool, Double) -> Void = { data, dst, src, srcOff, length, rule, extra, flip, xor in
            guard let (d, dc) = words(data), let (s, sc) = words(src), dst >= 0, length > 0, dst + length <= dc else { return }
            if rule != Pixels.clear && (srcOff < 0 || srcOff + length > sc) { return }
            Pixels.spanPixels(d + dst, UnsafePointer(s + max(0, srcOff)), length, rule, Float(extra), flip, UInt32(truncatingIfNeeded: Int64(xor)))
        }
        let planeDrawFn: @convention(block) (JSValue, JSValue, Int, Int, Int, Int, Int) -> Int = { plane, argb, stride, x0, y0, x1, y1 in
            let c = JSContext.current()!.jsGlobalContextRef
            guard let po = plane.jsValueRef, let pb = JSObjectGetArrayBufferBytesPtr(c, po, nil), JSObjectGetArrayBufferByteLength(c, po, nil) >= 64 + 1920 * 1080 * 4,
                  let (a, count) = words(argb), x1 >= x0, y1 >= y0 else { return 0 }
            return Pixels.planeDraw(pb.advanced(by: 64).assumingMemoryBound(to: UInt32.self), UnsafePointer(a), count, stride, x0, y0, x1, y1)
        }
        ctx.setObject(spanColorFn, forKeyedSubscript: "pxSpanColor" as NSString)
        // a whole image's rows in one call: `rows` spans of `length`, `dstStep` apart in the plane and `srcStep` in the image
        let imageRowsFn: @convention(block) (JSValue, Int, Int, JSValue, Int, Int, Int, Int, Int, Double, Bool, Double) -> Bool = { data, dst, dstStep, src, srcOff, srcStep, length, rows, rule, extra, flip, xor in
            guard let (d, dc) = words(data), let (s, sc) = words(src), length > 0, rows > 0 else { return false }
            let lastDst = dst + (rows - 1) * dstStep, lastSrc = srcOff + (rows - 1) * srcStep
            guard min(dst, lastDst) >= 0, max(dst, lastDst) + length <= dc, min(srcOff, lastSrc) >= 0, max(srcOff, lastSrc) + length <= sc else { return false }
            let e = Float(extra), x = UInt32(truncatingIfNeeded: Int64(xor))
            for r in 0..<rows { Pixels.spanPixels(d + dst + r * dstStep, UnsafePointer(s + srcOff + r * srcStep), length, rule, e, flip, x) }
            return true
        }
        ctx.setObject(imageRowsFn, forKeyedSubscript: "pxImageRows" as NSString)
        ctx.setObject(spanPixelsFn, forKeyedSubscript: "pxSpanPixels" as NSString)
        ctx.setObject(planeDrawFn, forKeyedSubscript: "pxPlaneDraw" as NSString)
        let allZeroFn: @convention(block) (JSValue, Int) -> Bool = { data, n in
            guard let (d, count) = words(data), n <= count else { return false }
            for i in 0..<n where d[i] != 0 { return false }
            return true
        }
        let crcFn: @convention(block) (Double, JSValue, Int, Int) -> Double = { crc, buf, off, len in
            guard let p = bytes(buf) else { return crc }
            let c = UInt32(truncatingIfNeeded: Int64(crc))
            return Double(~UInt32(crc32(uLong(~c), p + off, uInt(len))))
        }
        ctx.setObject(allZeroFn, forKeyedSubscript: "pxAllZero" as NSString)
        ctx.setObject(crcFn, forKeyedSubscript: "pxCrc" as NSString)
        let unfilterFn: @convention(block) (JSValue, JSValue, Int, Int, Int) -> Bool = { row, prev, type, width, bpp in
            guard let r = bytes(row) else { return false }
            return Png.unfilter(r, prev.isNull ? nil : bytes(prev).map { UnsafePointer($0) }, type, width, bpp)
        }
        ctx.setObject(unfilterFn, forKeyedSubscript: "pxUnfilter" as NSString)
        ctx.setObject(hideFn, forKeyedSubscript: "overlayHide" as NSString)
        ctx.setObject(keysFn, forKeyedSubscript: "keysTake" as NSString)
        let menuFn: @convention(block) (Bool, Bool) -> Void = { up, popup in Keys.shared.menuUp = up; Keys.shared.popupUp = popup }
        let pausedFn: @convention(block) (Bool) -> Void = { [weak self] p in DispatchQueue.main.async { self?.paused = p } }
        ctx.setObject(menuFn, forKeyedSubscript: "menuShown" as NSString)
        ctx.setObject(pausedFn, forKeyedSubscript: "showPaused" as NSString)
        ctx.setObject(decodeFn, forKeyedSubscript: "vtDecode" as NSString)
        ctx.setObject(flushFn, forKeyedSubscript: "vtFlush" as NSString)
        let resumeFn: @convention(block) () -> Void = { VideoOut.shared.resume() }
        let drainFn: @convention(block) () -> Void = { VideoOut.shared.drain() }
        let clearFn: @convention(block) () -> Void = { VideoOut.shared.clear() }
        ctx.setObject(clearFn, forKeyedSubscript: "vtClear" as NSString)
        ctx.setObject(drainFn, forKeyedSubscript: "vtDrain" as NSString)
        ctx.setObject(resumeFn, forKeyedSubscript: "vtResume" as NSString)
        ctx.setObject(clockFn, forKeyedSubscript: "vtClock" as NSString)
        ctx.setObject(statusFn, forKeyedSubscript: "vtStatus" as NSString)
        // --bdj-verify-off: every JVM made without verify mode off, as BDJ_VERIFY=off in the tools (the package reads
        // only process.env.BDJ_VERIFY here; nothing else in the bundles keys on process but BDJ_NATIVE and the stress modes)
        if args.contains("--bdj-verify-off") { ctx.evaluateScript("globalThis.process = { env: { BDJ_VERIFY: 'off' } };") }
        ctx.evaluateScript("globalThis.ROUNDS = 40; globalThis.REPS = 3; globalThis.DISCS = 'real'; globalThis.DISC = '\(args.firstIndex(of: "--disc").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } ?? "")'; globalThis.AUDIO = \(args.firstIndex(of: "--audio").flatMap { $0 + 1 < args.count ? Int(args[$0 + 1]) : nil } ?? -1); globalThis.DEMO = \(ProcessInfo.processInfo.arguments.contains("--demo"));")
        guard let url = Bundle.main.url(forResource: script, withExtension: "js"), let src = try? String(contentsOf: url, encoding: .utf8) else { return say("no \(script).js") }
        var info = utsname(); uname(&info)
        let model = withUnsafeBytes(of: &info.machine) { String(decoding: $0.prefix(while: { $0 != 0 }), as: UTF8.self) }
        say("device \(model), \(ProcessInfo.processInfo.operatingSystemVersionString)")
        ctx.evaluateScript(src, withSourceURL: url)
        // the player's frame loop: sixty times a second on this thread (promises settle as each call returns)
        guard let frame = ctx.objectForKeyedSubscript("frame"), !frame.isUndefined else {
            // a measurement: its promises (a WebAssembly module compiling, say) settle on this thread's run loop; a
            // script with the Mac host's timers (js/interp-host.js) has them run as that host runs them: each call runs
            // the timers due and answers the milliseconds to the next (-1: none)
            let runTimers = ctx.objectForKeyedSubscript("__runTimers").flatMap { $0.isUndefined ? nil : $0 }
            while true {
                let next = runTimers?.call(withArguments: [])?.toDouble() ?? -1
                if next == 0 { continue }
                RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: next > 0 ? min(next, 50) / 1000 : 0.05))
                ctx.evaluateScript("0")
            }
        }
        var next = CACurrentMediaTime()
        var wasActive = true
        while true {
            let active = Bench.active
            if active != wasActive {
                wasActive = active
                if active { AudioOut.shared.resume() }
                ctx.objectForKeyedSubscript("setActive")?.call(withArguments: [active])
            }
            frame.call(withArguments: [])
            next += 1.0 / 60
            // the rest of the frame goes to queued work (BD-J's Java), a turn at a time, so its promises settle between
            if let idle = ctx.objectForKeyedSubscript("idle"), !idle.isUndefined {
                let hasWork = ctx.objectForKeyedSubscript("hasWork").flatMap { $0.isUndefined ? nil : $0 }
                // (the promises a turn settles run before call returns, so a turn's whole cost is timed here)
                while CACurrentMediaTime() < next - 0.003 {
                    let t0 = CACurrentMediaTime()
                    // idle() answers before the promise jobs its call settled have run, and those jobs are what queue Java's
                    // next turn (the scheduler's yield): asked again once they have, so Java is not left waiting a frame
                    var more = idle.call(withArguments: []).toBool()
                    if !more, let pending = hasWork { more = pending.call(withArguments: []).toBool() }
                    Bench.idleWorst = max(Bench.idleWorst, (CACurrentMediaTime() - t0) * 1000); Bench.idleTotal += (CACurrentMediaTime() - t0) * 1000
                    if !more {
                        // nothing queued: a timer due before the frame's end (a Java sleep ending) is waited for and run
                        // then, so a sleep is not rounded up to the next frame
                        let ms = ctx.objectForKeyedSubscript("nextTimerMs")?.call(withArguments: [])?.toDouble() ?? -1
                        let at = CACurrentMediaTime() + ms / 1000
                        if ms < 0 || at >= next - 0.003 { break }
                        if ms > 0 { Thread.sleep(forTimeInterval: ms / 1000) }
                    }
                }
            }
            let wait = next - CACurrentMediaTime()
            // the wait runs this thread's run loop: a WebAssembly module's compilation settles its promise there
            if wait > 0 { if !RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: wait)) { Thread.sleep(forTimeInterval: max(0, next - CACurrentMediaTime())) } } else { next = CACurrentMediaTime() }
        }
    }
}

struct ContentView: View {
    @StateObject private var bench = Bench()
    var body: some View {
        ZStack(alignment: .topLeading) {
            switch bench.front.screen {
            case "pair": PairView(state: bench.front)
            case "library": LibraryView(state: bench.front)
            case "playing":
                // the remote's back button closes a disc menu (the video view takes it); with none up it ends the disc
                VideoView().ignoresSafeArea()
                if bench.paused {
                    Image(systemName: "pause.fill").font(.system(size: 90)).foregroundColor(.white).padding(44).background(Color.black.opacity(0.45)).clipShape(Circle()).frame(maxWidth: .infinity, maxHeight: .infinity)
                }
                SyncBar()
                if ProcessInfo.processInfo.arguments.contains("--status") {
                    Text(bench.lines.last ?? "").font(.system(size: 16, design: .monospaced)).foregroundColor(.white).padding(8).background(Color.black.opacity(0.5)).padding(40)
                }
            default: Color.black.ignoresSafeArea()
            }
        }
        .onAppear { bench.start() }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.willResignActiveNotification)) { _ in Bench.active = false }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in Bench.active = true }
    }
}

@main
struct SeikouSpikeApp: App {
    // the BD-J C module's block is reserved before anything else, and before any JavaScript context exists
    // --jit-off: JavaScriptCore without its JIT, as on the Apple TV, where there is none (the simulator has one): it
    // reads the option when its first virtual machine is made, so it is set before any context exists
    init() {
        if ProcessInfo.processInfo.arguments.contains("--jit-off") { setenv("JSC_useJIT", "0", 1) }
        NativeLoop.reserve()
    }
    var body: some Scene { WindowGroup { ContentView() } }
}

/** The audio sync bar over the picture: held play/pause opens it, left and right move the sound. */
struct SyncBar: View {
    @ObservedObject private var panel = SyncPanel.shared
    var body: some View {
        if panel.open {
            VStack(spacing: 10) {
                Text("Audio sync  \(panel.ms > 0 ? "+" : "")\(panel.ms) ms").font(.title3.monospacedDigit())
                Text("Sound late? Press right. Sound early? Press left.").font(.callout).foregroundColor(.white.opacity(0.7))
            }
            .padding(.horizontal, 40).padding(.vertical, 24)
            .background(Color.black.opacity(0.7)).clipShape(RoundedRectangle(cornerRadius: 18))
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom).padding(.bottom, 80)
        }
    }
}
