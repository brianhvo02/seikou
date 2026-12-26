// SPDX-License-Identifier: LGPL-3.0-or-later
import SwiftUI
import XCTest
@testable import Seikou

/** The panel over what plays and the question before it stops: how they look, and where the focus goes as they come and go. */
@MainActor
final class PlayerPanelTests: PlayerScreenCase {
    // MARK: what they look like, over a picture that is hard to read on

    func testTheChapters() throws { try draw("panelChapters") }
    func testTheSound() throws { try draw("panelSound") }
    func testTheSubtitles() throws { try draw("panelSubtitles") }
    func testTheQualities() throws { try draw("panelQuality") }
    func testATabWithNothingInIt() throws { try draw("panelEmpty") }
    func testAListTheDiscMasks() throws { try draw("panelMasked") }
    func testTheQualityChanging() throws { try draw("switching") }
    func testTheQuestion() throws { try draw("ask") }

    func testTheLongReasons() throws {
        try draw("panelUnplayable")
        try draw("panelUnplayable", as: "panelUnplayableSubtitles") { Self.panel(&$0) { $0["tab"] = "subtitles" } }
    }

    /** A wait and a notice at once, neither over the rows. */
    func testTheWordsStandClearOfTheRows() throws {
        try draw("switching", as: "panelWords") { $0["message"] = "The disc doesn't allow this here." }
    }

    /** More chapters than show, the one that plays among them. */
    func testALongList() throws { try draw("panelChapters", as: "panelLong", Self.long) }

    /** The focus is on the last row that can be had, and those after it are in sight. */
    func testWhatCannotBeHadAtTheEndOfAListIsSeen() throws {
        try draw("panelUnplayable", as: "panelUnplayableEnd") { state in
            Self.panel(&state) { $0["tab"] = "subtitles" }
            Self.rows(&state, of: "subtitles") { $0.map { $0.merging(["shown": $0["key"] as? String == "subtitle:2"]) { $1 } } }
        }
    }

    /** Play/Pause works in the panel and in the question, and with no bar in sight each shows what it did. */
    func testAPausedFilmIsMarkedInThePanelAndTheQuestion() throws {
        try draw("panelChapters", as: "panelPaused") { ($0["paused"], $0["bar"]) = (true, NSNull()) }
        try draw("switching", as: "panelPausedSwitching") { ($0["paused"], $0["bar"]) = (true, NSNull()) }
        try draw("ask", as: "askPaused") { $0["paused"] = true }
    }

    /** A long name is cut before the reason, and a long title has two lines. */
    func testLongWords() throws {
        let long = "The Glass Orchard and the Lantern Keepers of the Northern Road"
        try draw("panelSound", as: "panelLongLabel") { state in
            Self.rows(&state, of: "sound") { rows in
                rows.enumerated().map { at, row in
                    row.merging(["label": "\(at + 1). English · TrueHD (multichannel), commentary: \(long)"].merging(at == 0 ? [:] : ["available": false, "detail": "Not playable on Apple TV yet"]) { $1 }) { $1 }
                }
            }
        }
        try draw("ask", as: "askLong") { state in
            state["ask"] = (state["ask"] as? [String: Any])?.merging(["line": "\(long), and What They Found There"]) { $1 }
        }
    }

    private func draw(_ name: String, as picture: String? = nil, line: UInt = #line, _ change: (inout [String: Any]) -> Void = { _ in }) throws {
        UIView.setAnimationsEnabled(false)
        defer { UIView.setAnimationsEnabled(true) }
        let state = try playing(name, change)
        let view = ZStack {
            LinearGradient(colors: [.white, Color(white: 0.6)], startPoint: .leading, endPoint: .trailing)
            Controls(state: state)
        }
        Snapshot.assert(view, named: "player-\(picture ?? name)", after: 1.5, focused: true, line: line)
    }

    private struct Controls: View {
        let state: PlayingState
        @State private var reader = RemoteReader { _ in }
        @FocusState private var focus: BarPlace?
        var body: some View { PlayerControls(state: state, reader: reader, focus: $focus, send: { _ in }, announce: { _ in }) }
    }

    private static func panel(_ state: inout [String: Any], _ change: (inout [String: Any]) -> Void) {
        var panel = state["panel"] as? [String: Any] ?? [:]
        change(&panel)
        state["panel"] = panel
    }

