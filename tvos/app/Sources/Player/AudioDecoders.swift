// SPDX-License-Identifier: LGPL-3.0-or-later
import Foundation
import JavaScriptCore

/**
 * The engine's shim over FFmpeg's sound decoders (packages/engine/wasm/audio/shim.c) for the player's script:
 * `AudioNatives` in js/native-audio.ts, name for name. The script names a decoder by a number and memory by its offset
 * into one arena, and nothing it passes reaches the C functions unchecked. Without `SEIKOU_NATIVE_AUDIO` there is no
 * arena and every call answers 0.
 */
final class AudioDecoders {
    static let shared = AudioDecoders()

    static let arenaBytes = 16 * 1024 * 1024
    /** What `audioDecode` answers for a packet or an output that does not lie inside the arena; the shim never does. */
    private static let outside = -100
    /** The most channels the shim writes. */
    private static let maxChannels = 8

    #if SEIKOU_NATIVE_AUDIO
    /**
     * Allocated at the first use and never freed: every script's buffer is a view of these same bytes. Zeroed, as a
     * wasm memory starts, because the script can read it.
     */
    private lazy var arena: UnsafeMutableRawPointer = calloc(Self.arenaBytes, 1)!
    private var open: [Int: OpaquePointer] = [:]
    /** Never reused, so that a closed decoder's number stays refused. */
    private var last = 0
    private let lock = NSLock()
    #endif

    /** Closes every decoder: a script that starts again has none of the last one's. */
    func reset() {
        #if SEIKOU_NATIVE_AUDIO
        lock.lock()
        defer { lock.unlock() }
        open.values.forEach { audio_close($0) }
        open = [:]
        #endif
    }

    /** Puts the ten functions on a script's context. */
    func install(_ ctx: JSContext) {
        let set = { (name: String, f: Any) in ctx.setObject(f, forKeyedSubscript: name as NSString) }
        let arena: @convention(block) () -> Any = { [self] in buffer(in: JSContext.current()!) }
        let openFn: @convention(block) (Double, Double) -> Int = { [self] codec, channels in opened(codec, channels) }
        let openRaw: @convention(block) (Double, Double, Double) -> Int = { [self] codec, channels, rate in openedRaw(codec, channels, rate) }
        let decodeFn: @convention(block) (Double, Double, Double, Double, Double) -> Int = { [self] handle, input, length, output, maxFrames in
            decode(handle, input: input, length: length, output: output, maxFrames: maxFrames)
        }
        let channels: @convention(block) (Double) -> Int = { [self] handle in
            #if SEIKOU_NATIVE_AUDIO
            return with(handle, else: 0) { Int(audio_channels($0)) }
            #else
            return 0
            #endif
        }
        let channel: @convention(block) (Double, Double) -> Int = { [self] handle, index in
            #if SEIKOU_NATIVE_AUDIO
            guard let index = Int32(exactly: index) else { return -1 }
            return with(handle, else: -1) { Int(audio_channel($0, index)) }
            #else
            return 0
            #endif
        }
        let sampleRate: @convention(block) (Double) -> Int = { [self] handle in
            #if SEIKOU_NATIVE_AUDIO
            return with(handle, else: 0) { Int(audio_sample_rate($0)) }
            #else
            return 0
            #endif
        }
        let profile: @convention(block) (Double) -> Int = { [self] handle in
            #if SEIKOU_NATIVE_AUDIO
            // FFmpeg's "unknown" is a negative number, and passed on as it is
            return with(handle, else: 0) { Int(audio_profile($0)) }
            #else
            return 0
            #endif
        }
        let resetFn: @convention(block) (Double) -> Void = { [self] handle in
            #if SEIKOU_NATIVE_AUDIO
            with(handle, else: ()) { audio_reset($0) }
            #endif
        }
        let close: @convention(block) (Double) -> Void = { [self] handle in closed(handle) }
        set("audioArena", arena)
        set("audioOpen", openFn)
        set("audioOpenRaw", openRaw)
        set("audioDecode", decodeFn)
        set("audioChannels", channels)
        set("audioChannel", channel)
        set("audioSampleRate", sampleRate)
        set("audioProfile", profile)
        set("audioReset", resetFn)
        set("audioClose", close)
    }

    /** The arena as a script's ArrayBuffer over the same bytes, not a copy; null without the decoders. */
    private func buffer(in ctx: JSContext) -> Any {
        #if SEIKOU_NATIVE_AUDIO
        lock.lock()
        defer { lock.unlock() }
        // the arena outlives every script, so there is nothing to give back
        guard let made = JSObjectMakeArrayBufferWithBytesNoCopy(ctx.jsGlobalContextRef, arena, Self.arenaBytes, { _, _ in }, nil, nil),
              let value = JSValue(jsValueRef: made, in: ctx) else { return NSNull() }
        return value
        #else
        return NSNull()
        #endif
    }

    private func opened(_ codec: Double, _ channels: Double) -> Int {
        #if SEIKOU_NATIVE_AUDIO
        guard let codec = Int32(exactly: codec), let channels = Int32(exactly: channels) else { return 0 }
        return keep(audio_open(codec, channels))
        #else
        return 0
        #endif
    }

    private func openedRaw(_ codec: Double, _ channels: Double, _ rate: Double) -> Int {
        #if SEIKOU_NATIVE_AUDIO
        guard let codec = Int32(exactly: codec), let channels = Int32(exactly: channels), let rate = Int32(exactly: rate) else { return 0 }
        return keep(audio_open_raw(codec, channels, rate))
        #else
        return 0
        #endif
    }

    /** `audio_decode` when the packet and the most it could put out both lie inside the arena; else `outside`. */
    private func decode(_ handle: Double, input: Double, length: Double, output: Double, maxFrames: Double) -> Int {
        #if SEIKOU_NATIVE_AUDIO
        let size = Self.arenaBytes, frameBytes = Self.maxChannels * MemoryLayout<Float>.stride
        guard let input = Int(exactly: input), let length = Int(exactly: length), let output = Int(exactly: output),
              let maxFrames = Int(exactly: maxFrames),
              input >= 0, length >= 0, length <= size, input <= size - length,
              output >= 0, output % MemoryLayout<Float>.alignment == 0,
              maxFrames >= 0, maxFrames <= size / frameBytes, output <= size - maxFrames * frameBytes else { return Self.outside }
        return with(handle, else: -1) { decoder in
            Int(audio_decode(decoder, (arena + input).assumingMemoryBound(to: UInt8.self), Int32(length),
                             (arena + output).assumingMemoryBound(to: Float.self), Int32(maxFrames)))
        }
        #else
        return 0
        #endif
    }

    private func closed(_ handle: Double) {
        #if SEIKOU_NATIVE_AUDIO
        lock.lock()
        defer { lock.unlock() }
        if let handle = Int(exactly: handle), let decoder = open.removeValue(forKey: handle) { audio_close(decoder) }
        #endif
    }

    #if SEIKOU_NATIVE_AUDIO
    /** The number of a decoder just opened; 0 when it could not be. */
    private func keep(_ decoder: OpaquePointer?) -> Int {
        guard let decoder else { return 0 }
        lock.lock()
        defer { lock.unlock() }
        last += 1
        open[last] = decoder
        return last
    }

    /** What `use` makes of the decoder of this number, or `missing` when none is open under it. */
    private func with<T>(_ handle: Double, else missing: T, _ use: (OpaquePointer) -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        guard let handle = Int(exactly: handle), let decoder = open[handle] else { return missing }
        return use(decoder)
    }
    #endif
}
