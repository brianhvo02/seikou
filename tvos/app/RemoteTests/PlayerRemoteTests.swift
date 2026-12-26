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
        try sent().map { action in
            let more = action["phase"] ?? action["tab"] ?? action["level"] ?? (action["forward"] as? Bool).map { "\($0)" } ?? ((action["index"] ?? action["track"]) as? Int).map { "\($0)" }
            return [action["key"] ?? action["do"], more].compactMap { $0 as? String }.joined(separator: " ")
        }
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

    // MARK: the panel and the question

    func testThePanelsRowsAndTabsAreReached() throws {
        try start("player", "panelQuality")
        isInFocus("Original")
        shot("panel-quality")
        press(.select)
        press(.down)
        isInFocus("1080p")
        press(.select)
        press(.down)
        isInFocus("720p")
        press(.down)
        isInFocus("720p")
        XCTAssertEqual(try told(), ["level original", "level h264-1080"])
        // Left and Right go from list to list, and end where the tabs do
        press(.right)
        isInFocus("720p")
        press(.left)
        isInFocus("Off")
        press(.down, 2)
        isInFocus("Japanese")
        press(.select)
        press(.left)
        isInFocus("1. English")
        press(.left)
        isInFocus("Chapter 2")
        press(.left)
        isInFocus("Chapter 2")
        press(.up)
        isInFocus("Chapter 1")
        press(.select)
        XCTAssertEqual(try told().suffix(2), ["subtitle 2", "chapter 0"])
        // up from the first row to its tab, along the tabs, and down to the row in use
        press(.up)
        isInFocus("Chapters")
        press(.right)
        isInFocus("Sound")
        press(.right)
        isInFocus("Subtitles")
        press(.down)
        isInFocus("Off")
        press(.up)
        isInFocus("Subtitles")
        shot("panel-tabs")
        XCTAssertEqual(try told().count, 4, "moving sends nothing")
        press(.playPause)
        press(.menu)
        XCTAssertEqual(try told().dropFirst(4), ["playPause down", "playPause up", "back"])
        XCTAssertEqual(app.state, .runningForeground)
    }

    /** What can't be had is passed over, and a list with nothing to choose leaves the focus on its tab. */
    func testWhatThePanelCannotGiveIsPassedOver() throws {
        try start("player", "panelUnplayable")
        // Original is in use and can't be chosen
        isInFocus("1080p")
        press(.up)
        isInFocus("Quality")
        press(.down)
        isInFocus("1080p")
        press(.left)
        isInFocus("Off")
        press(.down, 5)
        isInFocus("English")
        for name in ["panelMasked", "panelEmpty"] {
            try start("player", name)
            isInFocus("Chapters")
            press(.down)
            isInFocus("Chapters")
            press(.select)
            press(.right)
            isInFocus("Sound")
            press(.down)
            isInFocus("1. English")
            press(.left)
            isInFocus("Chapters")
            press(.menu)
            XCTAssertEqual(try told(), ["back"])
        }
    }

    /** The panel comes up in the middle of the press that asked for it, whose end chooses nothing in it. */
    func testThePressThatOpensThePanelChoosesNothing() throws {
        let panel = try JSONSerialization.data(withJSONObject: state("player", "panelChapters"))
        for (first, key) in [("bar", XCUIRemote.Button.select), ("playing", .down)] {
            try start("player", first)
            // the line of the chapter opens the panel as Select goes down
            if first == "bar" {
                press(.up)
                isInFocus("Chapter 2")
            }
            let file = folder.appendingPathComponent("state.json")
            DispatchQueue.global().asyncAfter(deadline: .now() + 0.5) { try? panel.write(to: file, options: .atomic) }
            remote.press(key, forDuration: 2)
            sleep(2)
            isInFocus("Chapter 2")
            XCTAssertEqual(try told(), first == "bar" ? ["panel chapters"] : ["down down", "down up"])
        }
    }

    func testClosingThePanelGoesBackToTheButtonThatOpenedIt() throws {
        try start("player", "bar")
        press(.down)
        press(.left, 6)
        press(.right)
        isInFocus("Sound")
        press(.select)
        try write(state("player", "panelSound"))
        sleep(2)
        isInFocus("1. English")
        press(.down)
        isInFocus("2. English")
        press(.menu)
        try write(state("player", "bar"))
        sleep(2)
        isInFocus("Sound")
        XCTAssertEqual(try told().filter { $0 != "hideControls" }, ["panel sound", "back"])
    }

    /** Menu is still down as the question comes up: its end answers nothing. A second Menu is Back again. */
    func testTheQuestionIsAnsweredByItsButtonsAndByMenu() throws {
        try start("player", "playing")
        let (ask, file) = (try JSONSerialization.data(withJSONObject: state("player", "ask")), folder.appendingPathComponent("state.json"))
        DispatchQueue.global().asyncAfter(deadline: .now() + 0.05) { try? ask.write(to: file, options: .atomic) }
        // held for much longer, Menu is the system's way to the Home Screen
        remote.press(.menu, forDuration: 0.4)
        sleep(2)
        shot("ask")
        isInFocus("Stop")
        XCTAssertEqual(try told(), ["back"])
        press(.select)
        press(.right)
        isInFocus("Keep playing")
        press(.up)
        press(.down)
        isInFocus("Keep playing")
        press(.select)
        press(.menu)
        XCTAssertEqual(try told(), ["back", "stop", "keepPlaying", "back"])
        XCTAssertEqual(app.state, .runningForeground)
        try write(state("player", "playing"))
        sleep(2)
        XCTAssertEqual(focused.identifier, "player")
        press(.up)
        XCTAssertEqual(try told().suffix(2), ["up down", "up up"])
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
        // the film is ten seconds long, and would be over before the question is answered
        press(.playPause)
        shot("nas-picture")
        // the bar that brought up
        press(.menu)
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
        // the bar may be up from Play/Pause, and the first Menu then closes it
        for _ in 0..<3 where !app.staticTexts["Stop playing?"].exists {
            press(.menu)
            sleep(1)
        }
        isInFocus("Stop")
        press(.select)
        XCTAssertTrue(app.otherElements["player"].waitForNonExistence(timeout: 15))
        XCTAssertEqual(app.state, .runningForeground)
        shot("menu-7-after")
    }
}
