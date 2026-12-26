// SPDX-License-Identifier: LGPL-3.0-or-later
import SwiftUI
import XCTest
@testable import Seikou

/** The bar over what plays: how it looks, where its focus goes, what its places send, and when it hides. */
@MainActor
final class PlayerBarTests: PlayerCase {
    // MARK: what it looks like, over a picture that is hard to read on

    func testTheBar() throws { try draw("bar") }
    func testTheBarOfAPausedFilm() throws { try draw("barPaused") }
    func testTheBarWithAMarker() throws { try draw("barScrubbing") }
    func testTheBarDuringAScan() throws { try draw("barScanning") }
    func testTheBarOfADiscThatMasksItsTimeline() throws { try draw("barMasked") }
    func testTheBarWithoutChapters() throws { try draw("barPlain") }

    func testAMessageStandsAboveTheBar() throws {
        try draw("barMasked", as: "barMessage") { $0["message"] = "The disc doesn't allow this here." }
    }

    /** A wait and a notice may come together, under the name of an episode. */
    func testAWaitAndAMessageStandClearOfEachOther() throws {
        try draw("bar", as: "barWait") { ($0["busy"], $0["message"]) = ("Loading…", "The disc doesn't allow this here.") }
    }

    func testTheChapterLineInFocus() throws { try draw("bar", as: "barChapter", at: .chapter) }
    func testAButtonInFocus() throws { try draw("bar", as: "barButton", at: .button("sound")) }

    /** Everything the bar can hold at once: long words, a skip that only goes one way, all the buttons, one of them masked, and hours. */
    func testAFullBar() throws {
        try draw("barMasked", as: "barFull") { state in
            var bar = state["bar"] as? [String: Any] ?? [:]
            bar["line"] = "Season 2, Episode 5: The Lighthouse Keeper and the Very Long Tunnel Under the Harbour, Which Nobody Had Measured"
            (bar["timeUs"], bar["time"], bar["durationUs"], bar["length"]) = (3_600e6, "1:00:00", 9_045e6, "2:30:45")
            bar["chapterStarts"] = (0..<20).map { Double($0) * 450e6 }
            bar["chapter"] = ["name": "Chapter 9", "back": true, "forward": false]
            bar["buttons"] = (bar["buttons"] as? [[String: Any]])?.map { button in
                button["key"] as? String == "popup" ? button.merging(["available": false]) { $1 } : button
            }
            state["bar"] = bar
        }
    }

