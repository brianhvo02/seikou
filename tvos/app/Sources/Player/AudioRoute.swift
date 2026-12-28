// SPDX-License-Identifier: LGPL-3.0-or-later
// The sound's route: how many channels it takes and which loudspeaker each is for. A channel is placed only where the
// route says so for certain; anything else plays in stereo.
import AVFoundation

/** What tvOS says of the sound's route. */
struct RouteReport {
    /** The most channels the route says it can take. */
    let maximum: Int
    /** The channels it has now. */
    let given: Int
    /** The output's channel layout tag, 0 when there is none. */
    let tag: UInt32
    /** Each channel's label, in the route's order; empty when the route lists none. */
    let labels: [UInt32]
    /** The port's type, such as `HDMI`, never its name. */
    let port: String
    /** Why the route could not be asked for its channels, or could not be asked for stereo again; else empty. */
    var note = ""
    /** The channels of the engine's output, whether or not the route was given as many. */
    var engineChannels = 0
    /** The tag of the engine's output layout as it is, nil when it has no layout. */
    var engineTag: UInt32? = nil
    /** The labels of that layout's channel descriptions, in their order; empty when it has none. */
    var described: [UInt32] = []
    /** That layout's channel bitmap, where its tag says the bitmap has the order; else 0. */
    var bitmap: UInt32 = 0
    /** Milliseconds the route was waited for after it was asked, and whether it showed the channels it gave. */
    var waited = 0
    var settled = true
}

enum AudioRoute {
    /**
     * The orders of the channels under the tags CoreAudioTypes/CoreAudioBaseTypes.h spells out, each as the comment
     * beside its constant gives it. Ls and Rs are the only surrounds of a 5.1 tag and the side pair of a 7.1 one, Rls
     * and Rrs the back pair. No other tag is placed.
     */
    private static let orders: [AudioChannelLayoutTag: [AudioChannelLabel]] = {
        let L = kAudioChannelLabel_Left, R = kAudioChannelLabel_Right, C = kAudioChannelLabel_Center, LFE = kAudioChannelLabel_LFEScreen
        let Ls = kAudioChannelLabel_LeftSurround, Rs = kAudioChannelLabel_RightSurround
        let Rls = kAudioChannelLabel_RearSurroundLeft, Rrs = kAudioChannelLabel_RearSurroundRight
        return [
            kAudioChannelLayoutTag_MPEG_5_1_A: [L, R, C, LFE, Ls, Rs],
            kAudioChannelLayoutTag_MPEG_5_1_B: [L, R, Ls, Rs, C, LFE],
            kAudioChannelLayoutTag_MPEG_5_1_C: [L, C, R, Ls, Rs, LFE],
            kAudioChannelLayoutTag_MPEG_5_1_D: [C, L, R, Ls, Rs, LFE],
            kAudioChannelLayoutTag_WAVE_5_1_B: [L, R, C, LFE, Rls, Rrs],
            kAudioChannelLayoutTag_MPEG_7_1_C: [L, R, C, LFE, Ls, Rs, Rls, Rrs],
            kAudioChannelLayoutTag_WAVE_7_1: [L, R, C, LFE, Rls, Rrs, Ls, Rs],
        ]
    }()

    private static func known(_ label: AudioChannelLabel) -> Bool { label != kAudioChannelLabel_Unknown && label != kAudioChannelLabel_Unused }

    /**
     * For each channel of the engine's ring (5.1: FL FR FC LFE SL SR; 7.1: FL FR FC LFE BL BR SL SR), the route's
     * channel for that loudspeaker: by the ports' labels when every channel has one, else by a tag of `orders` that no
     * label contradicts, else by the labels the engine's output describes its channels with, where no label or tag says
     * otherwise. Nil when the route is not six or eight channels, or does not say for certain where each loudspeaker is.
     */
    static func place(_ report: RouteReport) -> [Int]? { placing(report)?.place }

    /** `place`, with the loudspeaker of each of the route's channels in their order, as it was told. */
    static func placing(_ report: RouteReport) -> (place: [Int], positions: [AudioChannelLabel])? {
        guard report.given == 6 || report.given == 8 else { return nil }
        let labelled = !report.labels.isEmpty && report.labels.allSatisfy(known)
        /** Whether no label of the ports says another loudspeaker than `order` does. */
        func agrees(_ order: [AudioChannelLabel]) -> Bool {
            report.labels.count == order.count && zip(report.labels, order).allSatisfy { !known($0) || $0 == $1 }
        }
        // the tag speaks for channels without a label, never against one that has
        let tagged = orders[report.tag].flatMap { report.labels.isEmpty || agrees($0) ? $0 : nil }
        if let positions = labelled ? report.labels : tagged, let at = place(positions, report.given) { return (at, positions) }
        // ports that name no loudspeaker at all say nothing against the engine's output, however many they list
        guard report.engineTag == kAudioChannelLayoutTag_UseChannelDescriptions, report.engineChannels == report.given,
              !report.labels.contains(where: known) || agrees(report.described),
              orders[report.tag].map({ $0 == report.described }) ?? true,
              let at = place(report.described, report.given) else { return nil }
        return (at, report.described)
    }

