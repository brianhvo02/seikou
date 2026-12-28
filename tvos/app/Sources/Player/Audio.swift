// SPDX-License-Identifier: LGPL-3.0-or-later
// The sound: the PCM the engine's audio ring hands out, played through AVAudioEngine in the route's channels. The script
// asks how many frames have been played and keeps some queued ahead of that.
import AVFoundation

/** The frames of the engine's sound the output has played, over the outputs that were made one after another. */
struct PlayedCount {
    /** Played by the outputs before this one. */
    private var before = 0.0
    /** The last time the node had, which it keeps where it has none: an engine the system stopped has none. */
    private var last = 0.0
    /** The node's time at which what is queued ends, and the silence in it with nothing queued. */
    private var scheduledEnd = 0.0
    private var gaps = 0.0
    private var gapsBefore = 0.0
    /** Times the queue ran out. */
    private(set) var runOuts = 0
    /** The silence those made. */
    var gapFrames: Double { gapsBefore + gaps }

    private mutating func seen(_ time: Double?) -> Double {
        if let time { last = time }
        return last
    }

    /**
     * `frames` are queued at the node's time `time`, nil when it has none. That time runs on through a gap with nothing
     * queued (the script busy for longer than the queue lasts): the gap is silence, and what is queued after it plays
     * that much later.
     */
    mutating func queue(_ frames: Int, at time: Double?) {
        let time = seen(time)
        if time > scheduledEnd { if scheduledEnd > 0 { gaps += time - scheduledEnd; runOuts += 1 }; scheduledEnd = time }
        scheduledEnd += Double(frames)
    }

    /** The frames played by the node's time `time`. */
    mutating func played(at time: Double?) -> Double { before + max(0, min(seen(time), scheduledEnd) - gaps) }

    /** The output is put away at `time` for another, whose node's time starts at nothing. */
    mutating func rebuild(at time: Double?) {
        before = played(at: time)
        gapsBefore += gaps
        gaps = 0
        scheduledEnd = 0
        last = 0
    }
}

final class AudioOut {
    static let shared = AudioOut()
    /** What the output is made for: the route's channels, and where each of the engine's channels goes among them. */
    struct Plan: Equatable {
        let channels: Int
        /** For each channel in the engine's order, the route's channel. */
        let place: [Int]
        /** The loudspeaker of each of the route's channels, in their order; none for stereo. */
        let positions: [UInt32]
        static let stereo = Plan(channels: 2, place: [0, 1], positions: [])
    }
    /** The route the plan was made on. */
    private struct Route: Equatable {
        let ports: [String]
        let maximum: Int
    }
    /** What the output asks of the system, which a test answers in its place. */
    struct System {
        /** The route's ports, the most channels it takes, and the channels the session has now. */
        var ports: () -> [String]
        var maximum: () -> Int
        var channels: () -> Int
        var start: (AVAudioEngine) throws -> Void
        /** Asks the session for two channels, and waits for it to have them: nil, or why it has not. */
        var askStereo: () -> String?
        var connect: (AVAudioEngine, AVAudioPlayerNode, AVAudioFormat) -> Void
        /** Where the output says what it decided. */
        var log: (String) -> Void

        static let session = System(
            ports: { AVAudioSession.sharedInstance().currentRoute.outputs.map { "\($0.portType.rawValue) \($0.uid)" } },
            maximum: { AVAudioSession.sharedInstance().maximumOutputNumberOfChannels },
            channels: { AVAudioSession.sharedInstance().outputNumberOfChannels },
            start: { try $0.start() },
            askStereo: { AudioRoute.askStereo() },
            connect: AudioOut.connect,
            log: say)
    }

