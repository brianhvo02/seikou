// SPDX-License-Identifier: LGPL-3.0-or-later
// A throwaway measurement: Seikou's demuxer and BD-J JVM in JavaScriptCore on an Apple TV, where it runs without a JIT.
import JavaScriptCore
import SwiftUI

final class Bench: ObservableObject {
    /** Whether the app is on screen (set on the main thread, read by the script's thread). */
    static var active = true
    /** The longest turn of queued work since the script last asked (milliseconds). */
    static var idleWorst = 0.0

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
        let script = args.firstIndex(of: "--script").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } ?? "play"
        guard let ctx = JSContext() else { return say("no JSContext") }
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
        let playedFn: @convention(block) () -> Double = { AudioOut.shared.played() }
        let latencyFn: @convention(block) () -> Double = { AudioOut.shared.latency() }
        let routeFn: @convention(block) () -> String = { AudioOut.shared.route() }
        ctx.setObject(routeFn, forKeyedSubscript: "audioRoute" as NSString)
        let idleWorstFn: @convention(block) () -> Double = { let w = Bench.idleWorst; Bench.idleWorst = 0; return w }
        ctx.setObject(idleWorstFn, forKeyedSubscript: "idleWorst" as NSString)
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
        ctx.evaluateScript("globalThis.ROUNDS = 40; globalThis.REPS = 3; globalThis.DISCS = 'real'; globalThis.DISC = '\(args.firstIndex(of: "--disc").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } ?? "")'; globalThis.AUDIO = \(args.firstIndex(of: "--audio").flatMap { $0 + 1 < args.count ? Int(args[$0 + 1]) : nil } ?? -1); globalThis.DEMO = \(ProcessInfo.processInfo.arguments.contains("--demo"));")
        guard let url = Bundle.main.url(forResource: script, withExtension: "js"), let src = try? String(contentsOf: url, encoding: .utf8) else { return say("no \(script).js") }
        var info = utsname(); uname(&info)
        let model = withUnsafeBytes(of: &info.machine) { String(decoding: $0.prefix(while: { $0 != 0 }), as: UTF8.self) }
        say("device \(model), \(ProcessInfo.processInfo.operatingSystemVersionString)")
        ctx.evaluateScript(src, withSourceURL: url)
        // the player's frame loop: sixty times a second on this thread (promises settle as each call returns)
        guard let frame = ctx.objectForKeyedSubscript("frame"), !frame.isUndefined else {
            // a measurement: its promises (a WebAssembly module compiling, say) settle on this thread's run loop
            while true { RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.05)); ctx.evaluateScript("0") }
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
                // (the promises a turn settles run before call returns, so a turn's whole cost is timed here)
                while CACurrentMediaTime() < next - 0.003 {
                    let t0 = CACurrentMediaTime()
                    let more = idle.call(withArguments: []).toBool()
                    Bench.idleWorst = max(Bench.idleWorst, (CACurrentMediaTime() - t0) * 1000)
                    if !more { break }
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
