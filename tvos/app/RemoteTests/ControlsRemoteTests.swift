// SPDX-License-Identifier: LGPL-3.0-or-later
import XCTest

/**
 * The player's controls on films that play, with the script and the player running: each test needs the made-up NAS
 * (`pair`). The films are ten to twenty seconds long, so a test does what it has to on a playing one quickly, or pauses it.
 * What the controls look like and send is tested on states from a file (PlayerRemoteTests).
 */
@MainActor
final class ControlsRemoteTests: RemoteTestCase {
    /** Plays a disc of a title from its beginning, or what its main button plays. */
    private func start(_ title: String, edition: String? = nil, _ disc: String? = nil) throws {
        try pair()
        open(title)
        if let edition {
            for _ in 0..<3 where !focused.label.hasPrefix(edition) { press(.down) }
            isInFocus(edition)
            press(.select)
            wait("the edition is chosen") { focused.isSelected }
        }
        if let disc { goToDisc(disc) }
        play()
    }

    func testSelectShowsTheBarWhichHidesAndBackAsks() throws {
        // twenty seconds, the longest there is
        try start("Paper Kite", edition: "US", "Vol.1")
        press(.select)
        comesIntoFocus("Timeline")
        let up = Date()
        // nothing but the 5 s with no key hides it
        wait("the bar hides by itself", timeout: 9) { !timeline.exists }
        XCTAssertGreaterThan(Date().timeIntervalSince(up), 3.5)
        wait("the picture has the keys again") { focused.identifier == "player" }
        XCTAssertFalse(question.exists)
        // Back asks, and Back again has the film play on, which it did all the while
        press(.menu)
        comesIntoFocus("Stop")
        XCTAssertFalse(pauseSign.exists)
        press(.menu)
        wait("the question is gone") { !question.exists && focused.identifier == "player" }
        press(.up)
        comesIntoFocus("Timeline")
        XCTAssertFalse(timelineSays.hasPrefix("Paused"))
        playsOn()
        leave(pausing: true)
    }

    func testRightHeldScansUntilItIsLetGo() throws {
        try start("Starfall Wanderer", "Vol.2")
        XCTAssertFalse(timeline.exists)
        var during = ""
        hold(.right, 1.5, lookingAt: 1.2) {
            during = self.timelineSays
            self.shot("controls-scan")
        }
        XCTAssertTrue(during.hasPrefix("Scanning forward, ×2, "), "in the middle of the press the timeline said: \(during)")
        wait("the scan ends with the key") { timeline.exists && !timelineSays.contains("Scanning") }
        XCTAssertFalse(timelineSays.hasPrefix("Paused"), timelineSays)
        playsOn()
        leave(pausing: true)
    }

    func testThePanelChangesTheSoundTheSubtitlesAndTheQuality() throws {
        try start("Amber Signal")
        // held still, so that what a choice does to the time and to the pause can be read
        press(.select)
        comesIntoFocus("Timeline")
        press(.playPause)
        wait("the film is paused") { timelineSays.hasPrefix("Paused") }
        let time = seconds
        press(.menu)
        wait("the bar is gone") { !timeline.exists }

        // with nothing up, Down opens the panel at its tabs
        press(.down)
        comesIntoFocus("Chapters")
        for tab in ["Sound", "Subtitles", "Quality"] {
            press(.right)
            isInFocus(tab)
        }
        for tab in ["Subtitles", "Sound"] {
            press(.left)
            isInFocus(tab)
        }
        // it opens on the sound in use, which an earlier run may have chosen: the NAS keeps a disc's sound
        press(.down)
        wait("the sound in use has the focus") { focused.exists && focused.isSelected }
        if focused.label.hasPrefix("2. English") { choose(.up, "1. English") }
        choose(.down, "2. English")
        shot("controls-sound")

        // Right in a list goes to the next tab's list
        press(.right)
        wait("the subtitles are off") { row("Off").isSelected }
        choose(.down, "English")
        choose(.down, "Japanese")
        choose(.up, "Off", times: 2)
        shot("controls-subtitles")

        press(.right)
        wait("the disc plays as it is") { row("Original").isSelected }
        choose(.down, "1080p · ", within: 30)
        wait("the switch is over", timeout: 30) { !words("Switching").exists }
        shot("controls-quality")

        // Back closes the panel and asks nothing; the time and the pause are as they were
        press(.menu)
        wait("the panel is gone") { !app.buttons["Chapters"].exists }
        XCTAssertFalse(question.exists)
        XCTAssertTrue(pauseSign.exists)
        press(.select)
        comesIntoFocus("Timeline")
        XCTAssertTrue(timelineSays.hasPrefix("Paused"), timelineSays)
        XCTAssertEqual(seconds, time)
        press(.playPause)
        playsOn()
        leave(pausing: true)
    }

