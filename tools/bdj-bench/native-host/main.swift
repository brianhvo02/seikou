// SPDX-License-Identifier: LGPL-3.0-or-later
// The benchmark's native host: tools/bdj-bench/interp-bench.ts, bundled as one module, run in a JSContext with
// JavaScriptCore's JIT off (JSC_useJIT=0), with the BD-J C module (packages/bdj/native, compiled for this machine)
// running its loop over a block of memory this program reserves, as the Apple TV app hosts it.
//
// The reservation. The C reaches the block only at its base plus a 32-bit offset, an access at most 8 bytes, so it can
// touch at most base + 4 GiB + 16 whatever the block holds (packages/bdj/native/bdj.h). The program reserves 4 GiB +
// 64 KiB of address space that faults on access (PROT_NONE) before any JavaScript runs, attaches the C module to its
// start, and opens read-write only the block's bytes when JavaScript asks for them (`__bdjNative.open`), handing them
// to JavaScript as one ArrayBuffer without a copy. A refused reservation ends the program.
//
// The graphics plane. As the Apple TV app will, the program maps the BD-J graphics plane's memory itself, apart from
// the block (`__bdjNative.plane_open`, once), hands it to JavaScript as one ArrayBuffer without a copy, and copies Java's
// back buffer into it in C (`plane_copy`, the module's bdj_plane_copy). The pointer and the plane's size C is given are
// the ones this program mapped and recorded (Plane, below): JavaScript passes only the Java array and the rectangle, never
// an address or a size, so it cannot make C write anywhere else.
//
// Usage: native-host <bundle.js> <prelude.js> [arguments for the bundle]   (run.sh builds both and runs it)
import Darwin
import Foundation
import JavaScriptCore

setvbuf(stdout, nil, _IOLBF, 0)

/// Fails the program with a message.
func fatal(_ s: String) -> Never {
    FileHandle.standardError.write((s + "\n").data(using: .utf8)!)
    exit(2)
}

// JavaScriptCore reads its options from the environment when its first virtual machine is made: setting the variable
// here, before any context exists, is as good as the environment's own (run.sh sets it too)
let jitSetting = getenv("JSC_useJIT").map { String(cString: $0) }
if jitSetting == nil { setenv("JSC_useJIT", "0", 1) }

let args = CommandLine.arguments
guard args.count >= 3 else { fatal("usage: native-host <bundle.js> <prelude.js> [arguments]") }

// MARK: the reservation

enum Block {
    /// What is reserved from the block's start: more than the C can reach from it (4 GiB + 16 bytes).
    static let reserved = (4 << 30) + 65536
    static var base: UnsafeMutableRawPointer!
    /// The bytes opened read-write and handed to JavaScript, once.
    static var opened = 0
    static var buffer: JSObjectRef?
}

enum Plane {
    /// The mapping's layout: a header of `headerBytes`, then `width` × `height` 32-bit pixels (0 until plane_open).
    static var headerBytes = 0
    static var width: Int32 = 0
    static var height: Int32 = 0
    static var buffer: JSObjectRef?
    /// The first pixel, nil until plane_open: the mapping's start plus its header, 4-aligned (the mapping is page-aligned, the header a whole number of words).
    static var pixels: UnsafeMutablePointer<UInt32>?
}

guard let p = mmap(nil, Block.reserved, PROT_NONE, MAP_PRIVATE | MAP_ANON, -1, 0), p != MAP_FAILED else {
    fatal("reserving \(Block.reserved >> 20) MB of address space was refused (errno \(errno)): the C loop cannot run without it")
}
if bdj_attach(p.assumingMemoryBound(to: UInt8.self)) != 0 { fatal("the reservation's start is not 8-aligned") }
Block.base = p
// the inflate streams' state: the C library's heap, outside the reservation, so that no offset in the block reaches it
bdj_stream_memory({ bytes in malloc(Int(bytes)) }, { at in free(at) })

// MARK: helpers over the C API

func jsString(_ s: String) -> JSStringRef { JSStringCreateWithUTF8CString(s) }

