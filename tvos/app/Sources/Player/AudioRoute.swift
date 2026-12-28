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

    /**
     * For each channel of the engine's ring (5.1: FL FR FC LFE SL SR; 7.1: FL FR FC LFE BL BR SL SR), the route's
     * channel for that loudspeaker: by the labels when every channel has one, else by a tag of `orders` that no label
     * contradicts. Nil when the route is not six or eight channels, or does not say where each loudspeaker is.
     */
    static func place(_ report: RouteReport) -> [Int]? {
        guard report.given == 6 || report.given == 8 else { return nil }
        func known(_ label: AudioChannelLabel) -> Bool { label != kAudioChannelLabel_Unknown && label != kAudioChannelLabel_Unused }
        let labelled = !report.labels.isEmpty && report.labels.allSatisfy(known)
        // the tag speaks for channels without a label, never against one that has
        let tagged = orders[report.tag].flatMap { order in
            report.labels.isEmpty || report.labels.count == order.count && zip(report.labels, order).allSatisfy { !known($0) || $0 == $1 } ? order : nil
        }
        guard let positions = labelled ? report.labels : tagged,
              positions.count == report.given, Set(positions).count == report.given else { return nil }
        let sides = [kAudioChannelLabel_LeftSurround, kAudioChannelLabel_RightSurround]
        let back = [kAudioChannelLabel_RearSurroundLeft, kAudioChannelLabel_RearSurroundRight]
        // a 5.1 route may label its only surround pair as the rear one
        let surrounds = report.given == 8 ? back + sides : positions.contains { sides.contains($0) } ? sides : back
        let wanted = [kAudioChannelLabel_Left, kAudioChannelLabel_Right, kAudioChannelLabel_Center, kAudioChannelLabel_LFEScreen] + surrounds
        let at = wanted.compactMap { positions.firstIndex(of: $0) }
        return at.count == report.given ? at : nil
    }

    /**
     * Asks the route for as many channels as it takes, up to eight, reads what it gives, and asks for stereo again: the
     * sound that is played is stereo. It is not asked while the app's sound is playing, which a change of channels would
     * stop, nor while another app's is, which activating the session would.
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
        let outputs = session.currentRoute.outputs
        let given = session.outputNumberOfChannels
        // the layout tag is the engine's output's to say. The node does not keep its engine, which has to outlive the question
        let engine = AVAudioEngine()
        let format = withExtendedLifetime(engine) { engine.outputNode.outputFormat(forBus: 0) }
        var report = RouteReport(
            maximum: session.maximumOutputNumberOfChannels,
            given: given,
            tag: Int(format.channelCount) == given ? format.channelLayout?.layoutTag ?? 0 : 0,
            labels: outputs.flatMap { $0.channels ?? [] }.map { $0.channelLabel },
            port: outputs.map { $0.portType.rawValue }.joined(separator: "+"),
            note: note)
        if asked {
            // a route left in more channels is heard differently, so the log has to say
            do { try session.setPreferredOutputNumberOfChannels(min(2, session.maximumOutputNumberOfChannels)) }
            catch { report.note = [report.note, "left as asked: \(error.localizedDescription)"].filter { !$0.isEmpty }.joined(separator: "; ") }
        }
        return report
    }

    /** `audioRoute` of `AudioNatives` in js/engine-host.ts: the report, and the channels the route can be played in. */
    static func forScript() -> [String: Any] {
        let route = report()
        return [
            "channels": place(route) == nil ? 2 : route.given,
            "maximum": route.maximum, "given": route.given, "tag": route.tag, "labels": route.labels, "port": route.port,
            "note": route.note,
        ]
    }
}
