// SPDX-License-Identifier: LGPL-3.0-or-later
import JavaScriptCore

/**
 * The sound's loops in C (audio-kernels.c) for the player's script: `KernelNatives` in js/native-kernels.ts, name for
 * name. The script hands typed arrays, whose bytes are read where they lie. An array of the wrong kind, or one too short
 * for the counts beside it, is answered with false (-1 from the filter) and C is not called, so the script does the loop
 * itself.
 */
enum AudioKernelNatives {
    /** More than any one call is given; what keeps every product below far from overflowing. */
    private static let most = 1 << 24

    /** The elements of a typed array of `kind`; nil for anything else. Good until the call returns. */
    private static func elements<T>(_ v: JSValue, _ kind: JSTypedArrayType, as: T.Type) -> UnsafeMutableBufferPointer<T>? {
        guard v.isObject, let context = JSContext.current()?.jsGlobalContextRef,
              JSValueGetTypedArrayType(context, v.jsValueRef, nil) == kind,
              let bytes = typedArrayBytes(v), let start = bytes.baseAddress,
              Int(bitPattern: start) % MemoryLayout<T>.alignment == 0 else { return nil }
        let at = UnsafeMutableRawPointer(mutating: start).bindMemory(to: T.self, capacity: bytes.count / MemoryLayout<T>.stride)
        return UnsafeMutableBufferPointer(start: at, count: bytes.count / MemoryLayout<T>.stride)
    }

    private static func floats(_ v: JSValue) -> UnsafeMutableBufferPointer<Float>? {
        elements(v, kJSTypedArrayTypeFloat32Array, as: Float.self)
    }

    /** `v` as a whole number from `least` to `most`. */
    private static func count(_ v: Double, from least: Int = 0, to most: Int = most) -> Int? {
        guard let n = Int(exactly: v), n >= least, n <= most else { return nil }
        return n
    }

    private static func channels(_ v: Double) -> Int? { count(v, from: 1, to: Int(SEIKOU_MAX_CHANNELS)) }

    /** A script's array of `count` planes, each of at least `frames` floats. */
    private static func planes(_ v: JSValue, frames: Int) -> [UnsafeMutablePointer<Float>]? {
        guard v.isArray, let length = v.forProperty("length")?.toDouble(), let n = channels(length) else { return nil }
        var found: [UnsafeMutablePointer<Float>] = []
        for i in 0..<n {
            guard let plane = v.atIndex(i), let p = floats(plane), p.count >= frames, let at = p.baseAddress else { return nil }
            found.append(at)
        }
        return found
    }

    static func install(_ ctx: JSContext) {
        let set = { (name: String, f: Any) in ctx.setObject(f, forKeyedSubscript: name as NSString) }

        let mix: @convention(block) (JSValue, Double, Double, JSValue, JSValue, Double) -> Bool = { samples, frames, sourceCount, matrix, out, outCount in
            guard let frames = count(frames), let sources = channels(sourceCount), let outputs = channels(outCount),
                  let input = floats(samples), input.count >= frames * sources,
                  let gains = elements(matrix, kJSTypedArrayTypeFloat64Array, as: Double.self), gains.count >= sources * outputs,
                  let output = floats(out), output.count >= frames * outputs else { return false }
            // an empty array may have no address, and there is nothing to do with it
            guard frames > 0 else { return true }
            seikou_mix(input.baseAddress, Int32(frames), Int32(sources), gains.baseAddress, output.baseAddress, Int32(outputs))
            return true
        }
        let filter: @convention(block) (JSValue, Double, JSValue, Double, Double, Double, Double, Double, JSValue) -> Int = { input, channelCount, coeffs, taps, up, down, pos, limit, out in
            guard let ch = channels(channelCount), let taps = count(taps, from: 1, to: 4096), let up = count(up, from: 1, to: 1 << 16),
                  let down = count(down, from: 1), let pos = count(pos), let limit = count(limit),
                  let samples = floats(input), let gains = floats(coeffs), gains.count >= up * taps, let output = floats(out) else { return -1 }
            guard pos < limit else { return 0 }
            let frames = (limit - pos + down - 1) / down
            // the newest input frame of the last output frame
            let newest = taps - 1 + (pos + (frames - 1) * down) / up
            guard newest < most, samples.count >= (newest + 1) * ch, output.count >= frames * ch else { return -1 }
            return Int(seikou_filter(samples.baseAddress, Int32(ch), gains.baseAddress, Int32(taps), Int32(up), Int32(down), Int32(pos), Int32(limit), output.baseAddress))
        }
        let interleave: @convention(block) (JSValue, Double, JSValue) -> Bool = { from, frames, out in
            guard let frames = count(frames), let planes = planes(from, frames: frames), let output = floats(out), output.count >= frames * planes.count else { return false }
            guard frames > 0 else { return true }
            let read = planes.map { Optional(UnsafePointer($0)) }
            read.withUnsafeBufferPointer { seikou_interleave($0.baseAddress, Int32(planes.count), Int32(frames), output.baseAddress) }
            return true
        }
        let deinterleave: @convention(block) (JSValue, Double, JSValue) -> Bool = { samples, frames, to in
            guard let frames = count(frames), let planes = planes(to, frames: frames), let input = floats(samples), input.count >= frames * planes.count else { return false }
            guard frames > 0 else { return true }
            let written = planes.map { Optional($0) }
            written.withUnsafeBufferPointer { seikou_deinterleave(input.baseAddress, Int32(planes.count), Int32(frames), $0.baseAddress) }
            return true
        }
        let add: @convention(block) (JSValue, Double, JSValue, Double, Double, Double) -> Bool = { out, at, samples, from, length, gain in
            guard let at = count(at), let from = count(from), let length = count(length),
                  let output = floats(out), output.count >= at + length, let input = floats(samples), input.count >= from + length else { return false }
            guard length > 0 else { return true }
            seikou_add(output.baseAddress! + at, input.baseAddress! + from, Int32(length), gain)
            return true
        }
        set("kernelMix", mix)
        set("kernelFilter", filter)
        set("kernelInterleave", interleave)
        set("kernelDeinterleave", deinterleave)
        set("kernelAdd", add)
    }
}
