// SPDX-License-Identifier: LGPL-3.0-or-later
// A throwaway step: H.264 access units from Seikou's engine (Annex B, with their times on the playlist) go to the
// system's hardware decoder through AVSampleBufferDisplayLayer, which shows each picture at its time on a timebase
// kept on the engine's clock.
import AVFoundation
import AVKit
import VideoToolbox
import SwiftUI
import UIKit

final class VideoOut {
    static let shared = VideoOut()
    let layer = AVSampleBufferDisplayLayer()
    private var timebase: CMTimebase?
    private var format: CMVideoFormatDescription?
    private var params: [[UInt8]] = []
    private(set) var about = ""
    private var gop: [CMSampleBuffer] = []
    private var lastPts = 0.0
    private var lastDts = 0.0
    private var parked = false
    private let own = !ProcessInfo.processInfo.arguments.contains("--layer-decode")
    private let decoder = OwnDecoder()
    private var probed = false
    /** Set on the main thread when the television finished changing mode; read where pictures are queued. */
    var refeed = false
    private var watching = false
    private(set) var probeResult = "not probed"

    /** A diagnostic: the stream's first key picture through a decoder of its own, to learn what the display layer does not say. */
    private func probe(_ sb: CMSampleBuffer, _ fmt: CMVideoFormatDescription) {
        var session: VTDecompressionSession?
        let made = VTDecompressionSessionCreate(allocator: kCFAllocatorDefault, formatDescription: fmt, decoderSpecification: nil, imageBufferAttributes: nil, outputCallback: nil, decompressionSessionOut: &session)
        guard made == noErr, let vt = session else { probeResult = "no decoder for this format (\(made))"; return }
        var result = "no picture came out"
        let status = VTDecompressionSessionDecodeFrame(vt, sampleBuffer: sb, flags: [], infoFlagsOut: nil) { st, _, image, _, _ in
            if let image = image { result = "decoded \(CVPixelBufferGetWidth(image))x\(CVPixelBufferGetHeight(image)), pixel format \(CVPixelBufferGetPixelFormatType(image))" } else { result = "decode failed (\(st))" }
        }
        VTDecompressionSessionWaitForAsynchronousFrames(vt)
        VTDecompressionSessionInvalidate(vt)
        probeResult = status == noErr ? result : "decode refused (\(status))"
    }
    private var reflushes = 0
    var switches = 0
    /** Times of the first pictures since the stream started or changed, for its frame rate. */
    private var firstTimes: [Double] = []
    private var rateAsked = false
    private(set) var rate = 0.0
    weak var view: UIView?

    /**
     * Asks the television for the stream's own frame rate once thirty pictures have shown what it is (the viewer's
     * Match Frame Rate setting decides whether it follows): 24 pictures a second on a 60 Hz output are shown for three
     * refreshes and two in turn, which is seen as judder on a pan.
     */
    private func askRate(_ ptsUs: Double, _ fmt: CMVideoFormatDescription) {
        guard !rateAsked, !ProcessInfo.processInfo.arguments.contains("--no-match") else { return }
        firstTimes.append(ptsUs)
        guard firstTimes.count >= 30 else { return }
        rateAsked = true
        let t = firstTimes.sorted()
        let steps = zip(t.dropFirst(), t).map { $0 - $1 }.filter { $0 > 0 }.sorted()
        guard !steps.isEmpty else { return }
        let fps = 1_000_000 / steps[steps.count / 2]
        rate = fps
        DispatchQueue.main.async { [weak self] in
            guard let w = self?.view?.window, w.responds(to: NSSelectorFromString("avDisplayManager")) else { return }
            if let me = self, !me.watching {
                me.watching = true
                NotificationCenter.default.addObserver(forName: .AVDisplayManagerModeSwitchEnd, object: w.avDisplayManager, queue: .main) { _ in VideoOut.shared.refeed = true; VideoOut.shared.switches += 1 }
            }
            w.avDisplayManager.preferredDisplayCriteria = AVDisplayCriteria(refreshRate: Float(fps), formatDescription: fmt)
        }
    }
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
        if own { decoder.flush() }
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
    func drain() { if own { decoder.drain() } }

