// SPDX-License-Identifier: LGPL-3.0-or-later
// The picture: H.264 and HEVC access units from the engine (Annex B, with their times on the playlist) go through the
// system's hardware decoder (Decoder.swift) to an AVSampleBufferDisplayLayer, which shows each picture at its time on a
// timebase kept on the engine's clock.
import AVFoundation
import AVKit
import VideoToolbox
import UIKit

/** What a window's television is asked to show: the system's display manager, or a test's stand-in. */
protocol DisplayModes: AnyObject {
    var preferredDisplayCriteria: AVDisplayCriteria? { get set }
}

extension AVDisplayManager: DisplayModes {}

final class VideoOut {
    static let shared = VideoOut()
    let layer = AVSampleBufferDisplayLayer()
    private var timebase: CMTimebase?
    private var format: CMVideoFormatDescription?
    private var params: [[UInt8]] = []
    private(set) var about = ""
    /**
     * The units since the last key picture, and before it from the one that a picture still awaited needs. Of units that
     * are kept, those since the entry before the one needed (`forgetUnits`).
     */
    private var gop: [(sample: CMSampleBuffer, us: Double, entry: Bool, keep: Bool)] = []
    private var lastPts = 0.0
    private var lastDts = 0.0
    private var parked = false
    private let decoder = OwnDecoder()
    /** Where the pictures of units decoded with `keep` go. */
    var kept: KeptPictures? { didSet { decoder.kept = kept } }
    /** What makes the pictures of an interlaced stream, from the first such stream on. */
    var deinterlace: Deinterlace? { didSet { kept = deinterlace?.kept } }
    private var watching = false
    var switches = 0
    /** Times of the first pictures since the stream started or changed, for its frame rate. */
    private var firstTimes: [Double] = []
    private var rateAsked = false
    /** How often the units of a stream that is shown come, in pictures a second. */
    private(set) var rate = 0.0
    /** The rate the television was asked for last. */
    private(set) var modeAsked = 0.0
    weak var view: UIView?

    /**
     * Asks the television for the stream's own frame rate once thirty pictures have shown what it is (the viewer's
     * Match Frame Rate setting decides whether it follows): 24 pictures a second on a 60 Hz output are shown for three
     * refreshes and two in turn, which is seen as judder on a pan.
     */
    private func askRate(_ ptsUs: Double, _ fmt: CMVideoFormatDescription) {
        guard !rateAsked else { return }
        firstTimes.append(ptsUs)
        guard firstTimes.count >= 30 else { return }
        rateAsked = true
        let t = firstTimes.sorted()
        let steps = zip(t.dropFirst(), t).map { $0 - $1 }.filter { $0 > 0 }.sorted()
        guard !steps.isEmpty else { return }
        let fps = 1_000_000 / steps[steps.count / 2]
        rate = fps
        askMode(fps, fmt)
    }

    /**
     * Asks the television for `fps` pictures a second, with the format of the picture shown last by the deinterlacer.
     * The times of units say nothing more until the next stream or format.
     */
    func ask(rate fps: Double) {
        rateAsked = true
        guard fps.isFinite, fps > 0, let fmt = deinterlace?.shownFormat ?? format else { return }
        askMode(fps, fmt)
    }

    private func askMode(_ fps: Double, _ fmt: CMVideoFormatDescription) {
        modeAsked = fps
        DispatchQueue.main.async { [weak self] in
            guard let me = self, let w = me.view?.window, let modes = me.displayModes(w) else { return }
            if !me.watching, let manager = modes as? AVDisplayManager {
                me.watching = true
                NotificationCenter.default.addObserver(forName: .AVDisplayManagerModeSwitchEnd, object: manager, queue: .main) { _ in VideoOut.shared.switches += 1 }
            }
            modes.preferredDisplayCriteria = AVDisplayCriteria(refreshRate: Float(fps), formatDescription: fmt)
        }
    }

    /** The display manager of a window, where it has one. */
    var displayModes: (UIWindow) -> DisplayModes? = { $0.responds(to: NSSelectorFromString("avDisplayManager")) ? $0.avDisplayManager : nil }

    /** The player has left `window`: its television goes back to the mode it had before a film asked for another. */
    func giveBackMode(of window: UIWindow) { displayModes(window)?.preferredDisplayCriteria = nil }

    private(set) var enqueued = 0
    private(set) var refused = 0
    private(set) var resyncs = 0
    private(set) var slews = 0
    private var average = 0.0
    private var catching = 0.0

    init() {
        layer.videoGravity = .resizeAspect
        _ = AVPlayerViewController.self // loads AVKit, whose category gives a window its display manager
        var tb: CMTimebase?
        CMTimebaseCreateWithSourceClock(allocator: kCFAllocatorDefault, sourceClock: CMClockGetHostTimeClock(), timebaseOut: &tb)
        timebase = tb
        layer.controlTimebase = tb
    }

