// SPDX-License-Identifier: LGPL-3.0-or-later
import XCTest

/** A test that presses the remote's keys in the running app. */
@MainActor
class RemoteTestCase: XCTestCase {
    let app = XCUIApplication()
    let remote = XCUIRemote.shared
    /** Where the app writes, and the pictures go: the folder `SHOTS` names, or a temporary one. */
    private(set) var folder = FileManager.default.temporaryDirectory

    override func setUp() async throws {
        continueAfterFailure = false
        if let shots = ProcessInfo.processInfo.environment["SHOTS"] { folder = URL(fileURLWithPath: shots) }
    }

    /** Starts the app on the view state `state`, and waits until something is in focus. */
    func launch(_ state: [String: Any]) throws {
        let file = folder.appendingPathComponent("state.json")
        try write(state)
        for name in ["frames.txt", "sent.txt"] { try? FileManager.default.removeItem(at: folder.appendingPathComponent(name)) }
        app.launchArguments = ["--state-file", file.path, "--frames", folder.appendingPathComponent("frames.txt").path, "--sent", folder.appendingPathComponent("sent.txt").path]
        app.launch()
        XCTAssertTrue(focused.waitForExistence(timeout: 20))
        sleep(2)
    }

    /** Has the running app go on to the view state `state`. */
    func write(_ state: [String: Any]) throws {
        try JSONSerialization.data(withJSONObject: state).write(to: folder.appendingPathComponent("state.json"), options: .atomic)
    }

    var focused: XCUIElement { app.descendants(matching: .any).matching(NSPredicate(format: "hasFocus == true")).firstMatch }

    func press(_ key: XCUIRemote.Button, _ times: Int = 1) {
        for _ in 0..<times { remote.press(key) }
        usleep(700_000)
    }