    /** Back on screen: the layer has dropped what it held, so it gets the pictures since the last key picture again. */
    func resume() {
        layer.flush()
        guard own else { for sb in gop { layer.enqueue(sb) }; return }
        // the system took the hardware decoder away while the app was off screen: a new one decodes the pictures
        // since the last key picture again, so the picture held on screen is there before play is pressed
        decoder.restart()
        if let fmt = format { for sb in gop { decoder.submit(sb, fmt, ptsUs: CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sb)) * 1e6) } }
        decoder.drain()
    }

    private var metrics = "no picture counts yet"
    func status() -> String {
        // what the layer itself counts: pictures it took, dropped and found corrupt
        layer.sampleBufferRenderer.loadVideoPerformanceMetrics { [weak self] m in
            guard let m = m else { return }
            self?.metrics = "layer took \(m.totalNumberOfFrames) pictures, dropped \(m.numberOfDroppedFrames), corrupt \(m.numberOfCorruptedFrames), delay \(String(format: "%.0f", m.totalAccumulatedFrameDelay * 1000)) ms in all"
        }
        let s = layer.error != nil ? "FAILED \(layer.error?.localizedDescription ?? "?")" : layer.status == .rendering ? "rendering" : "idle"
        let tb = timebase.map { String(format: "picture clock %.1f s at rate %.2f", CMTimeGetSeconds(CMTimebaseGetTime($0)), CMTimebaseGetRate($0)) } ?? "no picture clock"
        let more = "\(own ? decoder.status() + "; " : "")\(metrics); screen \(UIScreen.main.maximumFramesPerSecond) Hz; probe: \(probeResult); \(tb), last picture \(String(format: "%.1f", lastPts / 1e6)) s, \(layer.isReadyForMoreMediaData ? "wants more" : "full"), \(switches) mode changes, \(reflushes) re-feeds; "
        return more + "\(about), \(String(format: "%.3f", rate)) pictures a second; decoder \(s), \(enqueued) queued, \(refused) refused, \(resyncs) clock corrections, \(slews) frames spent catching up"
    }

    /** One access unit: its parameter sets make the format, the rest goes on as length-prefixed NAL units. */
    func decode(_ p: UnsafePointer<UInt8>, _ n: Int, ptsUs: Double, key: Bool, hevc: Bool = false) {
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
                probed = false; about = "\(got.count) parameter sets, \(hevc ? "HEVC" : "H.264") \(d.width)x\(d.height) transfer \(tf)"
            } else { about = "no format from the parameter sets" }
        }
        guard let fmt = format, !out.isEmpty else { refused += 1; return }
        var block: CMBlockBuffer?
        guard CMBlockBufferCreateWithMemoryBlock(allocator: kCFAllocatorDefault, memoryBlock: nil, blockLength: out.count, blockAllocator: kCFAllocatorDefault, customBlockSource: nil, offsetToData: 0, dataLength: out.count, flags: kCMBlockBufferAssureMemoryNowFlag, blockBufferOut: &block) == noErr, let bb = block else { refused += 1; return }
        out.withUnsafeBytes { _ = CMBlockBufferReplaceDataBytes(with: $0.baseAddress!, blockBuffer: bb, offsetIntoDestination: 0, dataLength: out.count) }
        // a decode time for each picture, evenly spaced in the order they arrive and never after its own display time
        // (the stream's own decode times do not reach here); --no-dts leaves them out
        let dur = rate > 0 ? 1_000_000 / rate : 41_708
        if key && (lastDts == 0 || abs(ptsUs - lastDts) > 2_000_000) { lastDts = ptsUs - 4 * dur } else { lastDts = min(ptsUs, lastDts + dur) }
        let useDts = !ProcessInfo.processInfo.arguments.contains("--no-dts")
        var timing = CMSampleTimingInfo(duration: useDts ? CMTime(value: CMTimeValue(dur), timescale: 1_000_000) : .invalid, presentationTimeStamp: CMTime(value: CMTimeValue(ptsUs), timescale: 1_000_000), decodeTimeStamp: useDts ? CMTime(value: CMTimeValue(lastDts), timescale: 1_000_000) : .invalid)
        var size = out.count
        var sample: CMSampleBuffer?
        guard CMSampleBufferCreateReady(allocator: kCFAllocatorDefault, dataBuffer: bb, formatDescription: fmt, sampleCount: 1, sampleTimingEntryCount: 1, sampleTimingArray: &timing, sampleSizeEntryCount: 1, sampleSizeArray: &size, sampleBufferOut: &sample) == noErr, let sb = sample else { refused += 1; return }
        if !key, let atts = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: true), CFArrayGetCount(atts) > 0 {
            let dict = unsafeBitCast(CFArrayGetValueAtIndex(atts, 0), to: CFMutableDictionary.self)
            CFDictionarySetValue(dict, Unmanaged.passUnretained(kCMSampleAttachmentKey_NotSync).toOpaque(), Unmanaged.passUnretained(kCFBooleanTrue).toOpaque())
        }
        if layer.status == .failed { layer.flush() }
        askRate(ptsUs, fmt)
        if key && !probed { probed = true; probe(sb, fmt) }
        lastPts = ptsUs
        if parked, let tb = timebase { parked = false; CMTimebaseSetRate(tb, rate: 0); CMTimebaseSetTime(tb, time: CMTime(value: CMTimeValue(ptsUs), timescale: 1_000_000)) }
        if own {
            if key { gop.removeAll() }
            if gop.count < 600 { gop.append(sb) }
            enqueued += 1; decoder.layer = layer; decoder.submit(sb, fmt, ptsUs: ptsUs); return
        }
        // after a change of display mode or time away the layer refuses pictures until it is flushed
        // after a change of display mode or time away the layer shows nothing more until it is flushed and given the
        // pictures since the last key picture again; it does not always say so, so the end of a mode change asks too
        if layer.requiresFlushToResumeDecoding || layer.status == .failed || refeed {
            refeed = false; reflushes += 1; layer.flush()
            if !key { for g in gop { layer.enqueue(g) } }
        }
        if key { gop.removeAll() }
        if gop.count < 600 { gop.append(sb) }
        layer.enqueue(sb)
        enqueued += 1
    }
}

