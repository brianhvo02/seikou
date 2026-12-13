// SPDX-License-Identifier: LGPL-3.0-or-later
// A throwaway step: H.264 access units from Seikou's engine (Annex B, with their times on the playlist) go to the
// system's hardware decoder through AVSampleBufferDisplayLayer, which shows each picture at its time on a timebase
// kept on the engine's clock.
import AVFoundation
import AVKit
import SwiftUI
import UIKit

final class VideoOut {
    static let shared = VideoOut()
    let layer = AVSampleBufferDisplayLayer()
    private var timebase: CMTimebase?
    private var format: CMVideoFormatDescription?
    private var sps: [UInt8] = []
    private var pps: [UInt8] = []
    private var gop: [CMSampleBuffer] = []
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
        guard !rateAsked else { return }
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

    func flush() { layer.flush(); gop.removeAll(); firstTimes.removeAll(); rateAsked = false }

    /** Back on screen: the layer has dropped what it held, so it gets the pictures since the last key picture again. */
    func resume() {
        layer.flush()
        for sb in gop { layer.enqueue(sb) }
    }

    func status() -> String {
        let s = layer.status == .failed ? "FAILED \(layer.error?.localizedDescription ?? "?")" : layer.status == .rendering ? "rendering" : "idle"
        return "\(String(format: "%.3f", rate)) pictures a second; decoder \(s), \(enqueued) queued, \(refused) refused, \(resyncs) clock corrections, \(slews) frames spent catching up"
    }

    /** One access unit: its parameter sets make the format, the rest goes on as length-prefixed NAL units. */
    func decode(_ p: UnsafePointer<UInt8>, _ n: Int, ptsUs: Double, key: Bool) {
        var out = [UInt8](); out.reserveCapacity(n + 64)
        var newSps: [UInt8]? = nil; var newPps: [UInt8]? = nil
        var start = -1; var i = 0
        func unit(_ from: Int, _ to: Int) {
            var end = to; while end > from && p[end - 1] == 0 { end -= 1 }
            guard end > from else { return }
            let type = p[from] & 0x1f
            if type == 7 { newSps = Array(UnsafeBufferPointer(start: p + from, count: end - from)); return }
            if type == 8 { if newPps == nil { newPps = Array(UnsafeBufferPointer(start: p + from, count: end - from)) }; return }
            if type == 9 || type == 12 { return } // delimiters and filler
            let len = UInt32(end - from)
            out.append(UInt8(len >> 24)); out.append(UInt8((len >> 16) & 0xff)); out.append(UInt8((len >> 8) & 0xff)); out.append(UInt8(len & 0xff))
            out.append(contentsOf: UnsafeBufferPointer(start: p + from, count: end - from))
        }
        while i + 2 < n {
            if p[i] == 0 && p[i + 1] == 0 && p[i + 2] == 1 { if start >= 0 { unit(start, i) }; i += 3; start = i } else { i += 1 }
        }
        if start >= 0 && start < n { unit(start, n) }
        if let s = newSps, let q = newPps, s != sps || q != pps || format == nil {
            sps = s; pps = q
            var f: CMVideoFormatDescription?
            s.withUnsafeBufferPointer { sp in q.withUnsafeBufferPointer { pp in
                let sets: [UnsafePointer<UInt8>] = [sp.baseAddress!, pp.baseAddress!]
                let sizes = [s.count, q.count]
                CMVideoFormatDescriptionCreateFromH264ParameterSets(allocator: kCFAllocatorDefault, parameterSetCount: 2, parameterSetPointers: sets, parameterSetSizes: sizes, nalUnitHeaderLength: 4, formatDescriptionOut: &f)
            } }
            format = f
            firstTimes.removeAll(); rateAsked = false
        }
        guard let fmt = format, !out.isEmpty else { refused += 1; return }
        var block: CMBlockBuffer?
        guard CMBlockBufferCreateWithMemoryBlock(allocator: kCFAllocatorDefault, memoryBlock: nil, blockLength: out.count, blockAllocator: kCFAllocatorDefault, customBlockSource: nil, offsetToData: 0, dataLength: out.count, flags: kCMBlockBufferAssureMemoryNowFlag, blockBufferOut: &block) == noErr, let bb = block else { refused += 1; return }
        out.withUnsafeBytes { _ = CMBlockBufferReplaceDataBytes(with: $0.baseAddress!, blockBuffer: bb, offsetIntoDestination: 0, dataLength: out.count) }
        var timing = CMSampleTimingInfo(duration: .invalid, presentationTimeStamp: CMTime(value: CMTimeValue(ptsUs), timescale: 1_000_000), decodeTimeStamp: .invalid)
        var size = out.count
        var sample: CMSampleBuffer?
        guard CMSampleBufferCreateReady(allocator: kCFAllocatorDefault, dataBuffer: bb, formatDescription: fmt, sampleCount: 1, sampleTimingEntryCount: 1, sampleTimingArray: &timing, sampleSizeEntryCount: 1, sampleSizeArray: &size, sampleBufferOut: &sample) == noErr, let sb = sample else { refused += 1; return }
        if !key, let atts = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: true), CFArrayGetCount(atts) > 0 {
            let dict = unsafeBitCast(CFArrayGetValueAtIndex(atts, 0), to: CFMutableDictionary.self)
            CFDictionarySetValue(dict, Unmanaged.passUnretained(kCMSampleAttachmentKey_NotSync).toOpaque(), Unmanaged.passUnretained(kCFBooleanTrue).toOpaque())
        }
        if layer.status == .failed { layer.flush() }
        askRate(ptsUs, fmt)
        if key { gop.removeAll() }
        if gop.count < 600 { gop.append(sb) }
        layer.enqueue(sb)
        enqueued += 1
    }
}

final class VideoUIView: UIView {
    override var canBecomeFocused: Bool { true }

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

    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        var rest = Set<UIPress>()
        for p in presses {
            switch p.type {
            case .upArrow: Keys.shared.push("up")
            case .downArrow: Keys.shared.push("down")
            case .leftArrow: Keys.shared.push("left")
            case .rightArrow: Keys.shared.push("right")
            case .select: Keys.shared.push("ok")
            case .playPause: Keys.shared.push("playpause")
            case .menu where Keys.shared.menuUp: Keys.shared.push("back") // closes the disc's menu; with none up, the system leaves the app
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