func setProperty(_ c: JSContextRef, _ o: JSObjectRef?, _ name: String, _ v: JSValueRef?) {
    let s = jsString(name)
    JSObjectSetProperty(c, o, s, v, JSPropertyAttributes(kJSPropertyAttributeNone), nil)
    JSStringRelease(s)
}

/// Argument `i` of a call as a number (NaN when absent), as WebAssembly's ToNumber would take it.
func arg(_ c: JSContextRef?, _ count: Int, _ args: UnsafePointer<JSValueRef?>?, _ i: Int) -> Double {
    guard i < count, let args, let v = args[i] else { return .nan }
    return JSValueToNumber(c, v, nil)
}

/// A number as WebAssembly passes it to an i32 parameter (ToInt32's bits): truncated, modulo 2^32; 0 for NaN and the infinities.
func u32(_ d: Double) -> UInt32 {
    guard d.isFinite else { return 0 }
    return UInt32(truncatingIfNeeded: Int64(d.truncatingRemainder(dividingBy: 4294967296)))
}

func throwError(_ c: JSContextRef?, _ exception: UnsafeMutablePointer<JSValueRef?>?, _ message: String) -> JSValueRef? {
    let s = jsString(message)
    var m: [JSValueRef?] = [JSValueMakeString(c, s)]
    JSStringRelease(s)
    exception?.pointee = JSObjectMakeError(c, 1, &m, nil)
    return JSValueMakeUndefined(c)
}

/// The text of a file, or nil.
func readText(_ path: String) -> String? { try? String(contentsOfFile: path, encoding: .utf8) }

// MARK: the context

let vm = JSVirtualMachine()!
let context = JSContext(virtualMachine: vm)!
let ctx = context.jsGlobalContextRef!
let global = JSContextGetGlobalObject(ctx)
var exitCode: Int32 = 0

context.exceptionHandler = { _, e in
    print("JavaScript exception: \(e?.toString() ?? "?")\n\(e?.objectForKeyedSubscript("stack")?.toString() ?? "")")
    exitCode = 1
}

let printFn: @convention(block) (JSValue) -> Void = { v in print(v.toString() ?? "") }
context.setObject(printFn, forKeyedSubscript: "print" as NSString)
let nowFn: @convention(block) () -> Double = { host_now_ms() }
context.setObject(nowFn, forKeyedSubscript: "now" as NSString)
let hostExitFn: @convention(block) (Int32) -> Void = { c in if c > exitCode { exitCode = c } }
context.setObject(hostExitFn, forKeyedSubscript: "hostExit" as NSString)
context.setObject(Array(args.dropFirst(3)), forKeyedSubscript: "scriptArgs" as NSString)

// readFile(path, 'binary'): the file's bytes in a new ArrayBuffer, as the jsc shell's
setProperty(ctx, global, "readFile", JSObjectMakeFunctionWithCallback(ctx, nil) { c, _, _, n, a, exception in
    guard n >= 1, let a, let s = JSValueToStringCopy(c, a[0], nil) else { return throwError(c, exception, "readFile: no path") }
    let path = JSStringCopyCFString(nil, s) as String
    JSStringRelease(s)
    guard let data = FileManager.default.contents(atPath: path) else { return throwError(c, exception, "readFile: cannot read \(path)") }
    let bytes = malloc(max(data.count, 1))!
    data.copyBytes(to: bytes.assumingMemoryBound(to: UInt8.self), count: data.count)
    return JSObjectMakeArrayBufferWithBytesNoCopy(c, bytes, data.count, { b, _ in free(b) }, nil, exception)
})

