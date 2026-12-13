// SPDX-License-Identifier: LGPL-3.0-or-later
import AVFoundation
import VideoToolbox

/**
 * The app's own use of the hardware decoder (the default; `--layer-decode` leaves decoding to the layer): pictures are decoded as soon as they arrive, well ahead of their
 * time, put back into display order and handed to the display layer as finished pictures. The layer on its own
 * decodes only just ahead of the clock, and a 4K stream's heavy pictures then come late and are dropped.
 */
final class OwnDecoder {
    private var session: VTDecompressionSession?
    private var format: CMVideoFormatDescription?
    private let lock = NSLock()
    /** Decoded pictures waiting for the ones that are shown before them. */
    private var waiting: [(pts: Double, sb: CMSampleBuffer)] = []
    private var started: [Double: Double] = [:]
    private var generation = 0
    private(set) var decoded = 0, failed = 0, worstMs = 0.0, sumMs = 0.0, inFlight = 0, worstInFlight = 0
    /** Pictures kept back so that a later one with an earlier time can still pass them. */
    private let reorder = 6
    weak var layer: AVSampleBufferDisplayLayer?

    func submit(_ sb: CMSampleBuffer, _ fmt: CMVideoFormatDescription, ptsUs: Double) {
        if session == nil || format == nil || !CMFormatDescriptionEqual(format!, otherFormatDescription: fmt) {
            drain(); if let s = session { VTDecompressionSessionInvalidate(s) }
            session = nil; format = fmt
            let attrs: [CFString: Any] = [kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary]
            VTDecompressionSessionCreate(allocator: kCFAllocatorDefault, formatDescription: fmt, decoderSpecification: nil, imageBufferAttributes: attrs as CFDictionary, outputCallback: nil, decompressionSessionOut: &session)
        }
        guard let vt = session else { failed += 1; return }
        lock.lock(); started[ptsUs] = CACurrentMediaTime(); inFlight += 1; worstInFlight = max(worstInFlight, inFlight); let gen = generation; lock.unlock()
        let status = VTDecompressionSessionDecodeFrame(vt, sampleBuffer: sb, flags: [._EnableAsynchronousDecompression], infoFlagsOut: nil) { [weak self] st, _, image, pts, _ in
            self?.arrived(st, image, pts, ptsUs, gen)
        }
        if status != noErr { lock.lock(); failed += 1; inFlight -= 1; started[ptsUs] = nil; lock.unlock() }
    }

    private func arrived(_ st: OSStatus, _ image: CVImageBuffer?, _ pts: CMTime, _ ptsUs: Double, _ gen: Int) {
        lock.lock(); defer { lock.unlock() }
        inFlight -= 1
        if let t = started.removeValue(forKey: ptsUs) { let ms = (CACurrentMediaTime() - t) * 1000; worstMs = max(worstMs, ms); sumMs += ms }
        guard gen == generation else { return }
        guard st == noErr, let image = image else { failed += 1; return }
        var f: CMVideoFormatDescription?
        CMVideoFormatDescriptionCreateForImageBuffer(allocator: kCFAllocatorDefault, imageBuffer: image, formatDescriptionOut: &f)
        var timing = CMSampleTimingInfo(duration: .invalid, presentationTimeStamp: pts, decodeTimeStamp: .invalid)
        var out: CMSampleBuffer?
        guard let fd = f, CMSampleBufferCreateReadyWithImageBuffer(allocator: kCFAllocatorDefault, imageBuffer: image, formatDescription: fd, sampleTiming: &timing, sampleBufferOut: &out) == noErr, let sb = out else { failed += 1; return }
        decoded += 1
        let at = waiting.firstIndex { $0.pts > ptsUs } ?? waiting.count
        waiting.insert((ptsUs, sb), at: at)
        while waiting.count > reorder { layer?.enqueue(waiting.removeFirst().sb) }
    }

    /** Everything decoded so far goes on to the layer (the end of a stream, or before a new format). */
    func drain() {
        if let s = session { VTDecompressionSessionWaitForAsynchronousFrames(s) }
        lock.lock(); for w in waiting { layer?.enqueue(w.sb) }; waiting.removeAll(); lock.unlock()
    }

    /** A seek or a new playlist: what is still inside the decoder is not shown. */
    func flush() {
        lock.lock(); generation += 1; waiting.removeAll(); started.removeAll(); lock.unlock()
        if let s = session { VTDecompressionSessionWaitForAsynchronousFrames(s) }
    }

    /** After time off screen: the old session is gone, and the next picture makes a new one. */
    func restart() {
        flush()
        if let s = session { VTDecompressionSessionInvalidate(s) }
        session = nil
    }

    func status() -> String {
        lock.lock(); defer { worstMs = 0; worstInFlight = 0; lock.unlock() }
        return "own decoder: \(decoded) decoded, \(failed) failed, \(decoded > 0 ? String(format: "%.0f", sumMs / Double(decoded)) : "-") ms a picture (worst \(String(format: "%.0f", worstMs)) ms), up to \(worstInFlight) inside"
    }
}
