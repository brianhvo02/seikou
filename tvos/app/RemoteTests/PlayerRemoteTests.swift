// SPDX-License-Identifier: LGPL-3.0-or-later
import XCTest

/** The sheet before something plays and the player's screen, driven by the remote's keys, on the states in player-states.json. */
@MainActor
final class PlayerRemoteTests: RemoteTestCase {
    private func start(_ kind: String, _ name: String) throws { try launch(state(kind, name)) }

    private func state(_ kind: String, _ name: String) throws -> [String: Any] {
        let file = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "player-states", withExtension: "json"))
        let all = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: [String: [String: Any]]])
        return try XCTUnwrap(all[kind]?[name])
    }

    private func kinds() throws -> [String] { try sent().map { ($0["key"] ?? $0["level"] ?? $0["do"]) as? String ?? "?" } }

    func testTheSheetsChoicesAndQualitiesAreReachedAndChosen() throws {
        try start("sheet", "resume")
        shot("sheet")
        isInFocus("Resume at 13:00")
        press(.select)
        press(.down)
        isInFocus("Start from beginning")
        press(.select)
        press(.down)
        isInFocus("Original")
        press(.down)
        isInFocus("1080p")
        press(.select)
        press(.up, 3)
        isInFocus("Resume")
        XCTAssertEqual(try kinds(), ["resume", "startOver", "h264-1080"])
    }

    /** Menu goes back from every sheet, also one with nothing to choose, and never leaves the app. */
    func testMenuGoesBackFromTheSheet() throws {
        for name in ["resume", "checking", "opening", "unplayable", "overLibrary"] {
            try start("sheet", name)
            press(.menu)
            sleep(1)
            XCTAssertEqual(try kinds(), ["back"], name)
            XCTAssertEqual(app.state, .runningForeground, name)
        }
    }

    /** The words of a script that has stopped leave Menu to the system. */
    func testMenuLeavesTheAppOnceTheScriptHasStopped() throws {
        let file = folder.appendingPathComponent("state.json")
        let state: [String: Any] = ["screen": "starting", "message": "Seikō stopped responding. Close the app and open it again."]
        try JSONSerialization.data(withJSONObject: state).write(to: file)
        app.launchArguments = ["--state-file", file.path]
        app.launch()
        XCTAssertTrue(app.staticTexts.firstMatch.waitForExistence(timeout: 20))
        sleep(2)
        shot("stopped")
        press(.menu)
        let left = expectation(for: NSPredicate { app, _ in (app as? XCUIApplication)?.state != .runningForeground }, evaluatedWith: app)
        wait(for: [left], timeout: 15)
    }

    /** Each button once, down and then up, whatever is on the screen; Menu too, which must not leave the app. */
    func testEveryButtonReachesThePlayer() throws {
        for name in ["opening", "playing", "pausedMenu"] {
            try start("player", name)
            for key in [XCUIRemote.Button.up, .down, .left, .right, .select, .playPause, .menu, .up, .menu] { press(key) }
            let told = try sent().map { [$0["key"] ?? $0["do"], $0["phase"]].compactMap { $0 as? String }.joined(separator: " ") }
            let keys = ["up", "down", "left", "right", "select", "playPause"].flatMap { ["\($0) down", "\($0) up"] }
            XCTAssertEqual(told, keys + ["back", "up down", "up up", "back"], name)
            XCTAssertEqual(app.state, .runningForeground, name)
        }
    }

    /** A key kept down is told as held; in a disc's menu it is not. */
    func testAHeldKeyIsTold() throws {
        for (name, phases) in [("playing", ["down", "held", "up"]), ("menu", ["down", "up"])] {
            try start("player", name)
            for key in [XCUIRemote.Button.right, .select] { remote.press(key, forDuration: 1.5) }
            sleep(1)
            let told = try sent().map { [$0["key"] ?? $0["do"], $0["phase"]].compactMap { $0 as? String }.joined(separator: " ") }
            XCTAssertEqual(told, ["right", "select"].flatMap { key in phases.map { "\(key) \($0)" } }, name)
        }
    }

    private func told() throws -> [String] {
        try sent().map { [$0["key"] ?? $0["do"], $0["phase"] ?? $0["tab"] ?? ($0["forward"] as? Bool).map { "\($0)" }].compactMap { $0 as? String }.joined(separator: " ") }
    }

    /** Right held over the film brings the bar up in the middle of the press, which has to end with the key all the same. */
    func testAHeldKeyEndsAfterItBroughtTheBarUp() throws {
        try start("player", "playing")
        XCTAssertEqual(focused.identifier, "player")
        let (bar, file) = (try JSONSerialization.data(withJSONObject: state("player", "barScanning")), folder.appendingPathComponent("state.json"))
        // the press keeps this thread
        DispatchQueue.global().asyncAfter(deadline: .now() + 0.9) { try? bar.write(to: file, options: .atomic) }
        remote.press(.right, forDuration: 3)
        sleep(1)
        shot("bar-after-hold")
        XCTAssertEqual(try told(), ["right down", "right held", "right up"])
        isInFocus("Timeline")
        // the timeline has the keys now, a hold among them
        remote.press(.left, forDuration: 1.5)
        sleep(1)
        XCTAssertEqual(try told().suffix(3), ["left down", "left held", "left up"])
        try write(state("player", "playing"))
        sleep(1)
        XCTAssertEqual(focused.identifier, "player")
        press(.up)
        XCTAssertEqual(try told().suffix(2), ["up down", "up up"])
    }

    func testTheBarsPlacesAreReached() throws {
        // it has every button, and stays up while nothing is pressed
        try start("player", "barMasked")
        isInFocus("Timeline")
        press(.up)
        isInFocus("Chapter 1")
        shot("bar-chapter")
        press(.right)
        press(.left)
        press(.select)
        press(.playPause)
        press(.down)
        isInFocus("Timeline")
        XCTAssertEqual(try told(), ["skipChapter true", "skipChapter false", "panel chapters", "playPause down", "playPause up"])
        press(.down)
        press(.left, 6)
        shot("bar-button")
        for label in ["Pop-up menu", "Chapters", "Sound", "Subtitles", "Quality", "Top menu"] {
            isInFocus(label)
            press(.select)
            press(.right)
        }
        press(.playPause)
        press(.menu)
        let buttons = try told().dropFirst(5).filter { $0 != "hideControls" }
        XCTAssertEqual(buttons, ["popup", "panel chapters", "panel sound", "panel subtitles", "panel quality", "topMenu", "playPause down", "playPause up", "back"])
        press(.up)
        isInFocus("Timeline")
        press(.menu)
        XCTAssertEqual(try told().last, "back")
        XCTAssertEqual(app.state, .runningForeground)
        // what the disc masks is passed over
        try start("player", "barPlain")
        press(.down)
        press(.right, 6)
        isInFocus("Quality")
        press(.up, 3)
        isInFocus("Timeline")
    }

    /** A disc may mask the button in focus, or take it away: the timeline has the focus then, and Menu still goes back. */
    func testTheFocusIsOnTheTimelineOnceItsButtonIsGone() throws {
        for next in ["barPlain", "bar"] {
            try start("player", "barMasked")
            press(.down)
            press(.right, 6)
            isInFocus("Top menu")
            try write(state("player", next))
            sleep(2)
            isInFocus("Timeline")
            press(.menu)
            XCTAssertEqual(try told().filter { $0 != "hideControls" }, ["back"])
        }
    }

    // MARK: with the script running

    /** From the library to a picture and back, then on from there, with the script and the player running. */
    func testPlaysAnEpisodeAndGoesOnWhereItStopped() throws {
        try pair()
        open("Starfall Wanderer")
        // with something begun, the title starts at its Resume button
        if !focused.label.hasPrefix("1") { press(.right) }
        shot("nas-title")
        let episode = focused.label
        play()
        usleep(1_200_000)
        shot("nas-picture")
        leave()
        shot("nas-after")
        isInFocus(String(episode.prefix(8)))
        XCTAssertTrue((focused.value as? String ?? "").contains("watched"), "progress is shown: \(focused.value ?? "none")")
        press(.select)
        sleep(3)
        shot("nas-resume")
        isInFocus("Resume at")
        press(.menu)
        sleep(1)
        isInFocus(String(episode.prefix(8)))
    }

    /** A disc's own menu takes the arrows and Select; Play/Pause pauses, and leaving the app does until Play is pressed. */
    func testADiscsMenuAndLeavingTheApp() throws {
        try pair()
        open("Harbor Bell")
        shot("menu-title")
        play()
        sleep(3)
        shot("menu-1")
        press(.right)
        shot("menu-2-right")
        press(.playPause)
        sleep(1)
        shot("menu-3-paused")
        XCTAssertTrue(app.images["Paused"].exists)
        press(.playPause)
        sleep(1)
        XCTAssertFalse(app.images["Paused"].exists)
        remote.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 10) || app.state != .runningForeground)
        sleep(3)
        app.activate()
        sleep(3)
        shot("menu-4-returned")
        XCTAssertTrue(app.images["Paused"].exists, "it stays paused on return")
        press(.playPause)
        sleep(1)
        shot("menu-5-played")
        XCTAssertFalse(app.images["Paused"].exists)
        press(.select)
        sleep(2)
        shot("menu-6-chosen")
        for _ in 0..<3 where app.otherElements["player"].exists {
            press(.menu)
            sleep(3)
        }
        XCTAssertFalse(app.otherElements["player"].exists)
        XCTAssertEqual(app.state, .runningForeground)
        shot("menu-7-after")
    }
}
