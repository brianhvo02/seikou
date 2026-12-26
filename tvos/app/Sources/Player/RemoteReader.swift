// SPDX-License-Identifier: LGPL-3.0-or-later
import CoreGraphics
import Foundation
import Observation

/**
 * What the remote's presses and touches mean as actions, for the picture and the timeline alike. It moves nothing
 * itself: it times a hold and measures a swipe, and the script decides what either does.
 */
@MainActor
@Observable
final class RemoteReader {
    /** How long a key is down before it is held (s). */
    static let hold = 0.5
    /** How far a finger moves before its direction is clear (points). */
    static let clear = 40.0
    /** The least time between two words to the script about one swipe (s). */
    static let interval = 0.1
    /** How long a marker waits for the script to have one too (s): it takes none while the film has no place. */
    static let answer = 2.0

    private struct Press {
        /** The script knows that the key is down. */
        var told = true
        var held = false
        /** Stops the timing of the hold. */
        var stop: (() -> Void)?
    }

    private struct Touch {
        enum Use { case undecided, scrub, spent }
        var use: Use
        /** How far across the finger was when the marker last followed it. */
        var x = 0.0
        /** The marker was taken from under the finger, which has to move clearly to have it again. */
        var again = false
    }

    @ObservationIgnored private let clock: CycleClock
    @ObservationIgnored private let send: (Action) -> Void
    @ObservationIgnored private var down: [ActionKey: Press] = [:] {
        didSet { count() }
    }
    /** Menu is down. It is Back as it goes down, and has no hold and no end the script hears of. */
    @ObservationIgnored private var menuDown = false { didSet { count() } }
    @ObservationIgnored private var touch: Touch? {
        didSet { if scrubbing != (touch?.use == .scrub) { scrubbing.toggle() } }
    }

    /** Whether a key is down, Menu among them. */
    private(set) var pressing = false
    /** Whether the finger that is down moves the marker, or is about to: the bar may only be coming up. */
    private(set) var scrubbing = false
    /** What has the focus keeps it while this is true: the system may cancel a press or a touch whose view loses it. */
    var keepsFocus: Bool { pressing || scrubbing }

    /** The bar on the screen; nil with none. */
    @ObservationIgnored var bar: PlayerBar? { didSet { follow(oldValue) } }
    /** A menu of the disc has the keys. */
    @ObservationIgnored var menuUp = false
    /** The marker under the thumb (µs), which moves before the script has heard of it; nil with no scrub. */
    private(set) var marker: Double?

    /** The marker was committed, and stays only until the script's is gone. */
    @ObservationIgnored private var committed = false
    /** A key moves the marker in the script, and it is followed there until the finger moves again. */
    @ObservationIgnored private var follows = false
    /** The marker has moved since the script was last told. */
    @ObservationIgnored private var unsaid = false
    /** Stops the wait before the script may be told again; nil when it may be told now. */
    @ObservationIgnored private var pause: (() -> Void)?
    /** Stops the wait for the script to have a marker too. */
    @ObservationIgnored private var unanswered: (() -> Void)?

    init(clock: CycleClock = RealClock(), send: @escaping (Action) -> Void) {
        (self.clock, self.send) = (clock, send)
    }

    // MARK: presses

    private func count() {
        let now = menuDown || !down.isEmpty
        if pressing != now { pressing = now }
    }

    /** A key went down. One whose end never came is replaced. */
    func pressed(_ key: ActionKey) {
        down.removeValue(forKey: key)?.stop?()
        // a click always moves the finger a little
        touch?.use = .spent
        var press = Press()
        if let marker, !committed {
            switch key {
            case .select:
                unsaid = false
                committed = true
                press.told = false
                down[key] = press
                return send(.seek(timeUs: marker))
            case .playPause:
                say(marker)
                committed = true
            case .left, .right:
                if unsaid { say(marker) }
                follows = true
            case .up, .down: break
            }
        }
        send(.key(key: key, phase: .down))
        if !menuUp, [.select, .left, .right].contains(key) {
            press.stop = clock.after(Self.hold) { [weak self] in self?.held(key) }
        }
        down[key] = press
    }

    private func held(_ key: ActionKey) {
        guard !menuUp, down[key] != nil else { return }
        down[key]?.held = true
        send(.key(key: key, phase: .held))
    }

    /** A key came up; the end of a press that began elsewhere is not told. */
    func released(_ key: ActionKey) {
        guard let press = down.removeValue(forKey: key) else { return }
        press.stop?()
        if press.told { send(.key(key: key, phase: .up)) }
    }

