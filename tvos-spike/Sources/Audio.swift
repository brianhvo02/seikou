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

    func push(_ l: UnsafePointer<Float>, _ r: UnsafePointer<Float>, _ n: Int) {
        if !started && failure.isEmpty { start() }
        guard started, n > 0, let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(n)), let ch = buffer.floatChannelData else { return }
        memcpy(ch[0], l, n * 4); memcpy(ch[1], r, n * 4)
        buffer.frameLength = AVAudioFrameCount(n)
        node.scheduleBuffer(buffer, completionHandler: nil)
    }

    /** After the app was off screen: the output starts again if the system stopped it. */
    func resume() {
        guard started else { return }
        try? AVAudioSession.sharedInstance().setActive(true)
        if !engine.isRunning { try? engine.start() }
        if !node.isPlaying { node.play() }
    }

    /** Frames the output has played so far. */
    func played() -> Double {
        guard started, let t = node.lastRenderTime, t.isSampleTimeValid, let p = node.playerTime(forNodeTime: t) else { return 0 }
        return max(0, Double(p.sampleTime) * 48_000 / p.sampleRate)
    }

    func latency() -> Double { AVAudioSession.sharedInstance().outputLatency }
}