// listFiles(dir): every file under `dir` as JSON, [[path relative to dir with "/" separators, size], ...] (hidden
// files left out), or null when `dir` is not a directory; readRange(path, offset, length): those bytes of the file in a
// new ArrayBuffer (shorter at its end). A disc reaches JavaScript through these, read where it lies.
setProperty(ctx, global, "listFiles", JSObjectMakeFunctionWithCallback(ctx, nil) { c, _, _, n, a, exception in
    guard n >= 1, let a, let s = JSValueToStringCopy(c, a[0], nil) else { return throwError(c, exception, "listFiles: no path") }
    let dir = JSStringCopyCFString(nil, s) as String
    JSStringRelease(s)
    var isDir: ObjCBool = false
    guard FileManager.default.fileExists(atPath: dir, isDirectory: &isDir), isDir.boolValue,
          let walk = FileManager.default.enumerator(at: URL(fileURLWithPath: dir), includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey], options: [.skipsHiddenFiles])
    else { return JSValueMakeNull(c) }
    let base = URL(fileURLWithPath: dir).standardizedFileURL.resolvingSymlinksInPath().path
    var files: [[Any]] = []
    for case let url as URL in walk {
        guard let v = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]), v.isRegularFile == true else { continue }
        let full = url.standardizedFileURL.resolvingSymlinksInPath().path
        guard full.hasPrefix(base + "/") else { continue }
        files.append([String(full.dropFirst(base.count + 1)), v.fileSize ?? 0])
    }
    let json = String(data: try! JSONSerialization.data(withJSONObject: files), encoding: .utf8)!
    let js = jsString(json)
    defer { JSStringRelease(js) }
    return JSValueMakeString(c, js)
})
setProperty(ctx, global, "readRange", JSObjectMakeFunctionWithCallback(ctx, nil) { c, _, _, n, a, exception in
    guard n >= 3, let a, let s = JSValueToStringCopy(c, a[0], nil) else { return throwError(c, exception, "readRange: path, offset, length") }
    let path = JSStringCopyCFString(nil, s) as String
    JSStringRelease(s)
    let offset = arg(c, n, a, 1), length = arg(c, n, a, 2)
    guard offset >= 0, length >= 0, length < Double(1 << 31) else { return throwError(c, exception, "readRange: bad range") }
    let fd = open(path, O_RDONLY)
    if fd < 0 { return throwError(c, exception, "readRange: cannot open a file (errno \(errno))") }
    defer { close(fd) }
    let bytes = malloc(max(Int(length), 1))!
    var got = 0
    while got < Int(length) {
        let r = pread(fd, bytes + got, Int(length) - got, off_t(offset) + off_t(got))
        if r <= 0 { break }
        got += r
    }
    return JSObjectMakeArrayBufferWithBytesNoCopy(c, bytes, got, { b, _ in free(b) }, nil, exception)
})

// MARK: __bdjNative