    /** The rows of the tab `name` of a recorded state, changed. */
    private static func rows(_ state: inout [String: Any], of name: String, _ change: ([[String: Any]]) -> [[String: Any]]) {
        panel(&state) { panel in
            panel["tabs"] = (panel["tabs"] as? [[String: Any]])?.map { tab in
                guard tab["tab"] as? String == name, let groups = tab["groups"] as? [[String: Any]] else { return tab }
                return tab.merging(["groups": groups.map { $0.merging(["rows": change($0["rows"] as? [[String: Any]] ?? [])]) { $1 } }]) { $1 }
            }
        }
    }

    private static func long(_ state: inout [String: Any]) {
        rows(&state, of: "chapters") { _ in
            (0..<30).map { ["key": "chapter:\($0)", "label": "Chapter \($0 + 1)", "detail": "\($0 * 4):30", "shown": $0 == 20, "available": true, "action": ["do": "chapter", "index": $0]] }
        }
    }

    // MARK: the size

    func testThePanelStaysInTheUpperHalf() throws {
        for change in [{ _ in }, Self.long] as [(inout [String: Any]) -> Void] {
            let panel = try XCTUnwrap(playing("panelChapters", change).panel)
            let height = UIHostingController(rootView: PlayerPanelView(panel: panel, send: { _ in })).sizeThatFits(in: CGSize(width: 1920, height: 1080)).height
            XCTAssertLessThanOrEqual(height, 540)
            XCTAssertGreaterThan(height, 200)
        }
    }

    // MARK: what is in sight

    /** Whether the row `at` of the tab that is shown is whole inside the list. */
    private func inSight(_ at: Int, _ stage: Stage) throws -> Bool {
        let list = try XCTUnwrap(all(UIScrollView.self, in: stage.window).first)
        // rows are 54 points high and 4 apart
        let (top, seen) = (CGFloat(at) * 58, list.bounds)
        return top >= seen.minY && top + 54 <= seen.maxY
    }

    /** With the focus on the tab nothing but the list itself brings the chapter that plays into sight. */
    func testTheChapterThatPlaysIsInSightFromTheTabs() throws {
        func state(at tab: String, inList: Bool) throws -> PlayingState {
            try playing("panelChapters") { state in
                Self.long(&state)
                Self.panel(&state) { ($0["inList"], $0["tab"]) = (inList, tab) }
            }
        }
        let stage = try show(state(at: "chapters", inList: false))
        XCTAssertEqual(stage.panel, .tab(.chapters))
        XCTAssertTrue(try inSight(20, stage))
        XCTAssertFalse(try inSight(0, stage))
        for inList in [false, true] {
            stage.go(to: try state(at: "sound", inList: inList))
            XCTAssertTrue(try inSight(0, stage))
            stage.go(to: try state(at: "chapters", inList: inList))
            XCTAssertEqual(stage.panel, inList ? .row("chapter:20") : .tab(.chapters))
            XCTAssertTrue(try inSight(20, stage))
        }
    }

    /** Rows that can't be had are passed over, so the ones at both ends come into sight with their neighbour. */
    func testTheEndsOfALongListComeIntoSight() throws {
        for (shown, end) in [(3, 0), (26, 29)] {
            let stage = try show(playing("panelChapters") { state in
                Self.long(&state)
                Self.rows(&state, of: "chapters") { rows in
                    rows.enumerated().map { at, row in row.merging(["shown": at == shown, "available": (3...26).contains(at)]) { $1 } }
                }
            })
            XCTAssertEqual(stage.panel, .row("chapter:\(shown)"))
            XCTAssertTrue(try inSight(shown, stage))
            XCTAssertTrue(try inSight(end, stage))
        }
    }

    // MARK: where the focus goes

    /** The panel as a swipe down over the film opens it: at its tabs, with no bar. */
    private func fromTheFilm(at tab: PanelTab = .chapters) throws -> PlayingState {
        try playing("panelChapters") { state in
            state["bar"] = NSNull()
            Self.panel(&state) { ($0["inList"], $0["tab"]) = (false, tab.rawValue) }
        }
    }