    private let system: System
    private(set) var engine = AVAudioEngine()
    private var node = AVAudioPlayerNode()
    private(set) var plan = Plan.stereo
    private var format = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2)!
    private var plannedOn: Route?
    private var ringChannels = 2
    private var fold: [Double]?
    private(set) var started = false
    private(set) var failure = ""
    /** Told when the output put itself away, or changed its channels: the script then reads the route again. */
    var onRemake: (() -> Void)?
    /** The script has been told and has not read the route since: what is queued meanwhile it would not know of. */
    private var awaitingScript = false
    /**
     * The route on which an output of more than two channels did not start, or was stopped too often: it is not asked for
     * more than two.
     */
    private var refused: Route?
    /** How often the system has stopped the output, or taken its channels, since that was last forgotten or it went to stereo. */
    private var stops = 0
    /**
     * The most times an output the system stopped is made again as it was: one of more channels then goes to stereo, and a
     * stereo one is left stopped. The count, a failure and a refused route are forgotten when the route changes, a disc
     * opens or the app comes back to an output that is not running, so that nothing here goes on without end. An app that
     * comes back to a running output keeps the count and the refused route (`resume`).
     */
    private static let mostStops = 3

    init(system: System = .session) { self.system = system }

    /** The frames of the ring this gets, in the engine's order, and the gains that mix them for the route. */
    func configure(ringChannels: Int, fold: [Double]?) {
        guard [2, 6, 8].contains(ringChannels) else { return }
        self.ringChannels = ringChannels
        self.fold = fold
    }

    /** The channels of the ring `pushRing` reads. */
    var channelsOfRing: Int { ringChannels }

    /**
     * Plays as `plan` says from the next time the output is started, in stereo on a refused route; an output that is
     * running keeps its own.
     */
    func take(_ plan: Plan) {
        awaitingScript = false
        guard !started else { return }
        plannedOn = currentRoute()
        self.plan = refused == plannedOn ? .stereo : plan
        format = self.plan.positions.isEmpty ? AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2)! : Self.format(of: self.plan.positions)
    }

    /** The channels the route is to be asked for. */
    var channelsToAsk: Int { min(system.maximum(), refused == currentRoute() ? 2 : 8) }

    private func forget() {
        failure = ""
        refused = nil
        stops = 0
    }

    /** A disc opens: the output is put away, and what failed before is tried once more. */
    func release() {
        stop()
        forget()
    }

    /** `tell`, where the script has still to read the route it was to be told of. */
    func ifAwaited(_ tell: () -> Void) {
        if awaitingScript { tell() }
    }

    private func currentRoute() -> Route { Route(ports: system.ports(), maximum: system.maximum()) }

    /**
     * The system says the route changed. True when it is another than the output was made for, or a running output of
     * more than two channels no longer has them: it is put away, and the next sound makes one. The channels this app asks
     * for itself do not count.
     */
    func routeChanged() -> Bool {
        let route = currentRoute()
        if route != plannedOn {
            system.log("sound output: the route changed, so the output is made again")
            forget()
        } else if started && plan.channels > 2 && system.channels() != plan.channels {
            stops += 1
            if stops > Self.mostStops { goStereo() }
            else { system.log("sound output: the route took the output's channels, so the output is made again") }
        } else {
            system.log("sound output: a route change with the same route, the output is kept")
            return false
        }
        stop()
        return true
    }

    /** The route is not asked for more than two channels again, and the stereo output has its own count of stops. */
    private func goStereo() {
        refused = currentRoute()
        stops = 0
        system.log("sound output: stopped too often in \(plan.channels) channels, so this route is played in stereo")
    }

    /** Puts the output away, with what it had queued. The next sound makes another, of a new engine and node. */
    func stop() {
        count.rebuild(at: nodeTime())
        if started { node.stop() }
        engine.stop()
        engine = AVAudioEngine()
        node = AVAudioPlayerNode()
        started = false
    }

    private func tellScript() {
        guard let onRemake else { return }
        awaitingScript = true
        onRemake()
    }

    /**
     * An engine the system stopped, as it does when the hardware's channels or rate change, is put away, and made again as
     * the route then says.
     */
    private func checkEngine() {
        guard started, !engine.isRunning else { return }
        stops += 1
        stop()
        if stops <= Self.mostStops {
            system.log("sound output: the system stopped the engine, so the output is made again")
        } else if plan.channels > 2 {
            goStereo()
        } else {
            failure = "the system keeps stopping the engine"
            system.log("sound output: \(failure), so it is left until the route changes, a disc opens or the app comes back")
            return
        }
        tellScript()
    }

    /** A described layout of these loudspeakers, one for each channel, as a format of the engine's sound. */
    static func format(of positions: [UInt32]) -> AVAudioFormat {
        let head = MemoryLayout<AudioChannelLayout>.offset(of: \.mChannelDescriptions)!
        let size = head + max(1, positions.count) * MemoryLayout<AudioChannelDescription>.stride
        let raw = UnsafeMutableRawPointer.allocate(byteCount: size, alignment: MemoryLayout<AudioChannelLayout>.alignment)
        defer { raw.deallocate() }
        raw.initializeMemory(as: UInt8.self, repeating: 0, count: size)
        let layout = raw.bindMemory(to: AudioChannelLayout.self, capacity: 1)
        layout.pointee.mChannelLayoutTag = kAudioChannelLayoutTag_UseChannelDescriptions
        layout.pointee.mNumberChannelDescriptions = UInt32(positions.count)
        let each = (raw + head).assumingMemoryBound(to: AudioChannelDescription.self)
        for (i, label) in positions.enumerated() { each[i].mChannelLabel = label }
        return AVAudioFormat(standardFormatWithSampleRate: 48_000, channelLayout: AVAudioChannelLayout(layout: layout))
    }

    /** `node` into the engine's mixer, and that into the output in the same channels where they are more than two. */
    static func connect(_ engine: AVAudioEngine, _ node: AVAudioPlayerNode, _ format: AVAudioFormat) {
        engine.attach(node)
        engine.connect(node, to: engine.mainMixerNode, format: format)
        if format.channelCount > 2 { engine.connect(engine.mainMixerNode, to: engine.outputNode, format: format) }
    }

    /** Connects and starts the engine: nil, or why it did not. */
    private func attempt() -> String? {
        var thrown: String?
        let raised = SeikouCatch {
            do {
                try AVAudioSession.sharedInstance().setCategory(.playback)
                try AVAudioSession.sharedInstance().setActive(true)
                system.connect(engine, node, format)
                try system.start(engine)
                node.play()
                started = true
            } catch { thrown = error.localizedDescription }
        }
        return raised ?? thrown
    }

    /**
     * Starts the output. One of more than two channels that does not start gives way to a stereo one, which the script
     * is told of: true then.
     */
    private func start() -> Bool {
        guard let why = attempt() else {
            system.log("sound output: started in \(plan.channels) channels")
            return false
        }
        system.log("sound output: \(plan.channels) channels did not start: \(why)")
        // an engine that was connected is not connected again
        stop()
        guard plan.channels > 2 else {
            failure = why
            return false
        }
        refused = currentRoute()
        stops = 0
        if let why = system.askStereo() { system.log("sound output: asked for stereo: \(why)") }
        take(.stereo)
        if let why = attempt() {
            system.log("sound output: stereo did not start: \(why)")
            stop()
            failure = why
        } else {
            system.log("sound output: playing in stereo instead")
            tellScript()
        }
        return true
    }

    /**
     * Puts into the route's channels, `out` (each silent to begin with), `available` frames of the interleaved `ring` from
     * frame `at`, which wraps at `capacity`. Channel `i` of the engine's order goes to channel `place[i]`; with a `fold`,
     * a row for each of those and a column for each of the ring's, channel `i` is the ring's mixed by row `i`. The peak of
     * what was read.
     */
    static func fill(_ out: [UnsafeMutablePointer<Float>], from ring: UnsafePointer<Float>, at: Int, available: Int, capacity: Int,
                     ringChannels: Int, place: [Int], fold: [Double]?) -> Float {
        let mixed = fold?.count == place.count * ringChannels ? fold : nil
        var peak: Float = 0
        var f = at
        for i in 0..<available {
            let frame = ring + f * ringChannels
            for c in 0..<ringChannels { peak = max(peak, abs(frame[c])) }
            if let mixed {
                for row in 0..<place.count {
                    var v = 0.0
                    for c in 0..<ringChannels { v += mixed[row * ringChannels + c] * Double(frame[c]) }
                    out[place[row]][i] = Float(v)
                }
            } else {
                for c in 0..<min(ringChannels, place.count) { out[place[c]][i] = frame[c] }
            }
            f += 1; if f == capacity { f = 0 }
        }
        return peak
    }

    /** Queues `frames` frames: `available` from the ring at frame `at` (wrapping at `capacity`), silence after. The peak. */
    func pushRing(_ ring: UnsafePointer<Float>, at: Int, available: Int, capacity: Int, frames: Int) -> Float {
        var peak: Float = 0
        queue(frames) { out in
            peak = Self.fill(out, from: ring, at: at, available: available, capacity: capacity, ringChannels: ringChannels, place: plan.place, fold: fold)
        }
        return peak
    }

    /** Queues `n` frames given one channel at a time, for the front pair: what the measuring bench plays. */
    func push(_ l: UnsafePointer<Float>, _ r: UnsafePointer<Float>, _ n: Int) {
        queue(n) { out in
            out[plan.place[0]].update(from: l, count: n)
            out[plan.place[1]].update(from: r, count: n)
        }
    }

    /** Starts the output if it is not running, and queues `frames` frames that `write` puts into its silent channels. */
    private func queue(_ frames: Int, _ write: ([UnsafeMutablePointer<Float>]) -> Void) {
        if awaitingScript { return }
        checkEngine()
        // what was to go to an output that gave way to another is dropped: the script counts on from what has played
        if !started && failure.isEmpty && start() { return }
        guard !awaitingScript, started, frames > 0, let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frames)), let data = buffer.floatChannelData else { return }
        let out = (0..<plan.channels).map { data[$0] }
        for channel in out { channel.initialize(repeating: 0, count: frames) }
        write(out)
        buffer.frameLength = AVAudioFrameCount(frames)
        count.queue(frames, at: nodeTime())
        node.scheduleBuffer(buffer, completionHandler: nil)
    }

    /**
     * The app is back on screen. An output that runs is left as it is, its count of stops and a refused route with it;
     * one the system stopped meanwhile, or one that is not started and failed or has a refused route, is made again with
     * all of that forgotten.
     */
    func resume() {
        guard started || !failure.isEmpty || refused != nil else { return }
        try? AVAudioSession.sharedInstance().setActive(true)
        if started && engine.isRunning {
            if !node.isPlaying { node.play() }
            return
        }
        system.log("sound output: back in the app, the output is made again")
        stop()
        forget()
        tellScript()
    }

    private var count = PlayedCount()
    /** Times the queue ran out, and the silence that made, for the log. */
    var runOuts: Int { count.runOuts }
    var gapMs: Int { Int(count.gapFrames / 48) }
    private func nodeTime() -> Double? {
        guard started, let t = node.lastRenderTime, t.isSampleTimeValid, let p = node.playerTime(forNodeTime: t) else { return nil }
        return max(0, Double(p.sampleTime) * 48_000 / p.sampleRate)
    }

    /** Frames of the engine's sound the output has played so far: the nodes' time, less the silences in it. */
    func played() -> Double {
        // the count is taken while the node still has its time, if it has
        let played = count.played(at: nodeTime())
        checkEngine()
        return played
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