    /** The picture clock's time, and whether it runs. */
    var pictureClock: (us: Double, running: Bool) {
        guard let tb = timebase else { return (0, false) }
        return (CMTimeGetSeconds(CMTimebaseGetTime(tb)) * 1e6, CMTimebaseGetRate(tb) != 0)
    }

    /** The engine's clock: the timebase follows it, corrected when it has drifted or stopped. */
    func clock(us: Double, playing: Bool) {
        guard let tb = timebase else { return }
        let want = CMTime(value: CMTimeValue(us), timescale: 1_000_000)
        // The timebase runs by itself on the host clock, which is what keeps the pictures evenly spaced. The engine's
        // clock arrives in uneven steps (the sound is handed over in blocks), so only its average is followed: a
        // large difference is a seek or a start and jumps; a lasting small one is closed at a 2% different speed.
        let behind = CMTimeGetSeconds(CMTimeSubtract(want, CMTimebaseGetTime(tb)))
        var rate: Float64 = playing ? 1 : 0
        if abs(behind) > 0.25 || !playing {
            if abs(behind) > 0.25 { resyncs += 1 }
            CMTimebaseSetTime(tb, time: want)
            average = 0; catching = 0
        } else {
            average = average * 0.97 + behind * 0.03
            if catching == 0, abs(average) > 0.025 { catching = average > 0 ? 1 : -1 }
            if catching != 0, average * catching < 0.004 { catching = 0 }
            if catching != 0 { rate = 1 + 0.02 * catching; slews += 1 }
        }
        if CMTimebaseGetRate(tb) != rate { CMTimebaseSetRate(tb, rate: rate) }
    }

    func flush() {
        decoder.flush()
        // before the layer, so that nothing it still draws gets there afterwards; and the whole of it, as a bind woken by
        // the kept pictures' reset alone would tell of a failure
        if let deinterlace { deinterlace.reset() } else { kept?.reset() }
        layer.flush(); gop.removeAll(); firstTimes.removeAll(); rateAsked = false
        // until the engine's clock reaches the new stream, the picture clock waits at its first picture, so that the
        // pictures decoded meanwhile are not late (a late picture is dropped)
        parked = true
        if let tb = timebase { CMTimebaseSetRate(tb, rate: 0) }
    }

    /** A disc ends: the picture on screen goes too, so the next disc does not start on the last one's frame. */
    func clear() {
        flush()
        layer.flushAndRemoveImage()
    }

    /** The end of a stream, or a still: every picture decoded goes to the screen (the reordering holds a few back). */
    func drain() { decoder.drain() }

    /** Back on screen: the layer has dropped what it held, so it gets the pictures since the last key picture again. */
    func resume() {
        layer.flush()
        // the system took the hardware decoder away while the app was off screen: a new one decodes the pictures
        // since the last key picture again, so the picture held on screen is there before play is pressed
        decoder.restart()
        if let fmt = format {
            for unit in gop {
                // of the pictures that are kept, only those lost with the old decoder are wanted again
                let route: PictureRoute = !unit.keep ? .show : kept?.awaits(unit.us) == true ? .keep : .discard
                decoder.submit(unit.sample, CMSampleBufferGetFormatDescription(unit.sample) ?? fmt, ptsUs: unit.us, route: route)
            }
        }
        decoder.drain()
        // of a stream no longer kept, the pictures made before that are long past
        if gop.last?.keep == true { deinterlace?.showAgain() }
    }