    private static func place(_ positions: [AudioChannelLabel], _ given: Int) -> [Int]? {
        guard positions.count == given, Set(positions).count == given else { return nil }
        let sides = [kAudioChannelLabel_LeftSurround, kAudioChannelLabel_RightSurround]
        let back = [kAudioChannelLabel_RearSurroundLeft, kAudioChannelLabel_RearSurroundRight]
        // a 5.1 route may label its only surround pair as the rear one
        let surrounds = given == 8 ? back + sides : positions.contains { sides.contains($0) } ? sides : back
        let wanted = [kAudioChannelLabel_Left, kAudioChannelLabel_Right, kAudioChannelLabel_Center, kAudioChannelLabel_LFEScreen] + surrounds
        let at = wanted.compactMap { positions.firstIndex(of: $0) }
        return at.count == given ? at : nil
    }

    /** What a layout says of its channels' order besides its tag. */
    static func order(of layout: AVAudioChannelLayout) -> (described: [UInt32], bitmap: UInt32) {
        withExtendedLifetime(layout) {
            let raw = layout.layout
            if raw.pointee.mChannelLayoutTag == kAudioChannelLayoutTag_UseChannelBitmap { return ([], raw.pointee.mChannelBitmap.rawValue) }
            // the descriptions run on past the struct, which declares one: as many are read as it counts
            guard let head = MemoryLayout<AudioChannelLayout>.offset(of: \.mChannelDescriptions) else { return ([], 0) }
            let first = (UnsafeRawPointer(raw) + head).assumingMemoryBound(to: AudioChannelDescription.self)
            let each = UnsafeBufferPointer(start: first, count: Int(raw.pointee.mNumberChannelDescriptions))
            return (each.map { $0.mChannelLabel }, 0)
        }
    }

    /** The format of a new engine's output. */
    private static func outputFormat() -> AVAudioFormat {
        // the node does not keep its engine, which has to outlive the question
        let engine = AVAudioEngine()
        return withExtendedLifetime(engine) { engine.outputNode.outputFormat(forBus: 0) }
    }

    /**
     * After the request, the route takes a moment to show what it gave: asks every 50 ms, for half a second at most,
     * until the ports or the engine's output have as many channels as the session says. The milliseconds it took.
     */
    private static func settle(_ session: AVAudioSession) -> (waited: Int, settled: Bool) {
        let start = DispatchTime.now().uptimeNanoseconds
        while true {
            let given = session.outputNumberOfChannels
            let settled = session.currentRoute.outputs.reduce(0) { $0 + ($1.channels?.count ?? 0) } == given
                || Int(outputFormat().channelCount) == given
            let waited = Int((DispatchTime.now().uptimeNanoseconds - start) / 1_000_000)
            if settled || waited >= 500 { return (waited, settled) }
            Thread.sleep(forTimeInterval: Double(min(50, 500 - waited)) / 1000)
        }
    }

    /**
     * Asks the route for as many channels as it takes, up to eight, and reads what it gives. A route whose channels are
     * placed keeps them, and any other is asked for stereo again. It is not asked while the app's sound is playing, which
     * a change of channels would stop, nor while another app's is, which activating the session would.
     */
    static func report() -> RouteReport {
        let session = AVAudioSession.sharedInstance()
        var note = "", asked = false
        if AudioOut.shared.started {
            note = "not asked: the sound is playing"
        } else if session.isOtherAudioPlaying {
            note = "not asked: another app's sound is playing"
        } else {
            do {
                try session.setCategory(.playback)
                try session.setActive(true)
                asked = true
                try session.setPreferredOutputNumberOfChannels(min(session.maximumOutputNumberOfChannels, 8))
            } catch { note = "not given: \(error.localizedDescription)" }
        }
        let (waited, settled) = asked ? settle(session) : (0, true)
        if !settled { note = [note, "the route did not settle"].filter { !$0.isEmpty }.joined(separator: "; ") }
        let outputs = session.currentRoute.outputs
        let given = session.outputNumberOfChannels
        // the layout is the engine's output's to say
        let format = outputFormat()
        let layout = format.channelLayout
        let (described, bitmap) = layout.map { order(of: $0) } ?? ([], 0)
        var report = RouteReport(
            maximum: session.maximumOutputNumberOfChannels,
            given: given,
            tag: Int(format.channelCount) == given ? layout?.layoutTag ?? 0 : 0,
            labels: outputs.flatMap { $0.channels ?? [] }.map { $0.channelLabel },
            port: outputs.map { $0.portType.rawValue }.joined(separator: "+"),
            note: note,
            engineChannels: Int(format.channelCount),
            engineTag: layout?.layoutTag,
            described: described,
            bitmap: bitmap,
            waited: waited,
            settled: settled)
        if asked && place(report) == nil {
            // a route left in more channels is heard differently, so the log has to say
            do { try session.setPreferredOutputNumberOfChannels(min(2, session.maximumOutputNumberOfChannels)) }
            catch { report.note = [report.note, "left as asked: \(error.localizedDescription)"].filter { !$0.isEmpty }.joined(separator: "; ") }
        }
        return report
    }

    /**
     * `audioRoute` of `AudioNatives` in js/engine-host.ts: the report, and the channels the route is played in, which the
     * output is made for.
     */
    static func forScript() -> [String: Any] {
        let route = report()
        AudioOut.shared.take(placing(route).map { AudioOut.Plan(channels: route.given, place: $0.place, positions: $0.positions) } ?? .stereo)
        return [
            "channels": AudioOut.shared.plan.channels,
            "maximum": route.maximum, "given": route.given, "tag": route.tag, "labels": route.labels, "port": route.port,
            "note": route.note,
            "engineChannels": route.engineChannels, "engineTag": route.engineTag.map { $0 as Any } ?? NSNull(),
            "described": route.described, "bitmap": route.bitmap, "waited": route.waited,
        ]
    }
}