    func shot(_ name: String) {
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: folder.appendingPathComponent("\(name).png"))
    }

    /** What the app last wrote to the file `name`. */
    func lastLine(_ name: String) throws -> Substring {
        try XCTUnwrap(String(contentsOf: folder.appendingPathComponent(name), encoding: .utf8).split(separator: "\n").last)
    }

    /** The actions sent since the app started. */
    func sent() throws -> [[String: Any]] {
        let file = folder.appendingPathComponent("sent.txt")
        guard FileManager.default.fileExists(atPath: file.path) else { return [] }
        return try String(contentsOf: file, encoding: .utf8).split(separator: "\n").map {
            try XCTUnwrap(JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any])
        }
    }

    func isInFocus(_ start: String, line: UInt = #line) {
        XCTAssertTrue(focused.label.hasPrefix(start), "\(focused.label) is in focus, not \(start)", line: line)
    }

    // MARK: with the script running

    /** Pairs with the made-up NAS that `NAS` and `CODE` name, as tvos/tools/standin.ts prints them, and shows its library. */
    func pair() throws {
        let environment = ProcessInfo.processInfo.environment
        guard let nas = environment["NAS"], let code = environment["CODE"] else { throw XCTSkip("no NAS and CODE") }
        app.launchArguments = ["--nas", nas, "--code", code]
        app.launch()
        // a NAS that has only just started has not filed its discs under titles yet
        for _ in 0..<5 where !app.staticTexts["All titles"].waitForExistence(timeout: 15) { app.launch() }
        XCTAssertTrue(app.staticTexts["All titles"].waitForExistence(timeout: 40))
        sleep(3)
    }

    /** Opens the title `name` from the library's titles, wherever the focus is, past what is there to continue. */
    func open(_ name: String) {
        for _ in 0..<5 where !["Library", "Settings"].contains(focused.label) { press(.up) }
        press(.down)
        if app.staticTexts["Continue watching"].exists { press(.down) }
        press(.left, 6)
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
    func play() {
        press(.select)
        let start = NSPredicate(format: "label BEGINSWITH 'Play' OR label BEGINSWITH 'Start from beginning'")
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Original'")).firstMatch.waitForExistence(timeout: 20))
        sleep(1)
        if focused.label.hasPrefix("Resume") { press(.down) }
        XCTAssertTrue(start.evaluate(with: ["label": focused.label]), "\(focused.label) is in focus")
        remote.press(.select)
        XCTAssertTrue(app.otherElements["player"].waitForExistence(timeout: 20))
    }

    /**
     * From the episodes of the title that is open, or its main button, moves to the disc called `disc`: in the season's
     * Discs, or in the only list there is of a season with no episodes to show.
     */
    func goToDisc(_ disc: String) {
        if app.buttons["Discs"].exists {
            if !focused.label.hasPrefix("1") { press(.right) }
            for _ in 0..<6 where !["Episodes", "Discs"].contains(focused.label) { press(.up) }
            if focused.label == "Episodes" { press(.right) }
            isInFocus("Discs")
            press(.select)
            sleep(1)
        } else {
            press(.right)
        }
        for key in [XCUIRemote.Button.down, .up] {
            for _ in 0..<4 where !focused.label.hasPrefix(disc) { press(key) }
        }
        isInFocus(disc)
    }

    /**
     * Leaves the player: Menu until it asks, as it first closes what is up over the film, and then Select on Stop. With
     * `pausing` it presses Play/Pause before that: the made-up films are over within seconds, and a film that ends takes
     * the question with it and counts as watched.
     */
    func leave(pausing: Bool = false, line: UInt = #line) {
        if pausing { press(.playPause) }
        let stop = app.buttons["Stop"].firstMatch
        for _ in 0..<3 where !stop.exists {
            remote.press(.menu)
            _ = stop.waitForExistence(timeout: 1.5)
        }
        comesIntoFocus("Stop", line: line)
        remote.press(.select)
        XCTAssertTrue(app.otherElements["player"].waitForNonExistence(timeout: 15), "Stop leaves the player", line: line)
        sleep(3)
    }

    // MARK: what the player shows

    /** The bar's timeline, there while the bar is up. */
    var timeline: XCUIElement { app.descendants(matching: .any)["Timeline"].firstMatch }

    /** What VoiceOver would say of the timeline, "Paused, 10 seconds of 12 seconds, Chapter 3"; empty without a bar. The bar may hide after it was found, which a snapshot throws for and `value` fails the test for. */
    var timelineSays: String { timeline.exists ? (try? timeline.snapshot())?.value as? String ?? "" : "" }

    /** The time the bar shows, within a film's first minute; nil without a bar. */
    var seconds: Int? { timelineSays.firstMatch(of: #/(\d+) seconds? of /#).flatMap { Int($0.1) } }

    /** The sign of a paused film where no bar says it. */
    var pauseSign: XCUIElement { app.images["Paused"].firstMatch }

    var question: XCUIElement { app.staticTexts["Stop playing?"].firstMatch }

    /** Waits until `so` holds; it looks ten times a second, and fails with `what` after `timeout` seconds. */
    func wait(_ what: String, timeout: TimeInterval = 5, line: UInt = #line, until so: () -> Bool) {
        let end = Date(timeIntervalSinceNow: timeout)
        while !so() {
            guard Date() < end else { return XCTFail("not within \(timeout) s: \(what). In focus: \(focused.exists ? focused.label : "nothing"); the timeline: \(timelineSays)", line: line) }
            usleep(100_000)
        }
    }

    func comesIntoFocus(_ start: String, timeout: TimeInterval = 5, line: UInt = #line) {
        // for a moment while the player's screen comes or changes nothing has it
        wait("\(start) in focus", timeout: timeout, line: line) { focused.exists && focused.label.hasPrefix(start) }
    }

    /** The film goes on at its own speed: the bar, which has to be up, counts about a second each second. */
    func playsOn(line: UInt = #line) {
        guard let from = seconds else { return XCTFail("no bar to read the time from", line: line) }
        // from one change of the second to the one two later
        wait("the time goes on", line: line) { (seconds ?? from) != from }
        let (first, began) = (seconds ?? from, Date())
        wait("the time goes on by two seconds", line: line) { (seconds ?? first) >= first + 2 }
        XCTAssertGreaterThan(Date().timeIntervalSince(began), 1.4, "the film runs faster than its own speed", line: line)
        XCTAssertFalse(timelineSays.contains("Scanning"), line: line)
    }

    /** Keeps `key` down for `held` seconds, and after `at` of them does `look`, which the press lets run on this thread. */
    func hold(_ key: XCUIRemote.Button, _ held: TimeInterval, lookingAt at: TimeInterval, line: UInt = #line, _ look: @escaping @MainActor () -> Void) {
        var looked = false
        let timer = Timer.scheduledTimer(withTimeInterval: at, repeats: false) { _ in
            MainActor.assumeIsolated {
                look()
                looked = true
            }
        }
        remote.press(key, forDuration: held)
        timer.invalidate()
        XCTAssertTrue(looked, "nothing was looked at during the press", line: line)
    }
}
