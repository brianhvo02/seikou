// SPDX-License-Identifier: LGPL-3.0-or-later
// The BD-J C module (packages/bdj/native, compiled into the app) over a block of memory the app reserves, handed to
// JavaScript as the block's ArrayBuffer with the module's functions as `__bdjNative` (js/native-module.ts makes the
// NativeModule the TypeScript side uses from them).
//
// The reservation. The C reaches the block only at its base plus a 32-bit offset, and an access is at most 8 bytes, so
// it can touch at most base + 4 GiB + 16 whatever the block holds (packages/bdj/native/bdj.h). The app reserves 4 GiB
// + 64 KiB of address space that faults on access (PROT_NONE, which costs no memory) at launch, before any JavaScript
// context exists, so that code corrupting the block can reach nothing of the process's but the block; the system grants
// that much on the Apple TV (8 GiB is refused).
//
// The block's size. An ArrayBuffer made over memory without a copy has a fixed length, while a heap's block may grow.
// The arrangement: the app opens the first 2 GiB less 64 KiB of the reservation read-write at once and hands that whole
// stretch to JavaScript as one ArrayBuffer. Untouched anonymous pages cost no memory, so the open stretch costs only
// what the heap writes. The heap's block is laid out with its size at its maximum (heapBlockSizes gives about 100 MB
// for the constrained profile and 270 MB for the desktop's), which fits in the buffer, so it never asks to grow; the
// backing js/native-module.ts gives the heap answers a growth within the buffer and refuses one past it. The length
// stays under 2^31 so that a typed array over all of it has fewer than 2^31 bytes, which every JavaScriptCore takes.
// The memory is zero only once: one heap can be laid out on it per process, so one JavaScript context gets it.
import Darwin
import JavaScriptCore

enum NativeLoop {
    /** What the app reserves from the block's start: more than the C can reach from it (4 GiB + 16 bytes). */
    static let reserved = (4 << 30) + 65536
    /** What is open read-write and handed to JavaScript, from the block's start. */
    static let open = (1 << 31) - 65536
    /** The block's start, once reserved and attached; nil when native mode is unavailable. */
    private(set) static var base: UnsafeMutableRawPointer?
    /** What became of the reservation, for the script to report. */
    private(set) static var status = "not reserved"
    private static var installed = false

    /** Reserves the block and attaches the C module to it. Call first thing in the process; a refusal is reported, never fatal. */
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
        if mprotect(p, open, PROT_READ | PROT_WRITE) != 0 {
            status = "native mode unavailable: opening \(open >> 20) MB refused, errno \(errno)"
            munmap(p, reserved)
            return
        }
        if bdj_attach(p.assumingMemoryBound(to: UInt8.self)) != 0 {
            status = "native mode unavailable: the block's start is not 8-aligned"
            munmap(p, reserved)
            return
        }
        base = p
        status = "native block: \(reserved >> 20) MB reserved, \(open >> 20) MB open, C layout version \(String(bdj_layout_version(), radix: 16))"
    }

    /**
     * Puts `__bdjNative` (the block's ArrayBuffer, `reserved`, and the module's functions) and `__bdjNativeStatus` on
     * the context's global object. Only the first context to ask gets the block.
     */
    static func install(_ context: JSContext) {
        let c = context.jsGlobalContextRef!
        let global = JSContextGetGlobalObject(c)
        set(c, global, "__bdjNativeStatus", JSValueMakeString(c, jsString(installed ? "the block is another context's" : status)))
        guard let base, !installed else { return }
        var exception: JSValueRef?
        guard let buffer = JSObjectMakeArrayBufferWithBytesNoCopy(c, base, open, nil, nil, &exception), exception == nil else {
            set(c, global, "__bdjNativeStatus", JSValueMakeString(c, jsString("native mode unavailable: JavaScriptCore refused a buffer of \(open >> 20) MB")))
            return
        }
        installed = true
        let o = JSObjectMake(c, nil, nil)
        set(c, o, "buffer", buffer)
        set(c, o, "reserved", JSValueMakeNumber(c, Double(reserved)))
        let functions: [(String, JSObjectCallAsFunctionCallback)] = [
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
            ("run", { c, _, _, n, a, _ in JSValueMakeNumber(c, Double(bdj_run(u32(arg(c, n, a, 0)), Int32(bitPattern: u32(arg(c, n, a, 1)))))) }),
            ("fmod", { c, _, _, n, a, _ in JSValueMakeNumber(c, bdj_fmod(arg(c, n, a, 0), arg(c, n, a, 1))) }),
            ("fmodf", { c, _, _, n, a, _ in JSValueMakeNumber(c, Double(bdj_fmodf(Float(arg(c, n, a, 0)), Float(arg(c, n, a, 1))))) }),
        ]
        for (name, f) in functions {
            let s = jsString(name)
            set(c, o, name, JSObjectMakeFunctionWithCallback(c, s, f))
            JSStringRelease(s)
        }
        set(c, global, "__bdjNative", o)
    }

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