    /** The tabs that can have the focus: the buttons no wider than a word. */
    private func tabs(_ stage: Stage) throws -> [any UIFocusItem] { try stage.buttons().filter { $0.frame.width < 1000 } }
    private func rows(_ stage: Stage) throws -> [any UIFocusItem] { try stage.buttons().filter { $0.frame.width >= 1000 } }

    func testThePanelOpensOnTheRowInUseFromAButtonAndOnTheTabsFromTheFilm() throws {
        for (name, key) in [("panelChapters", "chapter:1"), ("panelSound", "sound:1"), ("panelSubtitles", "subtitle:off"), ("panelQuality", "level:original")] {
            let stage = try show("bar")
            try stage.go(to: name)
            XCTAssertEqual(stage.panel, .row(key))
            XCTAssertNil(stage.focus)
            XCTAssertFalse(stage.picture.canBecomeFocused)
            XCTAssertEqual(stage.sent, [])
        }
        let stage = try show("playing")
        stage.go(to: try fromTheFilm())
        XCTAssertEqual(stage.panel, .tab(.chapters))
        try stage.go(to: "playing")
        XCTAssertTrue(stage.picture.isFocused)
    }

    func testAListWithNothingToChooseLeavesTheFocusOnItsTab() throws {
        for name in ["panelMasked", "panelEmpty"] {
            let stage = try show(name)
            XCTAssertEqual(stage.panel, .tab(.chapters))
            XCTAssertEqual(try rows(stage).count, 0)
        }
    }

    /** From a tab all the others are reached, and of its rows the one in use. The remote's tests move along them. */
    func testATabInFocusOffersTheOthersAndItsRowInUse() throws {
        let stage = try show(fromTheFilm())
        for tab in [PanelTab.sound, .subtitles, .quality, .chapters] {
            stage.go(to: try fromTheFilm(at: tab))
            XCTAssertEqual(stage.panel, .tab(tab))
            XCTAssertEqual(try tabs(stage).count, 4)
            XCTAssertEqual(try rows(stage).count, 1)
        }
        XCTAssertEqual(stage.sent, [])
    }

    func testAMaskedRowIsPassedOver() throws {
        // of four qualities one is not to be had
        let stage = try show("panelQuality")
        XCTAssertEqual(try rows(stage).count, 3)
        XCTAssertEqual(try tabs(stage).count, 1, "up from the rows is their own tab")
        // the one in use may be one of those
        XCTAssertEqual(try show("panelUnplayable").panel, .row("level:h264-1080"))
    }

    func testTheFocusComesBackToTheButtonThatOpenedThePanel() throws {
        let stage = try show("bar")
        for (name, tab) in [("panelSound", "sound"), ("panelQuality", "quality"), ("panelChapters", "chapters")] {
            try stage.go(to: name)
            XCTAssertNil(stage.focus)
            try stage.go(to: "bar")
            XCTAssertEqual(stage.focus, .button(tab))
        }
        // a bar that comes up anew starts at its timeline
        try stage.go(to: "playing")
        try stage.go(to: "bar")
        XCTAssertEqual(stage.focus, .timeline)
    }

    func testTheMarkMovesAndTheFocusStaysAfterAChoice() throws {
        let stage = try show("panelSubtitles")
        stage.go(to: try playing("panelSubtitles") { state in
            Self.rows(&state, of: "subtitles") { $0.map { $0.merging(["shown": $0["key"] as? String == "subtitle:2"]) { $1 } } }
        })
        XCTAssertEqual(stage.panel, .row("subtitle:off"))
        // the quality changes with the focus where it was, too
        let quality = try show("panelQuality")
        try quality.go(to: "switching")
        XCTAssertEqual(quality.panel, .row("level:original"))
    }

    /** Another playlist may come under the panel, without the track in focus. */
    func testARowThatGoesHandsTheFocusOn() throws {
        let stage = try show("panelSound")
        stage.go(to: try playing("panelSound") { state in Self.rows(&state, of: "sound") { Array($0.dropFirst()) } })
        XCTAssertEqual(stage.panel, .row("sound:2"))
        stage.go(to: try playing("panelSound") { state in Self.rows(&state, of: "sound") { $0.map { $0.merging(["available": false]) { $1 } } } })
        XCTAssertEqual(stage.panel, .tab(.sound))
    }

