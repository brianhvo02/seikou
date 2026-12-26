// SPDX-License-Identifier: LGPL-3.0-or-later
import XCTest

/**
 * The app from pairing to a film that goes on where it stopped, with nothing given to it but the remote's keys.
 * tvos/tools/sim-e2e.ts runs the two tests one after the other against the made-up NAS, sets what they read from the
 * environment, and checks the app's log and the places the NAS holds after each. Without it both are skipped.
 */
@MainActor
final class EndToEndRemoteTests: RemoteTestCase {
    /** Its first episode lasts four seconds, and the film on its second disc twelve. */
    private let title = "Starfall Wanderer"
    private let disc = "Vol.2"

    // MARK: the system's keyboard

    /** The keyboard's keys in reading order, and the one in focus, which is drawn larger than the others. */
    private func keys() throws -> (all: [XCUIElementSnapshot], focus: Int?) {
        // one snapshot of them all: asking for each takes seconds
        var all: [XCUIElementSnapshot] = []
        var left: [XCUIElementSnapshot] = [try app.keyboards.firstMatch.snapshot()]
        while let next = left.popLast() {
            if next.elementType == .key { all.append(next) }
            left += next.children.reversed()
        }
        return (all, all.firstIndex { $0.frame.height > 70 })
    }

    /** Moves to the key `label` with the arrows and chooses it. What it fails with does not name the key. */
    private func strike(_ label: String) throws {
        for _ in 0..<8 {
            let (all, focus) = try keys()
            guard let focus, let to = all.firstIndex(where: { $0.label.lowercased() == label.lowercased() }) else { return XCTFail("the keyboard is not as expected") }
            if focus == to {
                remote.press(.select)
                usleep(400_000)
                return
            }
            let down = all[to].frame.midY - all[focus].frame.midY
            if abs(down) > 20 {
                press(down > 0 ? .down : .up)
            } else {
                for _ in 0..<abs(to - focus) { remote.press(to > focus ? .right : .left) }
                usleep(400_000)
            }
        }
        XCTFail("a key of the keyboard was not reached")
    }

    private func type(_ text: String) throws {
        for character in text where character != "-" { try strike(String(character)) }
    }

    /** What the keyboard's own field holds. */
    private var typed: String { app.textViews.firstMatch.value as? String ?? "" }

    /** Chooses the keyboard's Done, which is below every row. */
    private func done() {
        for _ in 0..<5 where focused.label != "done" { press(.down) }
        isInFocus("done")
        press(.select)
    }

    // MARK: the two runs

