// SPDX-License-Identifier: LGPL-3.0-or-later
// A throwaway measurement: Seikou's demuxer and BD-J JVM in JavaScriptCore on an Apple TV, where it runs without a JIT.
import JavaScriptCore
import SwiftUI

final class Bench: ObservableObject {
    @Published var lines: [String] = ["starting…"]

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
        ctx.setObject(sayFn, forKeyedSubscript: "say" as NSString)
        ctx.setObject(nowFn, forKeyedSubscript: "now" as NSString)
        ctx.setObject(readFn, forKeyedSubscript: "readBin" as NSString)
        ctx.evaluateScript("globalThis.ROUNDS = 40; globalThis.REPS = 3; globalThis.DISCS = 'real';")
        guard let url = Bundle.main.url(forResource: "engine", withExtension: "js"), let src = try? String(contentsOf: url, encoding: .utf8) else { return say("no engine.js") }
        var info = utsname(); uname(&info)
        let model = withUnsafeBytes(of: &info.machine) { String(decoding: $0.prefix(while: { $0 != 0 }), as: UTF8.self) }
        say("device \(model), \(ProcessInfo.processInfo.operatingSystemVersionString)")
        ctx.evaluateScript(src, withSourceURL: url)
    }
}

struct ContentView: View {
    @StateObject private var bench = Bench()
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(Array(bench.lines.enumerated()), id: \.offset) { _, line in
                    Text(line).font(.system(size: 28, design: .monospaced)).frame(maxWidth: .infinity, alignment: .leading)
                }
            }.padding(60)
        }
        .onAppear { bench.start() }
    }
}

@main
struct SeikouSpikeApp: App {
    var body: some Scene { WindowGroup { ContentView() } }
}