    /** The system took a press away. The script acts on a tap as it ends, so only the end of a hold is told. */
    func cancelled(_ key: ActionKey) {
        guard let press = down.removeValue(forKey: key) else { return }
        press.stop?()
        if press.held { send(.key(key: key, phase: .up)) }
    }

    /** The view with the keys has gone, or the app is leaving: the end of what is under way may never come. */
    func letGo() {
        for key in Array(down.keys) { cancelled(key) }
        menuDown = false
        touch = nil
    }

    /**
     * Menu was pressed, which is Back. The finger that is down moves nothing more, and the marker goes at once, so that
     * nothing said of it later brings it back in the script.
     */
    func back() {
        touch?.use = .spent
        if marker != nil { drop() }
        send(.back)
    }

    /**
     * Menu went down on the picture. Until it comes up the question it may bring takes no focus: the rest of the press
     * would be the question's, and close it.
     */
    func menuPressed() {
        menuDown = true
        back()
    }

    /** Menu came up, or the system took the press away. */
    func menuReleased() { menuDown = false }

    // MARK: touches

    /** A finger came down on the touch surface. */
    func touched() { touch = Touch(use: pressing ? .spent : .undecided) }

    /** The finger is `translation` points from where it came down, moving at `speed` points a second, on a surface `width` points across. */
    func moved(_ translation: CGPoint, speed: Double, across width: Double) {
        guard var touch, touch.use != .spent, !pressing, width > 0 else { return }
        defer { self.touch = touch }
        let (x, y) = (Double(translation.x), Double(translation.y))
        if touch.use == .undecided {
            guard max(abs(x), abs(y)) >= Self.clear else { return }
            let across = abs(x) >= abs(y)
            guard across, !menuUp else {
                touch.use = .spent
                // with the bar up, a move up or down is the focus's
                if menuUp || bar == nil { arrow(across ? (x > 0 ? .right : .left) : (y > 0 ? .down : .up)) }
                return
            }
            touch.use = .scrub
            touch.x = copysign(Self.clear, x)
            // it shows the bar, whose time the marker starts from
            if bar == nil { arrow(.up) }
        }
        guard !menuUp else { return touch.use = .spent }
        guard let bar else { return touch.x = x }
        if touch.again {
            guard abs(x - touch.x) >= Self.clear else { return }
            touch.x += copysign(Self.clear, x - touch.x)
            touch.again = false
        }
        if marker == nil, !bar.canSeek {
            touch.use = .spent
            // the script says why not
            return send(.scrub(timeUs: bar.timeUs))
        }
        let from = marker ?? bar.scrub?.timeUs ?? bar.timeUs
        let to = min(max(0, from + Self.distance((x - touch.x) / width, speed: speed / width, durationUs: bar.durationUs)), bar.durationUs)
        touch.x = x
        (marker, committed, follows) = (to, false, false)
        if pause == nil { say(to) } else { unsaid = true }
    }

    /** The finger left the surface. It commits nothing: a long way takes several swipes. */
    func lifted() {
        if touch?.use == .scrub, let marker { say(marker) }
        touch = nil
    }

    /**
     * How far (µs) a swipe goes: `travel` in widths of the surface, `speed` in widths a second. A slow one across the
     * whole surface goes a twentieth of the film, a quick one a quarter.
     */
    static func distance(_ travel: Double, speed: Double, durationUs: Double) -> Double {
        let (slow, quick) = (0.3, 4.0)
        let haste = min(max(0, (abs(speed) - slow) / (quick - slow)), 1)
        return travel * (0.05 + 0.2 * haste) * durationUs
    }

    // MARK: the marker

    private func arrow(_ key: ActionKey) {
        send(.key(key: key, phase: .down))
        send(.key(key: key, phase: .up))
    }

    private func say(_ marker: Double) {
        unsaid = false
        pause?()
        pause = clock.after(Self.interval) { [weak self] in
            guard let self else { return }
            pause = nil
            if unsaid, let marker = self.marker { say(marker) }
        }
        if bar?.scrub == nil, unanswered == nil {
            unanswered = clock.after(Self.answer) { [weak self] in self?.drop() }
        }
        send(.scrub(timeUs: marker))
    }

    /** Takes over what the script says of the marker. */
    private func follow(_ old: PlayerBar?) {
        guard marker != nil else { return }
        guard let bar else { return drop() }
        if let scrub = bar.scrub {
            unanswered?()
            unanswered = nil
            guard follows, marker != scrub.timeUs else { return }
            marker = scrub.timeUs
        } else if committed || old?.scrub != nil {
            drop()
        }
    }

    private func drop() {
        unanswered?()
        unanswered = nil
        (marker, committed, follows, unsaid) = (nil, false, false, false)
        touch?.again = true
    }
}