final class VideoUIView: UIView {
    override var canBecomeFocused: Bool { true }

    private var swipes = false
    override func didMoveToWindow() {
        super.didMoveToWindow()
        guard !swipes, window != nil else { return }
        swipes = true
        // a swipe on the remote's touch surface, or on the phone's remote, is a move like an arrow press
        for (dir, key) in [(UISwipeGestureRecognizer.Direction.up, "up"), (.down, "down"), (.left, "left"), (.right, "right")] {
            let g = UISwipeGestureRecognizer(target: self, action: #selector(swiped(_:)))
            g.direction = dir
            g.name = key
            addGestureRecognizer(g)
        }
    }
    @objc private func swiped(_ g: UISwipeGestureRecognizer) {
        guard let k = g.name else { return }
        if SyncPanel.shared.open { if k == "left" { SyncPanel.shared.step(-1) } else if k == "right" { SyncPanel.shared.step(1) }; return }
        Keys.shared.push(k)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let l = VideoOut.shared.layer
        VideoOut.shared.view = self
        if l.superlayer !== layer { layer.addSublayer(l); for o in Overlay.planes { layer.addSublayer(o.layer) } }
        CATransaction.begin(); CATransaction.setDisableActions(true)
        l.frame = bounds
        // the planes cover the 16:9 picture
        let w = min(bounds.width, bounds.height * 16 / 9), h = w * 9 / 16
        for o in Overlay.planes { o.layer.frame = CGRect(x: (bounds.width - w) / 2, y: (bounds.height - h) / 2, width: w, height: h) }
        CATransaction.commit()
    }

    private var playPauseDown = 0.0
    override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        var rest = Set<UIPress>()
        for p in presses {
            if p.type == .playPause {
                // a short press plays or pauses; held for a moment it opens the audio sync bar
                if CACurrentMediaTime() - playPauseDown >= 0.6 { SyncPanel.shared.toggle() } else if !SyncPanel.shared.open { Keys.shared.push("playpause") } else { SyncPanel.shared.close() }
            } else { rest.insert(p) }
        }
        if !rest.isEmpty { super.pressesEnded(rest, with: event) }
    }
    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        var rest = Set<UIPress>()
        if SyncPanel.shared.open {
            // while the audio sync bar is up, left and right move it and every other button closes it
            for p in presses {
                switch p.type {
                case .leftArrow: SyncPanel.shared.step(-1)
                case .rightArrow: SyncPanel.shared.step(1)
                case .playPause: playPauseDown = CACurrentMediaTime()
                case .upArrow, .downArrow: break
                default: SyncPanel.shared.close()
                }
            }
            return
        }
        for p in presses {
            switch p.type {
            case .upArrow: Keys.shared.push("up")
            case .downArrow: Keys.shared.push("down")
            case .leftArrow: Keys.shared.push("left")
            case .rightArrow: Keys.shared.push("right")
            case .select: Keys.shared.push("ok")
            case .playPause: playPauseDown = CACurrentMediaTime()
            // back closes the pop-up menu the viewer opened; at any other time it ends the disc (handled here, not by a
            // SwiftUI exit command, which took the arrows away from this view)
            case .menu: if Keys.shared.popupUp { Keys.shared.push("back") } else { Front.shared.push("close") }
            default: rest.insert(p)
            }
        }
        if !rest.isEmpty { super.pressesBegan(rest, with: event) }
    }
}

struct VideoView: UIViewRepresentable {
    func makeUIView(context: Context) -> VideoUIView { let v = VideoUIView(); v.backgroundColor = .black; return v }
    func updateUIView(_ uiView: VideoUIView, context: Context) {}
}