let native = JSObjectMake(ctx, nil, nil)
setProperty(ctx, native, "reserved", JSValueMakeNumber(ctx, Double(Block.reserved)))
let functions: [(String, JSObjectCallAsFunctionCallback)] = [
    ("open", { c, _, _, n, a, exception in
        let want = arg(c, n, a, 0)
        // at least the heap's header (BDJ_HEAP_HEADER_BYTES), and under 2^31 so that a typed array may span it all
        guard want.isFinite, want >= Double(BDJ_HEAP_HEADER_BYTES), want < Double(1 << 31) else { return throwError(c, exception, "open: \(want) bytes is not a block's size") }
        let page = Int(getpagesize())
        let bytes = (Int(want) + page - 1) / page * page
        if let buffer = Block.buffer {
            if bytes == Block.opened { return buffer }
            return throwError(c, exception, "open: the block is open already, at \(Block.opened) bytes")
        }
        if mprotect(Block.base, bytes, PROT_READ | PROT_WRITE) != 0 { return throwError(c, exception, "open: opening \(bytes) bytes was refused (errno \(errno))") }
        guard let buffer = JSObjectMakeArrayBufferWithBytesNoCopy(c, Block.base, bytes, nil, nil, exception) else { return JSValueMakeUndefined(c) }
        JSValueProtect(c, buffer)
        Block.buffer = buffer
        Block.opened = bytes
        return buffer
    }),
    // plane_open(headerBytes, width, height): maps the graphics plane (fresh, so zero) once and answers it as an
    // ArrayBuffer over that memory; the same three numbers again answer the same buffer, any others throw
    ("plane_open", { c, _, _, n, a, exception in
        let header = arg(c, n, a, 0), w = arg(c, n, a, 1), h = arg(c, n, a, 2)
        guard header.isFinite, w.isFinite, h.isFinite, header >= 0, header <= 4096, header.truncatingRemainder(dividingBy: 4) == 0,
              w >= 1, w <= 8192, h >= 1, h <= 8192, w == w.rounded(), h == h.rounded()
        else { return throwError(c, exception, "plane_open: \(header), \(w) x \(h) is not a plane's layout") }
        if let buffer = Plane.buffer {
            if Int(header) == Plane.headerBytes && Int32(w) == Plane.width && Int32(h) == Plane.height { return buffer }
            return throwError(c, exception, "plane_open: the plane is open already, at another size")
        }
        let bytes = Int(header) + Int(w) * Int(h) * 4
        guard let m = mmap(nil, bytes, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON, -1, 0), m != MAP_FAILED else {
            return throwError(c, exception, "plane_open: mapping \(bytes) bytes was refused (errno \(errno))")
        }
        guard let buffer = JSObjectMakeArrayBufferWithBytesNoCopy(c, m, bytes, nil, nil, exception) else { munmap(m, bytes); return JSValueMakeUndefined(c) }
        JSValueProtect(c, buffer)
        Plane.headerBytes = Int(header)
        Plane.width = Int32(w)
        Plane.height = Int32(h)
        Plane.pixels = (m + Int(header)).bindMemory(to: UInt32.self, capacity: Int(w) * Int(h))
        Plane.buffer = buffer
        return buffer
    }),
    // plane_copy(src, stride, x0, y0, x1, y1): bdj_plane_copy on the plane plane_open mapped, at the size it recorded
    ("plane_copy", { c, _, _, n, a, exception in
        guard let pixels = Plane.pixels else { return throwError(c, exception, "plane_copy: no plane is open") }
        let i = { (k: Int) in Int32(bitPattern: u32(arg(c, n, a, k))) }
        return JSValueMakeNumber(c, Double(bdj_plane_copy(pixels, Plane.width, Plane.height, u32(arg(c, n, a, 0)), i(1), i(2), i(3), i(4), i(5))))
    }),
    ("alloc", { c, _, _, n, a, _ in JSValueMakeNumber(c, Double(bdj_alloc(u32(arg(c, n, a, 0))))) }),
    ("layout_version", { c, _, _, _, _, _ in JSValueMakeNumber(c, Double(bdj_layout_version())) }),
    ("selftest", { c, _, _, n, a, _ in JSValueMakeNumber(c, Double(bdj_selftest(u32(arg(c, n, a, 0))))) }),
    ("class_record", { c, _, _, n, a, _ in JSValueMakeNumber(c, Double(bdj_class_record(u32(arg(c, n, a, 0))))) }),
    ("method_record", { c, _, _, n, a, _ in JSValueMakeNumber(c, Double(bdj_method_record(u32(arg(c, n, a, 0))))) }),
    ("assignable", { c, _, _, n, a, _ in JSValueMakeNumber(c, Double(bdj_assignable(u32(arg(c, n, a, 0)), u32(arg(c, n, a, 1))))) }),
    ("select", { c, _, _, n, a, _ in JSValueMakeNumber(c, Double(bdj_select(u32(arg(c, n, a, 0)), u32(arg(c, n, a, 1)), u32(arg(c, n, a, 2))))) }),
    ("slot_check", { c, _, _, n, a, _ in
        JSValueMakeNumber(c, Double(bdj_slot_check(u32(arg(c, n, a, 0)), u32(arg(c, n, a, 1)), u32(arg(c, n, a, 2)), u32(arg(c, n, a, 3)), u32(arg(c, n, a, 4)))))
    }),
    ("run", { c, _, _, n, a, _ in JSValueMakeNumber(c, Double(host_run(u32(arg(c, n, a, 0)), Int32(bitPattern: u32(arg(c, n, a, 1)))))) }),
    ("native_done", { c, _, _, n, a, _ in
        JSValueMakeNumber(c, Double(bdj_native_done(u32(arg(c, n, a, 0)), u32(arg(c, n, a, 1)), u32(arg(c, n, a, 2)), u32(arg(c, n, a, 3)))))
    }),
    ("c_call_count", { c, _, _, n, a, _ in JSValueMakeNumber(c, Double(bdj_c_call_count(u32(arg(c, n, a, 0)), u32(arg(c, n, a, 1))))) }),
    ("fmod", { c, _, _, n, a, _ in JSValueMakeNumber(c, bdj_fmod(arg(c, n, a, 0), arg(c, n, a, 1))) }),
    ("fmodf", { c, _, _, n, a, _ in JSValueMakeNumber(c, Double(bdj_fmodf(Float(arg(c, n, a, 0)), Float(arg(c, n, a, 1))))) }),
    // the C collector over the block (collect.c), which collector.ts calls with the record and roots past the top
    ("collect", { c, _, _, n, a, _ in JSValueMakeNumber(c, Double(bdj_collect(u32(arg(c, n, a, 0)), u32(arg(c, n, a, 1)), u32(arg(c, n, a, 2))))) }),
    // the kernels: CRC-32 and Adler-32 over a byte[]'s range, the sum in the result area (packages/bdj/native/streams.c)
    ("crc32", { c, _, _, n, a, _ in
        JSValueMakeNumber(c, Double(bdj_crc32(u32(arg(c, n, a, 0)), u32(arg(c, n, a, 1)), Int32(bitPattern: u32(arg(c, n, a, 2))), Int32(bitPattern: u32(arg(c, n, a, 3))))))
    }),
    ("adler32", { c, _, _, n, a, _ in
        JSValueMakeNumber(c, Double(bdj_adler32(u32(arg(c, n, a, 0)), u32(arg(c, n, a, 1)), Int32(bitPattern: u32(arg(c, n, a, 2))), Int32(bitPattern: u32(arg(c, n, a, 3))))))
    }),
    // FNV-1a 64 over a byte[]'s range (streams.c), a class file's hash where the loader takes it at definition
    ("fnv64", { c, _, _, n, a, _ in
        JSValueMakeNumber(c, Double(bdj_fnv64(u32(arg(c, n, a, 0)), Int32(bitPattern: u32(arg(c, n, a, 1))), Int32(bitPattern: u32(arg(c, n, a, 2))))))
    }),
    // inflate streams (streams.c), their state in memory the host gives (bdj_stream_memory, below)
    ("inflate_open", { c, _, _, n, a, _ in
        JSValueMakeNumber(c, Double(bdj_inflate_open(u32(arg(c, n, a, 0)), u32(arg(c, n, a, 1)), u32(arg(c, n, a, 2)))))
    }),
    ("inflate", { c, _, _, n, a, _ in
        JSValueMakeNumber(c, Double(bdj_inflate(u32(arg(c, n, a, 0)), u32(arg(c, n, a, 1)), Int32(bitPattern: u32(arg(c, n, a, 2))), Int32(bitPattern: u32(arg(c, n, a, 3))),
                                                u32(arg(c, n, a, 4)), Int32(bitPattern: u32(arg(c, n, a, 5))), Int32(bitPattern: u32(arg(c, n, a, 6))))))
    }),
    ("inflate_reset", { c, _, _, n, a, _ in JSValueMakeNumber(c, Double(bdj_inflate_reset(u32(arg(c, n, a, 0))))) }),
    ("inflate_adler", { c, _, _, n, a, _ in JSValueMakeNumber(c, Double(bdj_inflate_adler(u32(arg(c, n, a, 0))))) }),
    ("inflate_close", { c, _, _, n, a, _ in JSValueMakeNumber(c, Double(bdj_inflate_close(u32(arg(c, n, a, 0))))) }),
    // the drawing kernels (draw.c)
    ("blend", { c, _, _, n, a, _ in
        let i = { (k: Int) in Int32(bitPattern: u32(arg(c, n, a, k))) }
        return JSValueMakeNumber(c, Double(bdj_blend(u32(arg(c, n, a, 0)), i(1), i(2), u32(arg(c, n, a, 3)), i(4), i(5), i(6), i(7), u32(arg(c, n, a, 8)), u32(arg(c, n, a, 9)), i(10))))
    }),
    ("fill", { c, _, _, n, a, _ in
        JSValueMakeNumber(c, Double(bdj_fill(u32(arg(c, n, a, 0)), Int32(bitPattern: u32(arg(c, n, a, 1))), Int32(bitPattern: u32(arg(c, n, a, 2))), u32(arg(c, n, a, 3)), Int32(bitPattern: u32(arg(c, n, a, 4))))))
    }),
    // the pixel kernels (pixels.c)
    ("pixels_direct", { c, _, _, n, a, _ in
        let i = { (k: Int) in Int32(bitPattern: u32(arg(c, n, a, k))) }
        return JSValueMakeNumber(c, Double(bdj_pixels_direct(u32(arg(c, n, a, 0)), i(1), u32(arg(c, n, a, 2)), i(3), i(4), u32(arg(c, n, a, 5)), u32(arg(c, n, a, 6)))))
    }),
    ("pixels_indexed", { c, _, _, n, a, _ in
        let i = { (k: Int) in Int32(bitPattern: u32(arg(c, n, a, k))) }
        return JSValueMakeNumber(c, Double(bdj_pixels_indexed(u32(arg(c, n, a, 0)), i(1), u32(arg(c, n, a, 2)), i(3), i(4), u32(arg(c, n, a, 5)), i(6), u32(arg(c, n, a, 7)))))
    }),
    ("png_row", { c, _, _, n, a, _ in
        let i = { (k: Int) in Int32(bitPattern: u32(arg(c, n, a, k))) }
        return JSValueMakeNumber(c, Double(bdj_png_row(u32(arg(c, n, a, 0)), u32(arg(c, n, a, 1)), i(2), u32(arg(c, n, a, 3)), i(4), i(5), i(6), i(7))))
    }),
    ("stats_start", { c, _, _, _, _, _ in host_stats_start(); return JSValueMakeUndefined(c) }),
    ("stats_read", { c, _, _, _, _, _ in
        var out = [Double](repeating: 0, count: Int(HOST_STATS_COUNT))
        host_stats_read(&out)
        var values: [JSValueRef?] = out.map { JSValueMakeNumber(c, $0) }
        return JSObjectMakeArray(c, values.count, &values, nil)
    }),
    ("stats_peek", { c, _, _, _, _, _ in
        var out = [Double](repeating: 0, count: Int(HOST_STATS_COUNT))
        host_stats_peek(&out)
        var values: [JSValueRef?] = out.map { JSValueMakeNumber(c, $0) }
        return JSObjectMakeArray(c, values.count, &values, nil)
    }),
    ("mark", { c, _, _, n, a, _ in JSValueMakeNumber(c, Double(host_mark(Int32(bitPattern: u32(arg(c, n, a, 0)))))) }),
    ("keys_read", { c, _, _, _, _, _ in
        var count = host_keys_read(nil, 0)
        var out = [Double](repeating: 0, count: Int(count) * 4)
        count = min(count, host_keys_read(&out, count))
        var values: [JSValueRef?] = out.prefix(Int(count) * 4).map { JSValueMakeNumber(c, $0) }
        return JSObjectMakeArray(c, values.count, &values, nil)
    }),
    ("timer_cost_ns", { c, _, _, _, _, _ in JSValueMakeNumber(c, host_timer_cost_ns()) }),
]
for (name, f) in functions {
    let s = jsString(name)
    setProperty(ctx, native, name, JSObjectMakeFunctionWithCallback(ctx, s, f))
    JSStringRelease(s)
}
setProperty(ctx, global, "__bdjNative", native)

