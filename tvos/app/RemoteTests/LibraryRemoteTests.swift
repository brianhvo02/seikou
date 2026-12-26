// SPDX-License-Identifier: LGPL-3.0-or-later
import XCTest

/**
 * The library driven by the remote's keys, on the state in the file `STATE_FILE` names (tvos/tools/library-state.ts
 * writes one). With `SHOTS` naming a folder, the screen is written there along the way, what each second's frames took in
 * frames.txt, and the actions sent in sent.txt.
 */
@MainActor
final class LibraryRemoteTests: RemoteTestCase {
    private var state = Data()

    override func setUp() async throws {
        try await super.setUp()
        guard let file = ProcessInfo.processInfo.environment["STATE_FILE"] else { throw XCTSkip("no STATE_FILE") }
        state = try Data(contentsOf: URL(fileURLWithPath: file))
        try launch()
    }

    /** Starts the app on the state, with the card `focus` as the one to come back to, or with nothing to continue. */
    private func launch(focus: String? = nil, continuing: Bool = true) throws {
        var shown = try object()
        if !continuing { shown["continuing"] = [Any]() }
        if let focus { shown["focus"] = focus }
        try launch(shown)
    }

    private func object() throws -> [String: Any] { try XCTUnwrap(JSONSerialization.jsonObject(with: state) as? [String: Any]) }

    private func cards(_ list: String) throws -> [(id: String, name: String)] {
        try XCTUnwrap(object()[list] as? [[String: Any]]).map { (try XCTUnwrap($0["id"] as? String), try XCTUnwrap($0["name"] as? String)) }
    }

    /** The title the top of the screen describes, as it is read out. */
    private var lead: String { app.descendants(matching: .any).matching(identifier: "lead").firstMatch.label }

    func testMovesThroughTheWholeLibrary() {
        shot("1-start")
        let first = focused.label
        press(.right)
        XCTAssertNotEqual(focused.label, first)
        press(.left)
        press(.down)
        shot("2-first-row")
        press(.down)
        shot("3-second-row")
        let row = focused.label
        press(.right, 7)
        shot("4-rail")
        // entered at the title's own letter, L, so one down is S (the system does not say when a letter has the focus)
        press(.down)
        shot("5-letter")
        press(.left)
        shot("6-from-letter")
        XCTAssertTrue(focused.label.hasPrefix("Salt Road"), focused.label)
        press(.right)
        press(.up, 2)
        shot("7-tabs")
        XCTAssertEqual(focused.label, "Library")
        press(.right)
        shot("8-settings")
        press(.down)
        XCTAssertEqual(focused.label, "Unpair")
        press(.select)
        shot("9-unpair")
        press(.menu)
        press(.up)
        XCTAssertEqual(focused.label, "Settings")
        press(.left)
        press(.down)
        shot("10-back")
        XCTAssertNotEqual(focused.label, row)
    }

    func testLeftAloneTheTopStepsAndNothingBelowMoves() throws {
        let card = focused.label
        XCTAssertTrue(lead.hasPrefix(card), lead)
        sleep(10)
        shot("idle-1")
        let first = lead
        XCTAssertFalse(first.hasPrefix(card), "the top went on to another title")
        XCTAssertEqual(focused.label, card)
        sleep(8)
        shot("idle-2")
        XCTAssertNotEqual(lead, first)
        press(.right)
        shot("idle-3")
        XCTAssertNotEqual(focused.label, card)
        XCTAssertTrue(lead.hasPrefix(focused.label), "an arrow gives the top back to the card in focus: \(lead)")

        sleep(10)
        let shown = lead
        XCTAssertFalse(shown.hasPrefix(focused.label))
        press(.select)
        let sent = try XCTUnwrap(sent().last)
        XCTAssertEqual(sent["do"] as? String, "openTitle")
        let opened = try XCTUnwrap(cards("titles").first { $0.id == sent["id"] as? String })
        XCTAssertTrue(shown.hasPrefix(opened.name), "\(opened.name) opened with \(shown) on show")
    }

    func testComesBackToACardFarAlongContinueWatching() throws {
        let card = try cards("continuing")[14]
        try launch(focus: card.id)
        shot("continue-15")
        XCTAssertEqual(focused.label, card.name)
        press(.up)
        XCTAssertEqual(focused.label, "Library")
        press(.down)
        XCTAssertEqual(focused.label, card.name)
    }

    func testMenuGoesToTheTopAndFromThereLeaves() throws {
        let first = try XCTUnwrap(cards("continuing").first).name
        press(.down, 5)
        press(.right)
        XCTAssertNotEqual(focused.label, first)
        press(.menu)
        sleep(1)
        shot("menu-top")
        XCTAssertEqual(app.state, .runningForeground)
        XCTAssertEqual(focused.label, first)
        // the heading stands right under the top of the screen
        XCTAssertEqual(app.staticTexts["Continue watching"].frame.midY, 660, accuracy: 25)
        press(.right, 3)
        press(.menu)
        XCTAssertEqual(focused.label, first)
        press(.menu)
        let left = expectation(for: NSPredicate { app, _ in (app as? XCUIApplication)?.state != .runningForeground }, evaluatedWith: app)
        wait(for: [left], timeout: 15)
        shot("menu-left")
    }

    func testMenuGoesToTheFirstTitleWithNothingToContinue() throws {
        try launch(continuing: false)
        press(.down, 5)
        press(.menu)
        sleep(1)
        shot("menu-top-titles")
        XCTAssertEqual(app.state, .runningForeground)
        XCTAssertEqual(focused.label, try XCTUnwrap(cards("titles").first).name)
        XCTAssertEqual(app.staticTexts["All titles"].frame.midY, 660, accuracy: 25)
        press(.menu)
        let left = expectation(for: NSPredicate { app, _ in (app as? XCUIApplication)?.state != .runningForeground }, evaluatedWith: app)
        wait(for: [left], timeout: 15)
        shot("menu-left")
    }

    func testHoldingAKeyKeepsScrolling() throws {
        let calls = try calls()
        remote.press(.right, forDuration: 5)
        shot("held-right")
        press(.down)
        remote.press(.down, forDuration: 12)
        shot("held-down")
        // a short hold leaves it on its way, and it has to come to rest on a row
        remote.press(.up, forDuration: 2)
        sleep(2)
        shot("held-up")
        XCTAssertTrue(focused.exists)
        XCTAssertEqual(try self.calls(), calls, "moving about asks the script nothing")
        XCTAssertEqual(try sent().count, 0, "and sends nothing")
    }

    /** How many calls the script has had, as the app last wrote it. */
    private func calls() throws -> Int { try XCTUnwrap(lastLine("frames.txt").split(separator: " ").last.flatMap { Int($0) }) }
}