    private func draw(_ name: String, as picture: String? = nil, at place: BarPlace? = nil, line: UInt = #line, _ change: (inout [String: Any]) -> Void = { _ in }) throws {
        UIView.setAnimationsEnabled(false)
        defer { UIView.setAnimationsEnabled(true) }
        let state = try playing(name, change)
        let reader = RemoteReader { _ in }
        reader.bar = state.bar
        let view = ZStack {
            LinearGradient(colors: [.white, Color(white: 0.6)], startPoint: .leading, endPoint: .trailing)
            Controls(state: state, reader: reader, onReady: { move in
                guard let place else { return }
                // the timeline has it first
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.7) { move(place) }
            })
        }
        Snapshot.assert(view, named: "player-\(picture ?? name)", after: 1.5, focused: true, line: line)
    }

    // MARK: where the focus goes

    func testTheTimelineHasTheFocusWhenTheBarOpensAndThePictureWhenItCloses() throws {
        let stage = try show("playing")
        XCTAssertTrue(stage.picture.isFocused)
        try stage.go(to: "bar")
        XCTAssertEqual(stage.focus, .timeline)
        XCTAssertTrue(try stage.pad("Timeline").isFocused)
        XCTAssertFalse(stage.picture.canBecomeFocused)
        try stage.go(to: "playing")
        XCTAssertTrue(stage.picture.isFocused)
        XCTAssertEqual(stage.sent, [])
        // and with the bar there from the first
        XCTAssertEqual(try show("bar").focus, .timeline)
    }

    func testTheFocusGoesToTheTimelineWhenItsButtonGoes() throws {
        for gone in [true, false] {
            let shown = Shown(try playing("barMasked"))
            _ = try put(shown.view)
            run(1)
            XCTAssertEqual(shown.focus, .timeline)
            shown.move?(.button("topMenu"))
            run(0.5)
            XCTAssertEqual(shown.focus, .button("topMenu"))
            // one that stays takes nothing along
            shown.go(to: try altered("barMasked") { $0["key"] as? String == "sound" ? nil : $0 })
            run(1)
            XCTAssertEqual(shown.focus, .button("topMenu"))
            shown.go(to: try altered("barMasked") { button in
                if button["key"] as? String != "topMenu" { return button }
                return gone ? nil : button.merging(["available": false]) { $1 }
            })
            run(1)
            XCTAssertEqual(shown.focus, .timeline)
        }
    }

    func testAMaskedTimelineCanStillHaveTheFocus() throws {
        XCTAssertEqual(try show("barMasked").focus, .timeline)
    }

    func testNothingElseThatIsDimHasTheFocus() throws {
        XCTAssertFalse(try playing("barPlain").bar!.places.contains(.button("topMenu")))
        XCTAssertFalse(try playing("barPlain").bar!.places.contains(.chapter))
        let stage = try show("barPlain")
        XCTAssertEqual(stage.pads.map(\.accessibilityLabel), ["Timeline"])
        XCTAssertEqual(try stage.buttons().filter(\.canBecomeFocused).count, 4)
        let masked = try show(playing("barMasked") { state in
            var bar = state["bar"] as? [String: Any] ?? [:]
            bar["chapter"] = ["name": "Chapter 1", "back": false, "forward": false]
            state["bar"] = bar
        })
        XCTAssertFalse(try masked.pad("Chapter 1").canBecomeFocused)
        XCTAssertEqual(try masked.pad("Chapter 1").accessibilityHint, PlayerBarView.masked)
    }

    /** A press whose view loses the focus may be cancelled, and the scan it began would end. */
    func testThePressThatBringsTheBarUpKeepsTheFocusUntilItsEnd() throws {
        let stage = try show("playing")
        let picture = stage.picture
        stage.controller.pressesBegan([Press(.rightArrow)], with: nil)
        run(0.7)
        try stage.go(to: "barScanning")
        XCTAssertTrue(stage.picture === picture)
        XCTAssertTrue(picture.isFocused)
        XCTAssertTrue(picture.canBecomeFocused)
        XCTAssertNil(stage.focus)
        XCTAssertTrue(stage.pads.allSatisfy { !$0.canBecomeFocused })
        XCTAssertEqual(try stage.buttons().filter(\.canBecomeFocused).count, 0)
        stage.controller.pressesEnded([Press(.rightArrow)], with: nil)
        run(1)
        XCTAssertEqual(stage.focus, .timeline)
        XCTAssertEqual(stage.sent, ["right down", "right held", "right up"])
        XCTAssertEqual(try stage.buttons().filter(\.canBecomeFocused).count, 4)
    }

    /** The first swipe brings the bar up under the finger, and goes on to move the marker. */
    func testTheSwipeThatBringsTheBarUpKeepsTheFocusUntilTheFingerIsUp() throws {
        let stage = try show("playing")
        let reader = stage.controller.reader
        reader.touched()
        reader.moved(CGPoint(x: 100, y: 0), speed: 500, across: 1920)
        try stage.go(to: "bar")
        XCTAssertTrue(stage.picture.isFocused)
        XCTAssertNil(stage.focus)
        reader.moved(CGPoint(x: 500, y: 0), speed: 500, across: 1920)
        XCTAssertNotNil(reader.marker)
        run(0.5)
        XCTAssertTrue(stage.picture.isFocused)
        reader.lifted()
        run(0.5)
        XCTAssertEqual(stage.focus, .timeline)
        XCTAssertNotNil(reader.marker)
    }

    /** A menu of the disc may come up while a key is held on the timeline: its end comes to nobody then. */
    func testATimelineThatGoesLetsItsKeysGo() throws {
        let stage = try show("bar")
        let reader = stage.controller.reader
        let timeline = try stage.pad("Timeline")
        timeline.pressesBegan([Press(.rightArrow)], with: nil)
        run(0.7)
        try stage.go(to: "barScanning")
        XCTAssertEqual(stage.focus, .timeline, "it keeps the focus while the key is down")
        XCTAssertTrue(try stage.pad("Timeline") === timeline)
        try stage.go(to: "menu")
        XCTAssertNil(timeline.window)
        XCTAssertFalse(reader.keepsFocus)
        XCTAssertTrue(stage.picture.isFocused)
        XCTAssertEqual(stage.sent, ["right down", "right held", "right up"])
        try stage.go(to: "bar")
        XCTAssertEqual(stage.focus, .timeline)
    }

    /** With the panel over it the bar is only drawn; until the panel has the focus itself, the picture has it. */
    func testABarUnderSomethingHasNoFocus() throws {
        let stage = try show("panelSound")
        XCTAssertNil(stage.focus)
        XCTAssertTrue(stage.picture.isFocused)
        XCTAssertTrue(stage.pads.allSatisfy { !$0.canBecomeFocused })
    }

    // MARK: what its places send

    func testTheTimelineHasTheReadersKeys() throws {
        let stage = try show("bar")
        let timeline = try stage.pad("Timeline")
        for (button, key) in [(UIPress.PressType.leftArrow, "left"), (.rightArrow, "right"), (.select, "select"), (.playPause, "playPause")] {
            stage.sent = []
            timeline.pressesBegan([Press(button)], with: nil)
            timeline.pressesEnded([Press(button)], with: nil)
            XCTAssertEqual(stage.sent, ["\(key) down", "\(key) up"])
        }
        stage.sent = []
        timeline.pressesBegan([Press(.upArrow)], with: nil)
        timeline.pressesEnded([Press(.upArrow)], with: nil)
        XCTAssertEqual(stage.sent, [], "it moves the focus")
        timeline.accessibilityIncrement()
        timeline.accessibilityDecrement()
        XCTAssertEqual(stage.sent, ["right down", "right up", "left down", "left up"])
    }

    func testTheChapterLineSkipsChaptersAndOpensThem() throws {
        let stage = try show("bar")
        let chapter = try stage.pad("Chapter 2")
        for (button, expected) in [(UIPress.PressType.leftArrow, ["skipChapter back"]), (.rightArrow, ["skipChapter on"]), (.select, ["panel chapters"]), (.playPause, ["playPause down", "playPause up"])] {
            stage.sent = []
            chapter.pressesBegan([Press(button)], with: nil)
            chapter.pressesEnded([Press(button)], with: nil)
            XCTAssertEqual(stage.sent, expected)
        }
        stage.sent = []
        chapter.accessibilityIncrement()
        chapter.accessibilityDecrement()
        XCTAssertEqual(stage.sent, ["skipChapter on", "skipChapter back"])
        XCTAssertFalse(stage.controller.reader.pressing)
    }

    // MARK: the timer

    func testTheBarHidesAfterFiveSecondsAloneAndNeverWithVoiceOver() {
        let clock = SteppedClock()
        var sent: [String] = []
        let timer = HideTimer(clock: clock) { sent.append(Self.words($0)) }
        timer.touched()
        clock.go(to: 10)
        XCTAssertEqual(sent, [], "the script has not said it may")
        timer.update(mayHide: true, voiceOver: false)
        clock.go(to: 14)
        timer.touched()
        // each state says it again, which is no touch
        timer.update(mayHide: true, voiceOver: false)
        clock.go(to: 18.9)
        XCTAssertEqual(sent, [])
        timer.update(mayHide: true, voiceOver: false)
        clock.go(to: 19)
        XCTAssertEqual(sent, ["hideControls"])

        sent = []
        timer.touched()
        clock.go(to: 22)
        timer.update(mayHide: false, voiceOver: false)
        clock.go(to: 40)
        XCTAssertEqual(sent, [])
        timer.update(mayHide: true, voiceOver: false)
        clock.go(to: 44.9)
        XCTAssertEqual(sent, [], "it counts from when the bar may hide again")
        clock.go(to: 45)
        XCTAssertEqual(sent, ["hideControls"])

        sent = []
        timer.touched()
        timer.update(mayHide: true, voiceOver: true)
        timer.touched()
        clock.go(to: 60)
        XCTAssertEqual(sent, [])
        timer.update(mayHide: true, voiceOver: false)
        timer.stop()
        timer.touched()
        clock.go(to: 80)
        XCTAssertEqual(sent, [])
    }

    func testABarLeftAloneAsksToBeHidden() throws {
        let stage = try show("bar")
        run(HideTimer.wait + 0.5)
        XCTAssertEqual(stage.sent, ["hideControls"])
        let paused = try show("barPaused")
        run(HideTimer.wait + 0.5)
        XCTAssertEqual(paused.sent, [])
    }

    /** Anything the viewer does counts, at four seconds as at none: the focus moved, a key, a finger on the surface. */
    func testAnythingDoneStartsTheWaitAgain() throws {
        let does: [(String, (Shown, UIWindow) throws -> Void)] = [
            ("the focus", { shown, _ in shown.move?(.button("sound")) }),
            ("a key", { _, window in try self.watch(window).pressesBegan([Press(.upArrow)], with: UIPressesEvent()) }),
            ("a finger", { _, window in try self.watch(window).touchesBegan([], with: UIEvent()) }),
        ]
        for (name, act) in does {
            let shown = Shown(try playing("bar"))
            let window = try put(shown.view)
            run(4)
            XCTAssertEqual(shown.focus, .timeline)
            try act(shown, window)
            run(2.5)
            XCTAssertEqual(shown.sent, [], name)
            run(3)
            XCTAssertEqual(shown.sent, ["hideControls"], name)
        }
    }

    private func watch(_ window: UIWindow) throws -> KeyWatch.Recognizer {
        try XCTUnwrap(window.gestureRecognizers?.lazy.compactMap { $0 as? KeyWatch.Recognizer }.first)
    }

    func testNothingSlidesWithReduceMotion() {
        XCTAssertNil(PlayerControls.slide(reduceMotion: true))
        XCTAssertNotNil(PlayerControls.slide(reduceMotion: false))
    }

    // MARK: VoiceOver

    func testWhatVoiceOverIsTold() throws {
        let bar = try XCTUnwrap(playing("bar").bar)
        XCTAssertEqual(spokenTime(bar), "6 seconds of 10 seconds, Chapter 2")
        XCTAssertEqual(spokenTime(try XCTUnwrap(playing("barPlain").bar)), "3 seconds of 10 seconds", "no chapter without chapters")
        XCTAssertEqual(spokenTime(try XCTUnwrap(playing("barScrubbing").bar)), "3 seconds of 10 seconds, Chapter 1", "the marker's")
        XCTAssertEqual(spokenTime(bar, paused: true), "Paused, 6 seconds of 10 seconds, Chapter 2")
        let scanning = try playing("barScanning")
        XCTAssertTrue(spokenTime(try XCTUnwrap(scanning.bar), paused: scanning.paused).hasPrefix("Scanning forward, ×2, "))
        XCTAssertTrue(try XCTUnwrap(show("barPaused").pad("Timeline").accessibilityValue).hasPrefix("Paused, "))
        XCTAssertEqual(spokenTime(try timed(761, of: 1443)), "12 minutes 41 seconds of 24 minutes, Chapter 2")
        XCTAssertEqual(spokenTime(try timed(3661, of: 9045)), "1 hour 1 minute 1 second of 2 hours 30 minutes, Chapter 2")
        XCTAssertEqual(spokenTime(try timed(0, of: 0)), "0 seconds of 0 seconds, Chapter 2")

        let stage = try show("bar")
        let timeline = try stage.pad("Timeline")
        XCTAssertEqual(timeline.accessibilityValue, "6 seconds of 10 seconds, Chapter 2")
        XCTAssertNil(timeline.accessibilityHint)
        for pad in stage.pads {
            XCTAssertTrue(pad.isAccessibilityElement)
            XCTAssertTrue(pad.accessibilityTraits.contains(.adjustable))
        }
        XCTAssertEqual(try show("barMasked").pad("Timeline").accessibilityHint, PlayerBarView.masked)
    }

    /** The words are the script's, which says them of a row. */
    func testTheReasonOfAMaskIsInTheScriptsWords() throws {
        let rows = try XCTUnwrap(playing("panelMasked").panel).tabs.flatMap(\.groups).flatMap(\.rows)
        XCTAssertTrue(rows.contains { !$0.available && $0.detail == PlayerBarView.masked })
    }

    func testTheBarIsAnnouncedOnceAsItComes() throws {
        let shown = Shown(try playing("playing"))
        _ = try put(shown.view)
        for name in ["playing", "bar", "barScrubbing", "barPaused", "panelSound", "bar"] {
            shown.go(to: try playing(name))
            run(0.3)
        }
        XCTAssertEqual(shown.said, ["Starfall Wanderer, Season 2, Episode 5: The Long Tunnel"])
        for name in ["playing", "barPlain"] {
            shown.go(to: try playing(name))
            run(0.3)
        }
        XCTAssertEqual(shown.said.count, 2)
        XCTAssertEqual(shown.said.last, "Lantern Road")
    }

    /** Each once as it comes, and again when it comes again. */
    func testAWaitAndANoticeAreReadOut() throws {
        let shown = Shown(try playing("playing"))
        _ = try put(shown.view)
        let states = [("Loading…", nil), ("Loading…", "Not here."), (nil, "Not here."), (nil, "Not there."), (nil, nil), (nil, "Not there.")] as [(String?, String?)]
        for (busy, message) in states {
            shown.go(to: try playing("playing") { ($0["busy"], $0["message"]) = (busy as Any? ?? NSNull(), message as Any? ?? NSNull()) })
            run(0.2)
        }
        XCTAssertEqual(shown.said, ["Loading…", "Not here.", "Not there.", "Not there."])
    }

    // MARK: the line

    func testATimeIsAlwaysSomewhereOnTheLine() throws {
        XCTAssertEqual(TimelineTrack.share(5, of: 10), 0.5)
        XCTAssertEqual(TimelineTrack.share(12, of: 10), 1)
        XCTAssertEqual(TimelineTrack.share(-1, of: 10), 0)
        XCTAssertEqual(TimelineTrack.share(5, of: 0), 0, "nothing plays yet")
        XCTAssertEqual(TimelineTrack.share(0, of: 0), 0)
    }

    /** The thumb's marker is ahead of the script's, which stands in only when there is none of the thumb's. */
    func testTheMarkerIsTheThumbs() throws {
        let reader = RemoteReader { _ in }
        reader.bar = try playing("bar").bar
        let scrubbing = try XCTUnwrap(playing("barScrubbing").bar)
        XCTAssertNil(TimelineTrack.marker(try XCTUnwrap(reader.bar), reader))
        XCTAssertEqual(TimelineTrack.marker(scrubbing, reader), 0.35)
        reader.touched()
        reader.moved(CGPoint(x: 1960, y: 0), speed: 0, across: 1920)
        XCTAssertEqual(try XCTUnwrap(TimelineTrack.marker(scrubbing, reader)), 0.65, accuracy: 0.001)
    }

    // MARK: help

    /** What lies over the picture, without the picture. */
    private struct Controls: View {
        let state: PlayingState
        let reader: RemoteReader
        var send: (Action) -> Void = { _ in }
        var announce: (String) -> Void = { _ in }
        var onFocus: (BarPlace?) -> Void = { _ in }
        /** Given what moves the focus. */
        var onReady: (@escaping (BarPlace?) -> Void) -> Void = { _ in }
        @FocusState private var focus: BarPlace?

        var body: some View {
            PlayerControls(state: state, reader: reader, focus: $focus, send: send, announce: announce)
                .onChange(of: focus) { _, now in onFocus(now) }
                .onAppear { onReady { focus = $0 } }
        }
    }

    /** That, from one state to the next, with what was announced and where the focus is. */
    @MainActor
    private final class Shown: ObservableObject {
        @Published private(set) var state: PlayingState
        var said: [String] = []
        var sent: [String] = []
        var focus: BarPlace?
        var move: ((BarPlace?) -> Void)?
        private let reader = RemoteReader { _ in }

        init(_ state: PlayingState) {
            self.state = state
            reader.bar = state.bar
        }

        func go(to state: PlayingState) {
            reader.bar = state.bar
            self.state = state
        }

        var view: some View { Screen(shown: self) }

        private struct Screen: View {
            @ObservedObject var shown: Shown
            var body: some View {
                Controls(state: shown.state, reader: shown.reader, send: { shown.sent.append(PlayerCase.words($0)) }, announce: { shown.said.append($0) }, onFocus: { shown.focus = $0 }, onReady: { shown.move = $0 })
            }
        }
    }

    /** The player's screen while something plays, and where its focus is. */
    @MainActor
    private final class Stage: ObservableObject {
        @Published var state: PlayingState
        var focus: BarPlace?
        var sent: [String] = []
        weak var window: UIWindow!
        let test: PlayerBarTests

        init(_ state: PlayingState, test: PlayerBarTests) { (self.state, self.test) = (state, test) }

        var controller: PlayerController { try! test.controller(window) }
        var picture: PlayerSurface { test.surfaces(window)[0] }
        var pads: [BarPad] { test.all(BarPad.self, in: window) }

        func pad(_ label: String) throws -> BarPad { try XCTUnwrap(pads.first { $0.accessibilityLabel == label }) }
        func go(to name: String) throws { go(to: try test.playing(name)) }
        func go(to state: PlayingState) {
            self.state = state
            test.run(1)
        }

        /** The buttons that can have the focus, as the focus system has them, from the left. */
        func buttons() throws -> [any UIFocusItem] {
            var found: [any UIFocusItem] = []
            func look(_ container: any UIFocusItemContainer) {
                for item in container.focusItems(in: CGRect(x: -5000, y: -5000, width: 20000, height: 20000)) {
                    // the picture and the bar's other places are views of the app's own
                    if item.canBecomeFocused, !(item is BarPad), !(item is PlayerSurface), !found.contains(where: { $0 === item }) { found.append(item) }
                    if let inner = item.focusItemContainer, inner !== container { look(inner) }
                }
            }
            look(try XCTUnwrap(window.focusItemContainer))
            return found.sorted { $0.frame.minX < $1.frame.minX }
        }
    }

    private struct Staged: View {
        @ObservedObject var stage: Stage
        var body: some View { PlayerView(state: stage.state, send: { stage.sent.append(PlayerCase.words($0)) }, onFocus: { stage.focus = $0 }) }
    }

    private func show(_ name: String) throws -> Stage { try show(playing(name)) }

    private func show(_ state: PlayingState) throws -> Stage {
        let stage = Stage(state, test: self)
        stage.window = try put(Staged(stage: stage))
        run(1)
        return stage
    }

    /** A recorded bar with its buttons changed, or taken away. */
    private func altered(_ name: String, _ change: ([String: Any]) -> [String: Any]?) throws -> PlayingState {
        try playing(name) { state in
            var bar = state["bar"] as? [String: Any] ?? [:]
            bar["buttons"] = (bar["buttons"] as? [[String: Any]])?.compactMap(change)
            state["bar"] = bar
        }
    }

    private func timed(_ at: Double, of length: Double) throws -> PlayerBar {
        try XCTUnwrap(playing("bar") { state in
            var bar = state["bar"] as? [String: Any] ?? [:]
            (bar["timeUs"], bar["durationUs"]) = (at * 1e6, length * 1e6)
            state["bar"] = bar
        }.bar)
    }
}
