// SPDX-License-Identifier: LGPL-3.0-or-later
import AVFoundation
import JavaScriptCore
import VideoToolbox

/** The bytes of a script's typed array, good until the call that was given it returns. */
func typedArrayBytes(_ v: JSValue) -> UnsafeRawBufferPointer? {
    let c = JSContext.current()!.jsGlobalContextRef
    guard let o = v.jsValueRef, let start = JSObjectGetTypedArrayBytesPtr(c, o, nil) else { return nil }
    return UnsafeRawBufferPointer(start: start + JSObjectGetTypedArrayByteOffset(c, o, nil), count: JSObjectGetTypedArrayByteLength(c, o, nil))
}

/** `words` as a script's Uint32Array. */
func uint32Array(_ words: [UInt32], in c: JSContext) -> JSValue? {
    guard let made = JSObjectMakeTypedArray(c.jsGlobalContextRef, kJSTypedArrayTypeUint32Array, words.count, nil) else { return nil }
    if let at = JSObjectGetTypedArrayBytesPtr(c.jsGlobalContextRef, made, nil) { words.withUnsafeBytes { at.copyMemory(from: $0.baseAddress!, byteCount: $0.count) } }
    return JSValue(jsValueRef: made, in: c)
}

/** The player's picture, planes and sound for its script: `PlayerNatives` in js/engine-host.ts, name for name. */
func installPlayerNatives(_ ctx: JSContext) {
    // a script that starts again finds nothing of the last one's. The video's layer is made where layers are changed,
    // should this be the first to ask for it
    StillOut.shared.reset()
    AudioDecoders.shared.reset()
    onMain { VideoOut.shared.setArea(nil) }

    let set = { (name: String, f: Any) in ctx.setObject(f, forKeyedSubscript: name as NSString) }

    let decode: @convention(block) (JSValue, Double, Bool, Bool) -> Void = { data, us, key, hevc in
        guard let b = typedArrayBytes(data), let at = b.bindMemory(to: UInt8.self).baseAddress else { return }
        VideoOut.shared.decode(at, b.count, ptsUs: us, key: key, hevc: hevc)
    }
    let flush: @convention(block) () -> Void = { VideoOut.shared.flush() }
    let drain: @convention(block) () -> Void = { VideoOut.shared.drain() }
    let clear: @convention(block) () -> Void = { VideoOut.shared.clear() }
    let resume: @convention(block) () -> Void = { VideoOut.shared.resume() }
    let clock: @convention(block) (Double, Bool) -> Void = { us, playing in VideoOut.shared.clock(us: us, playing: playing) }
    let hdr: @convention(block) () -> Bool = { AVPlayer.eligibleForHDRPlayback }
    let hevc: @convention(block) () -> Bool = { VTIsHardwareDecodeSupported(kCMVideoCodecType_HEVC) }
    set("vtDecode", decode)
    set("vtFlush", flush)
    set("vtDrain", drain)
    set("vtClear", clear)
    set("vtResume", resume)
    set("vtClock", clock)
    set("displayHdr", hdr)
    set("hostHevc", hevc)

    // `DeinterlaceNatives` in js/engine-parts.ts. The script asks whether it can at each interlaced stream, before
    // anything else; the first time makes the shaders' pipelines
    let can: @convention(block) () -> Bool = {
        if VideoOut.shared.deinterlace == nil { VideoOut.shared.deinterlace = Deinterlace.shared }
        return Deinterlace.shared != nil
    }
    let keep: @convention(block) (JSValue, Double, Bool) -> Void = { data, us, key in
        guard let b = typedArrayBytes(data), let at = b.bindMemory(to: UInt8.self).baseAddress else { return }
        VideoOut.shared.decode(at, b.count, ptsUs: us, key: key, keep: true)
    }
    let bind: @convention(block) (Int, Double) -> Void = { slot, us in Deinterlace.shared?.bind(slot: slot, us: us) }
    let forget: @convention(block) (Double) -> Void = { us in Deinterlace.shared?.forget(us: us) }
    let measure: @convention(block) (Int, Int, Int, Int) -> Void = { id, prev, cur, next in Deinterlace.shared?.measure(id: id, prev: prev, cur: cur, next: next) }
    let drawRows: @convention(block) (Int, Int) -> Void = { even, odd in Deinterlace.shared?.drawRows(even: even, odd: odd) }
    let drawField: @convention(block) (Int, Int, Int, Int, Int, Bool, Bool) -> Void = { prev, cur, next, parity, dspParity, intra, cheap in
        Deinterlace.shared?.drawField(prev: prev, cur: cur, next: next, parity: parity, dspParity: dspParity, intra: intra, cheap: cheap)
    }
    let show: @convention(block) (Double, Double) -> Void = { us, durationUs in Deinterlace.shared?.show(us: us, durationUs: durationUs) }
    let rate: @convention(block) (Double) -> Void = { fps in VideoOut.shared.ask(rate: fps) }
    let reset: @convention(block) () -> Void = { Deinterlace.shared?.reset() }
    let take: @convention(block) () -> [Any] = {
        let news = Deinterlace.shared?.take() ?? Deinterlace.News(), c = JSContext.current()!
        let answers = news.answers.map { [$0.id, $0.counts.flatMap { uint32Array($0, in: c) } ?? NSNull(), $0.pixels] as [Any] }
        return [answers, news.failure, news.shown, news.lateUs]
    }
    set("vtCanDeinterlace", can)
    set("vtKeep", keep)
    set("vtBind", bind)
    set("vtForget", forget)
    set("vtMeasure", measure)
    set("vtDrawRows", drawRows)
    set("vtDrawField", drawField)
    set("vtShow", show)
    set("vtRate", rate)
    set("vtDeinterlaceReset", reset)
    set("vtDeinterlaceTake", take)

    let rect: @convention(block) (Int, JSValue, Int, Int, Int, Int, Int, Int, Bool) -> Void = { which, pixels, x, y, w, h, planeW, planeH, bt601 in
        guard Overlay.planes.indices.contains(which), w > 0, h > 0, let b = typedArrayBytes(pixels), b.count >= w * h * 4, let at = b.bindMemory(to: UInt8.self).baseAddress else { return }
        Overlay.planes[which].update(at, x: x, y: y, w: w, h: h, planeW: planeW, planeH: planeH, bt601: bt601)
    }
    let argb: @convention(block) (Int, JSValue, Int, Int, Int, Int, Int, Int, Int) -> Any? = { which, plane, x, y, w, h, planeW, planeH, brightOver in
        let c = JSContext.current()!.jsGlobalContextRef
        guard Overlay.planes.indices.contains(which), let o = plane.jsValueRef, let at = JSObjectGetArrayBufferBytesPtr(c, o, nil),
              JSObjectGetArrayBufferByteLength(c, o, nil) >= 64 + 1920 * 1080 * 4 else { return nil }
        guard let counted = Overlay.planes[which].updateArgb(at, x: x, y: y, w: w, h: h, planeW: planeW, planeH: planeH, brightOver: brightOver) else { return nil }
        return [counted.opaque, counted.bright]
    }
    let hide: @convention(block) (Int) -> Void = { which in if Overlay.planes.indices.contains(which) { Overlay.planes[which].hide() } }
    set("overlayRect", rect)
    set("overlayArgb", argb)
    set("overlayHide", hide)
    let colours: @convention(block) (JSValue, JSValue, JSValue, Double, JSValue) -> Void = { nits, matrix, scale, steps, encode in
        func floats(_ v: JSValue) -> [Float] { typedArrayBytes(v).map { Array($0.bindMemory(to: Float.self)) } ?? [] }
        let codes = typedArrayBytes(encode).map { Array($0.bindMemory(to: UInt8.self)) } ?? []
        Overlay.colours = OverlayColours(nits: floats(nits), matrix: floats(matrix), scale: floats(scale), steps: Float(steps), encode: codes)
    }
    let plain: @convention(block) () -> Void = { Overlay.colours = nil }
    set("overlayColours", colours)
    set("overlayPlain", plain)

    // `StillNatives` in js/engine-parts.ts
    let stillDecode: @convention(block) (JSValue) -> Any = { file in
        guard let b = typedArrayBytes(file), let made = StillOut.shared.decode(Data(b)) else { return NSNull() }
        return [made.id, made.width, made.height]
    }
    let stillFree: @convention(block) (Int) -> Void = { StillOut.shared.free($0) }
    let stillShow: @convention(block) (Int, Double, Double, Double, Double) -> Void = { id, x, y, w, h in StillOut.shared.show(id, in: CGRect(x: x, y: y, width: w, height: h)) }
    let stillHide: @convention(block) () -> Void = { StillOut.shared.hide() }
    let videoPlace: @convention(block) (Double, Double, Double, Double) -> Void = { x, y, w, h in VideoOut.shared.setArea(CGRect(x: x, y: y, width: w, height: h)) }
    let videoWhole: @convention(block) () -> Void = { VideoOut.shared.setArea(nil) }
    set("stillDecode", stillDecode)
    set("stillFree", stillFree)
    set("stillShow", stillShow)
    set("stillHide", stillHide)
    set("videoPlace", videoPlace)
    set("videoWhole", videoWhole)

    let push: @convention(block) (JSValue, Int, Int, Int, Int) -> Double = { ring, at, available, capacity, frames in
        guard let b = typedArrayBytes(ring), capacity > 0, b.count >= capacity * AudioOut.shared.channelsOfRing * 4, at >= 0, at < capacity, available >= 0, available <= frames,
              frames > 0, frames <= 96_000, let samples = b.bindMemory(to: Float.self).baseAddress else { return 0 }
        return Double(AudioOut.shared.pushRing(samples, at: at, available: min(available, capacity), capacity: capacity, frames: frames))
    }
    let played: @convention(block) () -> Double = { AudioOut.shared.played() }
    let latency: @convention(block) () -> Double = { AudioOut.shared.latency() }
    set("audioPushRing", push)
    set("audioPlayed", played)
    set("audioLatency", latency)
    let route: @convention(block) () -> [String: Any] = { AudioRoute.forScript() }
    set("audioRoute", route)
    let configure: @convention(block) (Int, JSValue) -> Void = { channels, fold in
        // a fold that is not there is `null`, which has no bytes to ask for
        let gains = fold.isObject ? typedArrayBytes(fold).map { Array($0.bindMemory(to: Double.self)) } : nil
        AudioOut.shared.configure(ringChannels: channels, fold: gains)
    }
    set("audioOutputConfigure", configure)
    let release: @convention(block) () -> Void = { AudioOut.shared.release() }
    set("audioOutputRelease", release)

    // `AudioNatives` in js/native-audio.ts
    AudioDecoders.shared.install(ctx)
    // `KernelNatives` in js/native-kernels.ts
    AudioKernelNatives.install(ctx)
}