    private var metrics = "no picture counts yet"
    func status() -> String {
        // what the layer itself counts: pictures it took, dropped and found corrupt
        if #available(tvOS 17.4, *) {
            layer.sampleBufferRenderer.loadVideoPerformanceMetrics { [weak self] m in
                guard let m = m else { return }
                self?.metrics = "layer took \(m.totalNumberOfFrames) pictures, dropped \(m.numberOfDroppedFrames), corrupt \(m.numberOfCorruptedFrames), delay \(String(format: "%.0f", m.totalAccumulatedFrameDelay * 1000)) ms in all"
            }
        }
        let s = layer.error != nil ? "FAILED \(layer.error?.localizedDescription ?? "?")" : layer.status == .rendering ? "rendering" : "idle"
        let tb = timebase.map { String(format: "picture clock %.1f s at rate %.2f", CMTimeGetSeconds(CMTimebaseGetTime($0)), CMTimebaseGetRate($0)) } ?? "no picture clock"
        let more = "\(decoder.status()); \(metrics); screen \(UIScreen.main.maximumFramesPerSecond) Hz; \(tb), last picture \(String(format: "%.1f", lastPts / 1e6)) s, \(layer.isReadyForMoreMediaData ? "wants more" : "full"), \(switches) mode changes; "
        return more + "\(about), \(String(format: "%.3f", modeAsked)) pictures a second; decoder \(s), \(enqueued) queued, \(refused) refused, \(resyncs) clock corrections, \(slews) frames spent catching up"
            + (deinterlace.map { "; \($0.status())" } ?? "") + ", \(StillOut.shared.kept) stills kept"
    }

    /** One access unit: its parameter sets make the format, the rest goes on as length-prefixed NAL units. With `keep` its picture goes to `kept`, not to the screen. */
    func decode(_ p: UnsafePointer<UInt8>, _ n: Int, ptsUs: Double, key: Bool, hevc: Bool = false, keep: Bool = false) {
        var out = [UInt8](); out.reserveCapacity(n + 64)
        // every parameter set of this unit, in order (a stream may carry several picture parameter sets); they also stay
        // in the sample, where the decoder accepts them
        var got: [[UInt8]] = []
        var kinds = Set<Int>()
        var start = -1; var i = 0
        func unit(_ from: Int, _ to: Int) {
            var end = to; while end > from && p[end - 1] == 0 { end -= 1 }
            guard end > from else { return }
            let type = hevc ? Int((p[from] >> 1) & 0x3f) : Int(p[from] & 0x1f)
            if hevc ? (type >= 32 && type <= 34) : (type == 7 || type == 8) {
                let set = Array(UnsafeBufferPointer(start: p + from, count: end - from))
                if !got.contains(set) { got.append(set); kinds.insert(type) }
            }
            if hevc ? (type == 35 || type == 38) : (type == 9 || type == 12) { return } // delimiters and filler
            let len = UInt32(end - from)
            out.append(UInt8(len >> 24)); out.append(UInt8((len >> 16) & 0xff)); out.append(UInt8((len >> 8) & 0xff)); out.append(UInt8(len & 0xff))
            out.append(contentsOf: UnsafeBufferPointer(start: p + from, count: end - from))
        }
        while i + 2 < n {
            if p[i] == 0 && p[i + 1] == 0 && p[i + 2] == 1 { if start >= 0 { unit(start, i) }; i += 3; start = i } else { i += 1 }
        }
        if start >= 0 && start < n { unit(start, n) }
        if kinds.count == (hevc ? 3 : 2), got != params || format == nil {
            params = got
            var f: CMVideoFormatDescription?
            let buffers = got.map { UnsafeMutablePointer<UInt8>.allocate(capacity: $0.count) }
            for (k, g) in got.enumerated() { buffers[k].initialize(from: g, count: g.count) }
            let ptrs = buffers.map { UnsafePointer($0) }; let sizes = got.map { $0.count }
            if hevc {
                CMVideoFormatDescriptionCreateFromHEVCParameterSets(allocator: kCFAllocatorDefault, parameterSetCount: got.count, parameterSetPointers: ptrs, parameterSetSizes: sizes, nalUnitHeaderLength: 4, extensions: nil, formatDescriptionOut: &f)
            } else {
                CMVideoFormatDescriptionCreateFromH264ParameterSets(allocator: kCFAllocatorDefault, parameterSetCount: got.count, parameterSetPointers: ptrs, parameterSetSizes: sizes, nalUnitHeaderLength: 4, formatDescriptionOut: &f)
            }
            buffers.forEach { $0.deallocate() }
            format = f
            firstTimes.removeAll(); rateAsked = false
            if let f = f {
                let d = CMVideoFormatDescriptionGetDimensions(f)
                let tf = CMFormatDescriptionGetExtension(f, extensionKey: kCMFormatDescriptionExtension_TransferFunction) as? String ?? "?"
                about = "\(got.count) parameter sets, \(hevc ? "HEVC" : "H.264") \(d.width)x\(d.height) transfer \(tf)"
            } else { about = "no format from the parameter sets" }
        }
        guard let fmt = format, !out.isEmpty else { refused += 1; return }
        var block: CMBlockBuffer?
        guard CMBlockBufferCreateWithMemoryBlock(allocator: kCFAllocatorDefault, memoryBlock: nil, blockLength: out.count, blockAllocator: kCFAllocatorDefault, customBlockSource: nil, offsetToData: 0, dataLength: out.count, flags: kCMBlockBufferAssureMemoryNowFlag, blockBufferOut: &block) == noErr, let bb = block else { refused += 1; return }
        out.withUnsafeBytes { _ = CMBlockBufferReplaceDataBytes(with: $0.baseAddress!, blockBuffer: bb, offsetIntoDestination: 0, dataLength: out.count) }
        // a decode time for each picture, evenly spaced in the order they arrive and never after its own display time
        // (the stream's own decode times do not reach here)
        let dur = rate > 0 ? 1_000_000 / rate : 41_708
        if key && (lastDts == 0 || abs(ptsUs - lastDts) > 2_000_000) { lastDts = ptsUs - 4 * dur } else { lastDts = min(ptsUs, lastDts + dur) }
        var timing = CMSampleTimingInfo(duration: CMTime(value: CMTimeValue(dur), timescale: 1_000_000), presentationTimeStamp: CMTime(value: CMTimeValue(ptsUs), timescale: 1_000_000), decodeTimeStamp: CMTime(value: CMTimeValue(lastDts), timescale: 1_000_000))
        var size = out.count
        var sample: CMSampleBuffer?
        guard CMSampleBufferCreateReady(allocator: kCFAllocatorDefault, dataBuffer: bb, formatDescription: fmt, sampleCount: 1, sampleTimingEntryCount: 1, sampleTimingArray: &timing, sampleSizeEntryCount: 1, sampleSizeArray: &size, sampleBufferOut: &sample) == noErr, let sb = sample else { refused += 1; return }
        if !key, let atts = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: true), CFArrayGetCount(atts) > 0 {
            let dict = unsafeBitCast(CFArrayGetValueAtIndex(atts, 0), to: CFMutableDictionary.self)
            CFDictionarySetValue(dict, Unmanaged.passUnretained(kCMSampleAttachmentKey_NotSync).toOpaque(), Unmanaged.passUnretained(kCFBooleanTrue).toOpaque())
        }
        if layer.status == .failed {
            layer.flush()
            // up to most of a second of pictures already made was in there
            if keep { deinterlace?.showAgain() }
        }
        // a kept unit's time says how often frames come, not the pictures made of them; the units after it, should the
        // deinterlacer stop, would ask for a rate the pictures so far did not have
        if keep { rateAsked = true } else { askRate(ptsUs, fmt) }
        lastPts = ptsUs
        if parked, let tb = timebase { parked = false; CMTimebaseSetRate(tb, rate: 0); CMTimebaseSetTime(tb, time: CMTime(value: CMTimeValue(ptsUs), timescale: 1_000_000)) }
        // the engine calls only an IDR or a sequence's first unit a key, and a disc of open groups may never send another
        let entry = key || (keep && kinds.contains(7))
        if entry { forgetUnits(before: keep) }
        if gop.count < 600 { gop.append((sb, ptsUs, entry, keep)) }
        enqueued += 1
        decoder.layer = layer
        decoder.submit(sb, fmt, ptsUs: ptsUs, route: keep ? .keep : .show)
    }

    /**
     * Decoding can begin at the unit that comes next, which is kept or shown: the units no picture needs any more go. For
     * a kept one the group before the one needed stays, as an open group's first pictures refer to it.
     */
    private func forgetUnits(before keep: Bool) {
        let awaited = gop.firstIndex { $0.keep && kept?.awaits($0.us) == true }
        let needed = awaited.map { at in gop[...at].lastIndex { $0.entry } ?? 0 } ?? gop.count
        guard keep else { return gop.removeFirst(needed) }
        // units shown before the stream was kept are another decoder's
        let from = gop.firstIndex { $0.keep } ?? gop.count
        gop.removeFirst(max(from, gop[..<needed].lastIndex { $0.entry } ?? 0))
    }

    /** Where in the 16:9 screen rectangle (0 to 1) the picture goes; nil for the whole view. On the main thread only. */
    private var area: CGRect?

    /** Where the picture goes: `area` (0 to 1) of the 16:9 screen rectangle, the picture fitted into it; nil for the whole view. */
    func setArea(_ area: CGRect?) {
        onMain { [self] in
            self.area = area
            if let view { place(in: view) }
        }
    }

    /** Puts the picture's layer, the still under it and the planes over it into `view`. On the main thread, at each layout. */
    func place(in view: UIView) {
        self.view = view
        let bounds = view.bounds
        if layer.superlayer !== view.layer {
            view.layer.addSublayer(layer)
            view.layer.insertSublayer(StillOut.shared.layer, below: layer)
            for o in Overlay.planes { view.layer.addSublayer(o.layer) }
        }
        // the planes cover the 16:9 picture, and a disc places its still and its picture in the same rectangle
        let w = min(bounds.width, bounds.height * 16 / 9), h = w * 9 / 16
        let screen = CGRect(x: (bounds.width - w) / 2, y: (bounds.height - h) / 2, width: w, height: h)
        CATransaction.begin(); CATransaction.setDisableActions(true)
        layer.frame = area.map { part($0, of: screen) } ?? bounds
        StillOut.shared.place(in: screen)
        for o in Overlay.planes { o.layer.frame = screen }
        CATransaction.commit()
    }
}
