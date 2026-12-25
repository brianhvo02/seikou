// SPDX-License-Identifier: LGPL-3.0-or-later
// A throwaway step: the stereo PCM the engine's audio ring hands out, played through AVAudioEngine. The script asks
// how many frames have been played and keeps a little over a tenth of a second queued ahead of that.
import AVFoundation

final class AudioOut {
    static let shared = AudioOut()
    private let engine = AVAudioEngine()
    private let node = AVAudioPlayerNode()
    private let format = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2)!
    private(set) var started = false
    private(set) var failure = ""

    private func start() {
        do {
            try AVAudioSession.sharedInstance().setCategory(.playback)
            try AVAudioSession.sharedInstance().setActive(true)
            engine.attach(node)
            engine.connect(node, to: engine.mainMixerNode, format: format)
            try engine.start()
            node.play()
            started = true
        } catch { failure = "\(error.localizedDescription)" }
    }

    /** Queues `frames` frames: `available` from the interleaved stereo ring at frame `at` (wrapping at `capacity`), silence after. The peak. */
    func pushRing(_ ring: UnsafePointer<Float>, at: Int, available: Int, capacity: Int, frames: Int) -> Float {
        var l = [Float](repeating: 0, count: frames), r = [Float](repeating: 0, count: frames)
        var peak: Float = 0
        var f = at
        for i in 0..<available {
            let a = ring[f * 2], b = ring[f * 2 + 1]
            l[i] = a; r[i] = b
            peak = max(peak, abs(a), abs(b))
            f += 1; if f == capacity { f = 0 }
        }
        l.withUnsafeBufferPointer { lp in r.withUnsafeBufferPointer { rp in push(lp.baseAddress!, rp.baseAddress!, frames) } }
        return peak
    }

    func push(_ l: UnsafePointer<Float>, _ r: UnsafePointer<Float>, _ n: Int) {
        if !started && failure.isEmpty { start() }
        guard started, n > 0, let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(n)), let ch = buffer.floatChannelData else { return }
        memcpy(ch[0], l, n * 4); memcpy(ch[1], r, n * 4)
        buffer.frameLength = AVAudioFrameCount(n)
        // the node's time runs on through a gap with nothing queued (the script busy for longer than the queue lasts):
        // the gap is silence, and what is queued after it plays that much later than the node's time says
        let t = nodeTime()
        if t > scheduledEnd { if scheduledEnd > 0 { gaps += t - scheduledEnd; runOuts += 1 }; scheduledEnd = t }
        scheduledEnd += Double(n)
        node.scheduleBuffer(buffer, completionHandler: nil)
    }

    /** After the app was off screen: the output starts again if the system stopped it. */
    func resume() {
        guard started else { return }
        try? AVAudioSession.sharedInstance().setActive(true)
        if !engine.isRunning { try? engine.start() }
        if !node.isPlaying { node.play() }
    }

    private var scheduledEnd = 0.0
    private var gaps = 0.0
    /** Times the queue ran out, and the silence that made, for the log. */
    private(set) var runOuts = 0
    var gapMs: Int { Int(gaps / 48) }
    private func nodeTime() -> Double {
        guard started, let t = node.lastRenderTime, t.isSampleTimeValid, let p = node.playerTime(forNodeTime: t) else { return 0 }
        return max(0, Double(p.sampleTime) * 48_000 / p.sampleRate)
    }

    /** Frames of the engine's sound the output has played so far: the node's time, less the silences in it. */
    func played() -> Double {
        let t = nodeTime()
        return max(0, min(t, scheduledEnd) - gaps)
    }

    /**
     * From a frame the player node renders to the frame being heard: the output's buffer, the latency the system
     * reports for the route (a Bluetooth headset's is far longer than the television's), and the viewer's own
     * correction (`offsetMs`, for a route that reports less than it takes).
     */
    func latency() -> Double {
        let s = AVAudioSession.sharedInstance()
        return s.outputLatency + s.ioBufferDuration + Double(offsetMs) / 1000
    }
    /** The viewer's correction, kept between launches. */
    var offsetMs: Int {
        get { UserDefaults.standard.integer(forKey: "audio-offset-ms") }
        set { UserDefaults.standard.set(max(-500, min(1000, newValue)), forKey: "audio-offset-ms") }
    }
    /** The route and its numbers, for the log (the kind of output, never the device's name). */
    func route() -> String {
        let s = AVAudioSession.sharedInstance()
        let kind = s.currentRoute.outputs.map { $0.portType.rawValue }.joined(separator: "+")
        return "\(kind), \(runOuts) run-outs (\(gapMs) ms), \(Int(s.outputLatency * 1000)) ms reported, \(Int(s.ioBufferDuration * 1000)) ms buffer, \(offsetMs) ms set"
    }
}

/** The audio sync bar: a correction for a route whose delay the system under-reports (some Bluetooth headphones). */
final class SyncPanel: ObservableObject {
    static let shared = SyncPanel()
    @Published private(set) var open = false
    @Published private(set) var ms = AudioOut.shared.offsetMs
    private var hide: DispatchWorkItem?
    func toggle() { open ? close() : show() }
    func close() { hide?.cancel(); open = false }
    func step(_ by: Int) { AudioOut.shared.offsetMs += by * 20; ms = AudioOut.shared.offsetMs; show() }
    private func show() {
        open = true
        hide?.cancel()
        let h = DispatchWorkItem { [weak self] in self?.open = false }
        hide = h
        DispatchQueue.main.asyncAfter(deadline: .now() + 6, execute: h)
    }
}