// MARK: the prelude, and a check that the JIT is off

guard let prelude = readText(args[2]) else { fatal("cannot read \(args[2])") }
context.evaluateScript(prelude, withSourceURL: URL(fileURLWithPath: args[2]))
if exitCode != 0 { fatal("the prelude failed") }

// A counting loop's time a turn, in a function called often enough to be compiled: JavaScriptCore's interpreter (LLInt)
// takes about 4.5 ns a turn on an M-series Mac, its optimising JITs about 0.3. (A process without the right to JIT,
// which run.sh's signature gives, has no JIT whatever the environment says.)
let loopNs = context.evaluateScript("""
(() => { function f(n) { let s = 0; for (let i = 0; i < n; i++) s = (s + i) | 0; return s; } for (let k = 0; k < 200; k++) f(1e4); const t0 = now(); const s = f(2e7); return (now() - t0) * 1e6 / 2e7 + (s & 0); })()
""")!.toDouble()
let jitOff = loopNs > 2
print("host: JSC_useJIT=\(jitSetting ?? "unset, set to 0 by the host"); a counting loop takes \(String(format: "%.2f", loopNs)) ns a turn, so the JIT is \(jitOff ? "off" : "ON")")
// a JIT that is on when it was asked to be off would make every figure the run prints wrong
if (jitSetting ?? "0") == "0" && !jitOff { fatal("JSC_useJIT is 0 but the JIT is on: the figures would not be the JIT-off ones") }
print("host: \(Block.reserved >> 20) MB reserved for the block, C layout version \(String(bdj_layout_version(), radix: 16)); a reading of the clock costs \(String(format: "%.1f", host_timer_cost_ns())) ns")

