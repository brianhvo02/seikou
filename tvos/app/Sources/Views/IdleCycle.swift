// SPDX-License-Identifier: LGPL-3.0-or-later
import Foundation
import Observation

/** Time as the idle cycle sees it, so that a test can step it. */
@MainActor
protocol CycleClock {
    /** Runs `run` once `seconds` from now, unless what it answers is called first. */
    func after(_ seconds: Double, _ run: @escaping @MainActor () -> Void) -> () -> Void
}

struct RealClock: CycleClock {
    nonisolated init() {}

    func after(_ seconds: Double, _ run: @escaping @MainActor () -> Void) -> () -> Void {
        let timer = Timer(timeInterval: seconds, repeats: false) { _ in MainActor.assumeIsolated(run) }
        RunLoop.main.add(timer, forMode: .common)
        return { timer.invalidate() }
    }
}

/**
 * What the top of the library does when the remote is left alone: after `wait` seconds without a key it shows another
 * title, then the next every `wait` seconds, until an arrow gives the top back to the poster in focus.
 */
@MainActor
@Observable
final class IdleCycle {
    enum Key {
        case select
        /** An arrow, or any other key that isn't select. */
        case other
    }

    static let wait = 8.0
    /** How long one title takes to give way to the next. */
    static let fade = 1.2

    /** The title on show; nil while the top describes the poster in focus. */
    private(set) var showing: String?

    @ObservationIgnored private let clock: CycleClock
    @ObservationIgnored private var ids: [String] = []
    @ObservationIgnored private var next = 0
    @ObservationIgnored private var running = false
    @ObservationIgnored private var held = false
    @ObservationIgnored private var cancel: (() -> Void)?

    init(clock: CycleClock = RealClock()) {
        self.clock = clock
    }

    /**
     * Whether the cycle may run: only on the library itself, in front, with motion allowed. Never under VoiceOver, whose
     * listener is told of the card in focus and has to get that one from select.
     */
    static func runs(inFront: Bool, tab: LibraryTab, active: Bool, reduceMotion: Bool, voiceOver: Bool) -> Bool {
        inFront && tab == .library && active && !reduceMotion && !voiceOver
    }

    /** The title after the one on show, for its picture to be fetched ahead. */
    var upNext: String? { showing == nil || ids.isEmpty ? nil : ids[next % ids.count] }

    /** The titles to step through, in order. */
    func take(_ ids: [String]) {
        guard ids != self.ids else { return }
        self.ids = ids
        next = 0
        if let showing, !ids.contains(showing) { self.showing = nil }
    }

    func run(_ on: Bool) {
        guard on != running else { return }
        running = on
        // a key let go of on another screen is not heard here
        held = false
        if !on { showing = nil }
        restart()
    }

    /**
     * A key went down: nothing steps until it is up again. Select keeps the title on show, so that what is opened is
     * what was seen.
     */
    func pressed(_ key: Key) {
        if key == .other { showing = nil }
        held = true
        restart()
    }

    /** The key is up. */
    func released() {
        held = false
        restart()
    }

    /** The focus moved, which a swipe does without a key. */
    func moved() {
        showing = nil
        restart()
    }

    /** What select does: opens the title on show, else what is in focus. */
    func choice(_ focused: Action) -> Action {
        showing.map { .openTitle(id: $0) } ?? focused
    }

    private func restart() {
        cancel?()
        cancel = running && !held ? clock.after(Self.wait) { [weak self] in self?.step() } : nil
    }

    private func step() {
        if !ids.isEmpty {
            showing = ids[next % ids.count]
            next += 1
        }
        restart()
    }
}
