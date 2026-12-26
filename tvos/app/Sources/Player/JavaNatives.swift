// SPDX-License-Identifier: LGPL-3.0-or-later
// The app's functions Java's natives call from the script (inflate over the system's zlib, the pixel loops, PNG rows,
// CRC, JPEG files), put on whichever context runs Java: the player's, or Java's own on its thread (Sources/Player/JavaThread.swift).
import Foundation
import JavaScriptCore
import zlib

func installJavaNatives(_ ctx: JSContext) {
    // Java's Inflater over the system's zlib (Sources/Player/Zlib.swift)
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
    // BD-J's pixel loops (Sources/Player/Pixels.swift)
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
    Jpeg.install(ctx)
}

/**
 * `readBin(name)`: a bundled file as a Uint8Array over the mapped file, not a copy (a packed disc is hundreds of
 * megabytes); it stays mapped for the app's life, so either context may read it and a message may carry it to the
 * other without copying (Shared).
 */
func bundledFileReader() -> @convention(block) (String) -> JSValue? {
    return { name in
        let c = JSContext.current()!
        let file = name as NSString
        guard let url = Bundle.main.url(forResource: file.deletingPathExtension, withExtension: file.pathExtension),
              let data = try? Data(contentsOf: url, options: .alwaysMapped) else { return JSValue(nullIn: c) }
        let held = Unmanaged.passRetained(data as NSData)
        let at = UnsafeMutableRawPointer(mutating: held.takeUnretainedValue().bytes)
        Shared.register(at, data.count)
        let ref = JSObjectMakeTypedArrayWithBytesNoCopy(c.jsGlobalContextRef, kJSTypedArrayTypeUint8Array, at, data.count, { _, _ in }, nil, nil)
        return JSValue(jsValueRef: ref, in: c)
    }
}
