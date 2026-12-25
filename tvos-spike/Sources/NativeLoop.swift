// SPDX-License-Identifier: LGPL-3.0-or-later
// The BD-J C module (packages/bdj/native, compiled into the app) over a block of memory the app reserves, given to
// JavaScript as `__bdjNative`: the same object, function for function, as the Mac's native host gives
// (tools/bdj-bench/native-host/main.swift), so that the TypeScript that makes a NativeModule of it is the Mac host's
// own (tools/bdj-bench/native-host/native-module.ts: hostModule, sessionPlane). This file mirrors main.swift's
// `__bdjNative` table: main.swift is a script whose state is its own top-level code, so the two are kept in step by
// hand. A change to one is made to the other.
//
// What a native host must do (docs/superpowers/specs/2026-12-15-bdj-natives-in-c-design.md, 4.3a), and where:
//
// - The reservation. The C reaches the block only at its base plus a 32-bit offset, an access at most 8 bytes, so it
//   can touch at most base + 4 GiB + 16 whatever the block holds (packages/bdj/native/bdj.h). At launch, before any
//   JavaScript context exists, the app reserves 4 GiB + 64 KiB of address space that faults on access (PROT_NONE,
//   which costs no memory) and attaches the C module to its start (bdj_attach). JavaScript opens the block's bytes
//   read-write once (`open`, at the heap's maximum), as one ArrayBuffer over that memory without a copy; the rest of
//   the reservation stays a guard. The system grants that much on the Apple TV (8 GiB is refused). A refusal leaves
//   native mode off and says so; it is never fatal.
// - The inflate streams' memory. bdj_stream_memory is given the C library's malloc and free: zlib's state lives on the
//   process's heap, outside the reservation, where no Java reference (an offset into the block) can name it.
// - The plane. `plane_open` maps the BD-J graphics plane once, apart from the block, records its pointer and size, and
//   answers it as an ArrayBuffer over that memory; `plane_copy` calls bdj_plane_copy with the pointer and size the app
//   recorded. JavaScript passes only the Java array and the rectangle, never an address or a size.
//
// `run` goes through host.c's counters (tools/bdj-bench/native-host/host.c, compiled into the app as it is into the
// Mac host): exits by kind and by key, the time inside the C loop and the time each exit's JavaScript takes, read by
// `stats_*` and `keys_read`. The memory is zero only once: one heap is laid out on it per process, so one JavaScript
// context gets it.
import Darwin
import JavaScriptCore

enum NativeLoop {
    /** What the app reserves from the block's start: more than the C can reach from it (4 GiB + 16 bytes). */
    static let reserved = (4 << 30) + 65536
    /** The block's start, once reserved and attached; nil when native mode is unavailable. */
    private(set) static var base: UnsafeMutableRawPointer?
    /** What became of the reservation, for the script to report. */
    private(set) static var status = "not reserved"

    /** The block's bytes opened read-write and handed to JavaScript (once). */
    fileprivate static var opened = 0
    /** The block's buffer in each context that opened it (the player's and, with a thread for Java, Java's): one memory. */
    fileprivate static var buffers: [JSGlobalContextRef: JSObjectRef] = [:]
    fileprivate static let buffersLock = NSLock()

    /** The graphics plane plane_open mapped: a header of `headerBytes`, then `width` x `height` 32-bit pixels. */
    fileprivate enum Plane {
        static var headerBytes = 0
        static var width: Int32 = 0
        static var height: Int32 = 0
        static var buffers: [JSGlobalContextRef: JSObjectRef] = [:]
        /** The mapping's start and size, for a second context's buffer over it. */
        static var start: UnsafeMutableRawPointer?
        static var bytes = 0
        /** The first pixel, nil until plane_open: the mapping's start plus its header (page-aligned, then whole words). */
        static var pixels: UnsafeMutablePointer<UInt32>?
    }

    /** Reserves the block, attaches the C module to it and gives it the streams' memory. Call first thing in the process; a refusal is reported, never fatal. */
    static func reserve() {
        guard base == nil else { return }
        // the probe of address space (Reserve.swift) measures what the system grants a process holding nothing: with
        // the block reserved, it is granted no second 4 GiB on the Apple TV
        if CommandLine.arguments.contains("--reserve") {
            status = "native mode off: --reserve probes the address space itself"
            return
        }
        guard let p = mmap(nil, reserved, PROT_NONE, MAP_PRIVATE | MAP_ANON, -1, 0), p != MAP_FAILED else {
            status = "native mode unavailable: reserving \(reserved >> 20) MB refused, errno \(errno)"
            return
        }
        if bdj_attach(p.assumingMemoryBound(to: UInt8.self)) != 0 {
            status = "native mode unavailable: the block's start is not 8-aligned"
            munmap(p, reserved)
            return
        }
        // the inflate streams' state: the C library's heap, outside the reservation, so that no offset in the block reaches it
        bdj_stream_memory({ bytes in malloc(Int(bytes)) }, { at in free(at) })
        base = p
        status = "native block: \(reserved >> 20) MB reserved, C layout version \(String(bdj_layout_version(), radix: 16))"
    }