    func testAMenuOfTheDiscHasTheKeysAndHoldingSelectOpensThePopUp() throws {
        try start("Harbor Bell")
        // a disc's menu is a picture, which the test cannot read: it is up well within three seconds
        sleep(3)
        // nothing of the player's comes over it
        for key in [XCUIRemote.Button.down, .right, .up] {
            press(key)
            XCTAssertFalse(timeline.exists)
            XCTAssertFalse(app.buttons["Chapters"].exists)
        }
        // its first button plays the film, eight seconds of it (again no state to wait for)
        press(.select)
        sleep(1)
        remote.press(.select, forDuration: 1)
        press(.up)
        shot("controls-popup")
        XCTAssertFalse(timeline.exists, "the pop-up has the keys")
        press(.menu)
        XCTAssertFalse(question.exists, "Back closes the pop-up")
        press(.up)
        comesIntoFocus("Timeline")
        leave(pausing: true)
    }

    func testLeavingTheAppInTheMiddleOfAFilmAndOfAHoldLeavesNothingStuck() throws {
        try start("Starfall Wanderer", "Vol.2")
        let other = XCUIApplication(bundleIdentifier: "com.apple.TVSettings")
        defer { other.terminate() }
        press(.select)
        comesIntoFocus("Timeline")
        let left = try XCTUnwrap(seconds)
        other.activate()
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 10) || app.state == .runningBackgroundSuspended)
        // long enough away for a film that ran on to be well past the margin
        sleep(4)
        app.activate()
        comesBackPaused()
        // it plays until the other app is in front
        let back = try XCTUnwrap(seconds)
        XCTAssertTrue((left...left + 3).contains(back), "left at \(left) s, back at \(back) s")
        press(.playPause)
        playsOn()

        // back to its start: the film has twelve seconds, and must have some left to play on after the scan
        press(.left)
        // the test's Home is not taken while a key is down, so another app comes up instead
        var during = ""
        hold(.right, 2.5, lookingAt: 1.2) {
            during = self.timelineSays
            other.activate()
        }
        XCTAssertTrue(during.hasPrefix("Scanning forward, "), "as the app was left the timeline said: \(during)")
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 10) || app.state == .runningBackgroundSuspended)
        app.activate()
        comesBackPaused()
        press(.playPause)
        playsOn()
        leave(pausing: true)
    }

    /** Back from another app: the film waits where it was, and nothing goes on scanning. */
    private func comesBackPaused(line: UInt = #line) {
        wait("the app is back with its film", timeout: 15, line: line) { app.state == .runningForeground && (pauseSign.exists || timelineSays.hasPrefix("Paused")) }
        if !timeline.exists { press(.select) }
        wait("the film waits", line: line) { timelineSays.hasPrefix("Paused") }
        let time = seconds
        // a key pressed as the app still comes to the front does nothing, and no state tells when that is over
        sleep(1)
        XCTAssertEqual(seconds, time, "the film stands still", line: line)
    }

    private func row(_ start: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@ AND NOT label IN {'Chapters', 'Sound', 'Subtitles', 'Quality'}", start)).firstMatch
    }

    private func words(_ text: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
    }

    /**
     * Goes to a row of the panel's list and chooses it: it is the one in use, and the panel stays open. It is not asked
     * for the focus: after a change of the sound the row is drawn with it, but the simulator does not name it.
     */
    private func choose(_ way: XCUIRemote.Button, _ start: String, times: Int = 1, within timeout: TimeInterval = 5, line: UInt = #line) {
        press(way, times)
        press(.select)
        wait("\(start) is in use", timeout: timeout, line: line) { row(start).isSelected }
        XCTAssertTrue(app.buttons["Chapters"].exists, "the panel stays open", line: line)
    }
}