    /** Down opens the panel as it goes down: the picture keeps the focus until the key is up. */
    func testThePressThatOpensThePanelKeepsTheFocusUntilItsEnd() throws {
        let stage = try show("playing")
        stage.controller.pressesBegan([Press(.downArrow)], with: nil)
        stage.go(to: try fromTheFilm())
        XCTAssertTrue(stage.picture.isFocused)
        XCTAssertNil(stage.panel)
        XCTAssertEqual(try stage.buttons().count, 0)
        stage.controller.pressesEnded([Press(.downArrow)], with: nil)
        run(1)
        XCTAssertEqual(stage.panel, .tab(.chapters))
        XCTAssertEqual(stage.sent, ["down down", "down up"])
    }

    private func asked(over name: String) throws -> PlayingState {
        let ask = try recorded("player", "ask")["ask"]
        return try playing(name) { $0["ask"] = ask }
    }

    func testTheQuestionStartsAtStopAndLeavesTheFocusWhereItWas() throws {
        // over a button of the bar
        let stage = try show("panelSound")
        try stage.go(to: "bar")
        XCTAssertEqual(stage.focus, .button("sound"))
        stage.go(to: try asked(over: "bar"))
        XCTAssertEqual(stage.ask, "stop")
        XCTAssertNil(stage.focus)
        XCTAssertFalse(stage.picture.canBecomeFocused)
        XCTAssertEqual(try stage.buttons().count, 2, "nothing under it")
        XCTAssertTrue(stage.pads.allSatisfy { !$0.canBecomeFocused })
        try stage.go(to: "bar")
        XCTAssertEqual(stage.focus, .button("sound"))
        // over the panel, away from the row in use
        stage.go(to: try playing("panelSound") { state in Self.rows(&state, of: "sound") { $0.map { $0.merging(["shown": $0["key"] as? String == "sound:2"]) { $1 } } } })
        try stage.go(to: "panelSound")
        XCTAssertEqual(stage.panel, .row("sound:2"))
        stage.go(to: try asked(over: "panelSound"))
        XCTAssertEqual(stage.ask, "stop")
        XCTAssertNil(stage.panel)
        XCTAssertEqual(try stage.buttons().count, 2)
        try stage.go(to: "panelSound")
        XCTAssertEqual(stage.panel, .row("sound:2"))
        // over a disc's menu
        let menu = try show("menu")
        menu.go(to: try asked(over: "menu"))
        XCTAssertEqual(menu.ask, "stop")
        try menu.go(to: "menu")
        XCTAssertTrue(menu.picture.isFocused)
        XCTAssertEqual(stage.sent + menu.sent, [])
    }

    func testNothingIsLeftWithoutFocus() throws {
        let stage = try show("panelQuality")
        let picture = stage.picture
        stage.go(to: try asked(over: "panelQuality"))
        XCTAssertEqual(stage.ask, "stop")
        try stage.go(to: "playing")
        XCTAssertTrue(stage.picture.isFocused)
        XCTAssertTrue(stage.picture === picture)
        XCTAssertEqual(try stage.buttons().count, 0)
        try stage.go(to: "panelQuality")
        try stage.go(to: "menu")
        XCTAssertTrue(stage.picture.isFocused)
    }

    // MARK: VoiceOver

    func testThePanelAndTheQuestionAreAnnounced() throws {
        var said: [String] = []
        let panel = try XCTUnwrap(playing("panelSound").panel)
        _ = try put(PlayerPanelView(panel: panel, send: { _ in }, announce: { said.append($0) }))
        run(0.5)
        XCTAssertEqual(said, ["Sound"])
        // on a tab, the tab says itself
        let empty = try XCTUnwrap(playing("panelEmpty").panel)
        _ = try put(PlayerPanelView(panel: empty, send: { _ in }, announce: { said.append($0) }))
        run(0.5)
        XCTAssertEqual(said, ["Sound"])
        let ask = try XCTUnwrap(playing("ask").ask)
        _ = try put(PlayerAskView(ask: ask, send: { _ in }, announce: { said.append($0) }))
        run(0.5)
        XCTAssertEqual(said, ["Sound", "Stop playing?, Starfall Wanderer, Stop, Keep playing"])
    }
}