    func testPairsByTypingACodeAndPlays() throws {
        guard let code = ProcessInfo.processInfo.environment["TYPED_CODE"] else { throw XCTSkip("no TYPED_CODE") }
        app.launch()
        XCTAssertTrue(app.staticTexts["Pair with a NAS"].waitForExistence(timeout: 40))
        sleep(1)
        XCTAssertTrue(focused.elementType == .textField, "the code's field has the focus")
        press(.select)
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10))

        // a code nobody gave out, with a slip on the way that is taken back across the dash
        try type("0000x")
        XCTAssertEqual(typed, "0000-X")
        try strike("delete")
        try strike("delete")
        XCTAssertEqual(typed, "000")
        try type("000000000")
        XCTAssertEqual(typed, "0000-0000-0000")
        done()
        let refused = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "That code didn't work.")).firstMatch
        XCTAssertTrue(refused.waitForExistence(timeout: 20), "a wrong code is refused")
        shot("e2e-refused")
        XCTAssertTrue(focused.elementType == .textField, "the field has the focus again")
        XCTAssertEqual(focused.value as? String, "0000-0000-0000")
        press(.down)
        isInFocus("Pair")
        press(.up)

        press(.select)
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10))
        sleep(1)
        for _ in 0..<12 { try strike("delete") }
        XCTAssertEqual(typed, "", "twelve deletions empty the field")
        try type(code)
        XCTAssertTrue(typed == code, "the field holds the code as it was given")
        // Done sends it: there is no need for Pair
        done()
        XCTAssertTrue(app.staticTexts["All titles"].waitForExistence(timeout: 40), "the library follows")
        sleep(3)
        shot("e2e-library")

        open(title)
        press(.right)
        isInFocus("1")
        play()
        // enough of it for its place to be saved
        usleep(1_200_000)
        shot("e2e-playing")
        leave(pausing: true)
        isInFocus("1")
        XCTAssertTrue((focused.value as? String ?? "").contains("watched"), "progress is shown: \(focused.value ?? "none")")

        goToDisc(disc)
        play()
        useTheControls()
        leave()
        isInFocus(disc)
        shot("e2e-title")
        XCTAssertEqual(app.state, .runningForeground)
    }

    /** On the film that plays, paused from the start on: skips, a chapter from the panel, and the question, answered with Keep playing. */
    private func useTheControls() {
        // the bar opens with the timeline in focus, where Select pauses
        press(.select)
        comesIntoFocus("Timeline")
        shot("e2e-disc-playing")
        press(.select)
        wait("the film is paused") { timelineSays.hasPrefix("Paused") }
        press(.left)
        wait("Left goes back to the start") { timelineSays == "Paused, 0 seconds of 12 seconds, Chapter 1" }
        press(.right)
        wait("Right goes on ten seconds") { timelineSays == "Paused, 10 seconds of 12 seconds, Chapter 3" }
        shot("e2e-bar")
        press(.down)
        for _ in 0..<6 where focused.label != "Chapters" { press(focused.label == "Pop-up menu" ? .right : .left) }
        isInFocus("Chapters")
        press(.select)
        comesIntoFocus("Chapter 3")
        XCTAssertTrue(focused.isSelected, "the chapter that plays is marked")
        shot("e2e-panel")
        press(.up)
        isInFocus("Chapter 2")
        press(.select)
        wait("the panel and the bar are gone, and the film is still paused") { pauseSign.exists && !timeline.exists && !app.buttons["Sound"].exists }
        press(.select)
        wait("the bar tells of the chapter's start") { timelineSays == "Paused, 4 seconds of 12 seconds, Chapter 2" }
        press(.menu)
        wait("Menu closes the bar") { !timeline.exists }
        XCTAssertFalse(question.exists, "and asks nothing yet")
        press(.menu)
        comesIntoFocus("Stop")
        shot("e2e-ask")
        press(.right)
        isInFocus("Keep playing")
        press(.select)
        wait("the player is there, paused") { !question.exists && pauseSign.exists && focused.identifier == "player" }
    }

    /** The pairing and the places are kept: `RESUME_AT` is the time (m:ss) the NAS has for the disc played before. */
    func testGoesOnFromTheSavedPlace() throws {
        guard let at = ProcessInfo.processInfo.environment["RESUME_AT"] else { throw XCTSkip("no RESUME_AT") }
        app.launch()
        XCTAssertTrue(app.staticTexts["All titles"].waitForExistence(timeout: 40), "it is still paired")
        XCTAssertTrue(app.staticTexts["Continue watching"].exists)
        sleep(3)
        open(title)
        press(.right)
        isInFocus("1")
        press(.select)
        sleep(3)
        isInFocus("Resume at")
        shot("e2e-sheet")
        press(.menu)
        sleep(1)
        isInFocus("1")

        goToDisc(disc)
        press(.select)
        sleep(3)
        shot("e2e-sheet-disc")
        isInFocus("Resume at \(at)")
        remote.press(.select)
        XCTAssertTrue(app.otherElements["player"].waitForExistence(timeout: 20))
        // it plays for long enough to tell its place from the one before
        sleep(3)
        shot("e2e-resumed")
        leave(pausing: true)
        shot("e2e-title-again")
    }
}