    /**
     * Puts `__bdjNative` (main.swift's functions, and `reserved`) and `__bdjNativeStatus` on the context's global
     * object. Two contexts may have it (the player's and Java's own, each on its thread): each gets its own buffers
     * over the one block and the one plane, and only one of them may run Java.
     */
    static func install(_ context: JSContext) {
        let c = context.jsGlobalContextRef!
        let global = JSContextGetGlobalObject(c)
        set(c, global, "__bdjNativeStatus", JSValueMakeString(c, jsString(status)))
        guard base != nil else { return }
        let o = JSObjectMake(c, nil, nil)
        set(c, o, "reserved", JSValueMakeNumber(c, Double(reserved)))
        for (name, f) in functions {
            let s = jsString(name)
            set(c, o, name, JSObjectMakeFunctionWithCallback(c, s, f))
            JSStringRelease(s)
        }
        set(c, global, "__bdjNative", o)
    }

    /** main.swift's table, entry for entry (its comments there). */
    private static let functions: [(String, JSObjectCallAsFunctionCallback)] = [
        ("open", { c, _, _, n, a, exception in
            let want = arg(c, n, a, 0)
            // at least the heap's header (BDJ_HEAP_HEADER_BYTES), and under 2^31 so that a typed array may span it all
            guard want.isFinite, want >= Double(BDJ_HEAP_HEADER_BYTES), want < Double(1 << 31) else { return throwError(c, exception, "open: \(want) bytes is not a block's size") }
            let page = Int(getpagesize())
            let bytes = (Int(want) + page - 1) / page * page
            let g = JSContextGetGlobalContext(c)!
            NativeLoop.buffersLock.lock(); defer { NativeLoop.buffersLock.unlock() }
            if NativeLoop.opened != 0 && bytes != NativeLoop.opened { return throwError(c, exception, "open: the block is open already, at \(NativeLoop.opened) bytes") }
            if let buffer = NativeLoop.buffers[g] { return buffer }
            guard let base = NativeLoop.base else { return throwError(c, exception, "open: no block is reserved") }
            if NativeLoop.opened == 0, mprotect(base, bytes, PROT_READ | PROT_WRITE) != 0 { return throwError(c, exception, "open: opening \(bytes) bytes was refused (errno \(errno))") }
            guard let buffer = JSObjectMakeArrayBufferWithBytesNoCopy(c, base, bytes, nil, nil, exception) else { return JSValueMakeUndefined(c) }
            JSValueProtect(c, buffer)
            NativeLoop.buffers[g] = buffer
            NativeLoop.opened = bytes
            return buffer
        }),
        ("plane_open", { c, _, _, n, a, exception in
            let header = arg(c, n, a, 0), w = arg(c, n, a, 1), h = arg(c, n, a, 2)
            guard header.isFinite, w.isFinite, h.isFinite, header >= 0, header <= 4096, header.truncatingRemainder(dividingBy: 4) == 0,
                  w >= 1, w <= 8192, h >= 1, h <= 8192, w == w.rounded(), h == h.rounded()
            else { return throwError(c, exception, "plane_open: \(header), \(w) x \(h) is not a plane's layout") }
            let g = JSContextGetGlobalContext(c)!
            NativeLoop.buffersLock.lock(); defer { NativeLoop.buffersLock.unlock() }
            let bytes = Int(header) + Int(w) * Int(h) * 4
            if Plane.start != nil && !(Int(header) == Plane.headerBytes && Int32(w) == Plane.width && Int32(h) == Plane.height) {
                return throwError(c, exception, "plane_open: the plane is open already, at another size")
            }
            if let buffer = Plane.buffers[g] { return buffer }
            if Plane.start == nil {
                guard let m = mmap(nil, bytes, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON, -1, 0), m != MAP_FAILED else {
                    return throwError(c, exception, "plane_open: mapping \(bytes) bytes was refused (errno \(errno))")
                }
                Plane.headerBytes = Int(header)
                Plane.width = Int32(w)
                Plane.height = Int32(h)
                Plane.pixels = (m + Int(header)).bindMemory(to: UInt32.self, capacity: Int(w) * Int(h))
                Plane.start = m
                Plane.bytes = bytes
                Shared.register(m, bytes)
            }
            guard let buffer = JSObjectMakeArrayBufferWithBytesNoCopy(c, Plane.start, bytes, nil, nil, exception) else { return JSValueMakeUndefined(c) }
            JSValueProtect(c, buffer)
            Plane.buffers[g] = buffer
            return buffer
        }),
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
        ("fmod", { c, _, _, n, a, _ in JSValueMakeNumber(c, bdj_fmod(arg(c, n, a, 0), arg(c, n, a, 1))) }),
        ("fmodf", { c, _, _, n, a, _ in JSValueMakeNumber(c, Double(bdj_fmodf(Float(arg(c, n, a, 0)), Float(arg(c, n, a, 1))))) }),
        ("collect", { c, _, _, n, a, _ in JSValueMakeNumber(c, Double(bdj_collect(u32(arg(c, n, a, 0)), u32(arg(c, n, a, 1)), u32(arg(c, n, a, 2))))) }),
        ("crc32", { c, _, _, n, a, _ in
            JSValueMakeNumber(c, Double(bdj_crc32(u32(arg(c, n, a, 0)), u32(arg(c, n, a, 1)), Int32(bitPattern: u32(arg(c, n, a, 2))), Int32(bitPattern: u32(arg(c, n, a, 3))))))
        }),
        ("adler32", { c, _, _, n, a, _ in
            JSValueMakeNumber(c, Double(bdj_adler32(u32(arg(c, n, a, 0)), u32(arg(c, n, a, 1)), Int32(bitPattern: u32(arg(c, n, a, 2))), Int32(bitPattern: u32(arg(c, n, a, 3))))))
        }),
        ("fnv64", { c, _, _, n, a, _ in
            JSValueMakeNumber(c, Double(bdj_fnv64(u32(arg(c, n, a, 0)), Int32(bitPattern: u32(arg(c, n, a, 1))), Int32(bitPattern: u32(arg(c, n, a, 2))))))
        }),
        ("c_call_count", { c, _, _, n, a, _ in JSValueMakeNumber(c, Double(bdj_c_call_count(u32(arg(c, n, a, 0)), u32(arg(c, n, a, 1))))) }),
        ("inflate_adler", { c, _, _, n, a, _ in JSValueMakeNumber(c, Double(bdj_inflate_adler(u32(arg(c, n, a, 0))))) }),
        ("inflate_open", { c, _, _, n, a, _ in
            JSValueMakeNumber(c, Double(bdj_inflate_open(u32(arg(c, n, a, 0)), u32(arg(c, n, a, 1)), u32(arg(c, n, a, 2)))))
        }),
        ("inflate", { c, _, _, n, a, _ in
            JSValueMakeNumber(c, Double(bdj_inflate(u32(arg(c, n, a, 0)), u32(arg(c, n, a, 1)), Int32(bitPattern: u32(arg(c, n, a, 2))), Int32(bitPattern: u32(arg(c, n, a, 3))),
                                                    u32(arg(c, n, a, 4)), Int32(bitPattern: u32(arg(c, n, a, 5))), Int32(bitPattern: u32(arg(c, n, a, 6))))))
        }),
        ("inflate_reset", { c, _, _, n, a, _ in JSValueMakeNumber(c, Double(bdj_inflate_reset(u32(arg(c, n, a, 0))))) }),
        ("inflate_close", { c, _, _, n, a, _ in JSValueMakeNumber(c, Double(bdj_inflate_close(u32(arg(c, n, a, 0))))) }),
        ("blend", { c, _, _, n, a, _ in
            let i = { (k: Int) in Int32(bitPattern: u32(arg(c, n, a, k))) }
            return JSValueMakeNumber(c, Double(bdj_blend(u32(arg(c, n, a, 0)), i(1), i(2), u32(arg(c, n, a, 3)), i(4), i(5), i(6), i(7), u32(arg(c, n, a, 8)), u32(arg(c, n, a, 9)), i(10))))
        }),
        ("fill", { c, _, _, n, a, _ in
            JSValueMakeNumber(c, Double(bdj_fill(u32(arg(c, n, a, 0)), Int32(bitPattern: u32(arg(c, n, a, 1))), Int32(bitPattern: u32(arg(c, n, a, 2))), u32(arg(c, n, a, 3)), Int32(bitPattern: u32(arg(c, n, a, 4))))))
        }),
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

    private static func jsString(_ s: String) -> JSStringRef { JSStringCreateWithUTF8CString(s) }

    private static func set(_ c: JSContextRef, _ o: JSObjectRef?, _ name: String, _ v: JSValueRef?) {
        let s = jsString(name)
        JSObjectSetProperty(c, o, s, v, JSPropertyAttributes(kJSPropertyAttributeReadOnly | kJSPropertyAttributeDontDelete), nil)
        JSStringRelease(s)
    }
}

/** Argument `i` of a call as a number (NaN when absent), as WebAssembly's ToNumber would take it. */
private func arg(_ c: JSContextRef?, _ count: Int, _ args: UnsafePointer<JSValueRef?>?, _ i: Int) -> Double {
    guard i < count, let args, let v = args[i] else { return .nan }
    return JSValueToNumber(c, v, nil)
}

/** A number as WebAssembly passes it to an i32 parameter (ToInt32's bits): truncated, modulo 2^32; 0 for NaN and the infinities. */
private func u32(_ d: Double) -> UInt32 {
    guard d.isFinite else { return 0 }
    return UInt32(truncatingIfNeeded: Int64(d.truncatingRemainder(dividingBy: 4294967296)))
}

/** Sets a JavaScript Error with `message` as the call's exception. */
private func throwError(_ c: JSContextRef?, _ exception: UnsafeMutablePointer<JSValueRef?>?, _ message: String) -> JSValueRef? {
    let s = JSStringCreateWithUTF8CString(message)
    var m: [JSValueRef?] = [JSValueMakeString(c, s)]
    JSStringRelease(s)
    exception?.pointee = JSObjectMakeError(c, 1, &m, nil)
    return JSValueMakeUndefined(c)
}
