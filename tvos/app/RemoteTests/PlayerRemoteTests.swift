// SPDX-License-Identifier: LGPL-3.0-or-later
import XCTest

/** The sheet before something plays and the player's screen, driven by the remote's keys, on the states in player-states.json. */
@MainActor
final class PlayerRemoteTests: RemoteTestCase {
    private func start(_ kind: String, _ name: String) throws {
        let file = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "player-states", withExtension: "json"))
        let all = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: [String: [String: Any]]])
        try launch(try XCTUnwrap(all[kind]?[name]))
    }

    private func kinds() throws -> [String] { try sent().map { ($0["key"] ?? $0["level"] ?? $0["do"]) as? String ?? "?" } }

    private func isInFocus(_ start: String, line: UInt = #line) {
        XCTAssertTrue(focused.label.hasPrefix(start), "\(focused.label) is in focus, not \(start)", line: line)
    }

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
        let state: [String: Any] = ["screen": "starting", "message": "Seikō stopped responding. Press Menu to leave, then open it again."]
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

    /** Each button once, whatever is on the screen; Menu too, which must not leave the app. */
    func testEveryButtonReachesThePlayer() throws {
        for name in ["opening", "playing", "pausedMenu"] {
            try start("player", name)
            for key in [XCUIRemote.Button.up, .down, .left, .right, .select, .playPause, .menu, .up, .menu] { press(key) }
            XCTAssertEqual(try kinds(), ["up", "down", "left", "right", "select", "playPause", "back", "up", "back"], name)
            XCTAssertEqual(app.state, .runningForeground, name)
        }
    }

    // MARK: with the script running

    /** Pairs with the made-up NAS that `NAS` and `CODE` name, as tvos/tools/standin.ts prints them, and shows its library. */
    private func pair() throws {
        let environment = ProcessInfo.processInfo.environment
        guard let nas = environment["NAS"], let code = environment["CODE"] else { throw XCTSkip("no NAS and CODE") }
        app.launchArguments = ["--nas", nas, "--code", code]
        app.launch()
        XCTAssertTrue(app.staticTexts["All titles"].waitForExistence(timeout: 40))
        sleep(3)
    }

    /** Opens the title `name` from the library's titles, past what an earlier run left to continue. */
    private func open(_ name: String) {
        if app.staticTexts["Continue watching"].exists { press(.down) }
        for _ in 0..<4 where !focused.label.hasPrefix(name) {
            for _ in 0..<6 where !focused.label.hasPrefix(name) { press(.right) }
            if focused.label.hasPrefix(name) { break }
            press(.left, 6)
            press(.down)
        }
        isInFocus(name)
        press(.select)
        sleep(4)
    }

    /** Chooses what is in focus, passes the sheet from the beginning, and waits for the player. */
    private func play() {
        press(.select)
        let start = NSPredicate(format: "label BEGINSWITH 'Play' OR label BEGINSWITH 'Start from beginning'")
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Original'")).firstMatch.waitForExistence(timeout: 20))
        sleep(1)
        if focused.label.hasPrefix("Resume") { press(.down) }
        XCTAssertTrue(start.evaluate(with: ["label": focused.label]), "\(focused.label) is in focus")
        remote.press(.select)
        XCTAssertTrue(app.otherElements["player"].waitForExistence(timeout: 20))
    }

    private func leave() {
        press(.menu)
        XCTAssertTrue(app.otherElements["player"].waitForNonExistence(timeout: 15), "Menu leaves the player")
        sleep(3)
    }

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