// MARK: the bundle, then its timers

// run.sh wraps the bundle (ESM, with top-level awaits and no imports or exports) in an async function, so the script's
// value is the promise of its end: the C API evaluates scripts, not modules
guard let source = readText(args[1]) else { fatal("cannot read \(args[1])") }
// the layout the bundle was built with (bundle.mjs writes it in a comment from the layout.ts it bundles) must be the C
// code's, or the two would read the block's words in different places
guard let mark = source.range(of: "// bdj-layout-version: ") else { fatal("the bundle does not say what layout it was built with: rebuild it with run.sh") }
let bundleLayout = UInt32(source[mark.upperBound...].prefix(while: { $0.isHexDigit }), radix: 16)
if bundleLayout != bdj_layout_version() {
    fatal("the bundle was built with layout version \(bundleLayout.map { String($0, radix: 16) } ?? "?"), but the C code has \(String(bdj_layout_version(), radix: 16)): run npm run bdj-native:layout and build both again")
}
var settled = false
let promise = context.evaluateScript(source, withSourceURL: URL(fileURLWithPath: args[1]))
let onDone: @convention(block) (JSValue) -> Void = { _ in settled = true }
let onFail: @convention(block) (JSValue) -> Void = { e in
    print("the bundle failed: \(e.toString() ?? "?")\n\(e.objectForKeyedSubscript("stack")?.toString() ?? "")")
    exitCode = 1
    settled = true
}
if let promise, promise.hasProperty("then") {
    promise.invokeMethod("then", withArguments: [onDone, onFail])
} else {
    print("host: the bundle's script did not answer a promise")
    exitCode = 1
    settled = true
}

// the prelude's timers (setTimeout): each call runs the timers due and answers the milliseconds to the next, or -1
// when none is set; the context runs its promise jobs as each call returns
guard let runTimers = context.objectForKeyedSubscript("__runTimers"), !runTimers.isUndefined else { fatal("the prelude has no __runTimers") }
while true {
    let next = runTimers.call(withArguments: [])!.toDouble()
    if next < 0 { break }
    if next > 0 {
        // the sleep is charged to its own kind while the counters are on (host.h host_mark)
        let was = host_mark(HOST_MARK_IDLE)
        usleep(useconds_t(min(next, 1000) * 1000))
        if was >= 0 { host_mark(was) }
    }
}
if !settled {
    print("host: the bundle neither finished nor failed, with no timer left")
    exitCode = max(exitCode, 1)
}
exit(exitCode)
