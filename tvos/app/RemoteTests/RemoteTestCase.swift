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

    /** Leaves the player with nothing of the viewer's over the film: Menu asks, and Select on Stop answers. */
    func leave() {
        press(.menu)
        // at once: the made-up films are over within seconds, and take the question with them
        let stop = app.descendants(matching: .any).matching(NSPredicate(format: "hasFocus == true AND label == 'Stop'")).firstMatch
        XCTAssertTrue(stop.waitForExistence(timeout: 5), "Menu asks first")
        press(.select)
        XCTAssertTrue(app.otherElements["player"].waitForNonExistence(timeout: 15), "Stop leaves the player")
        sleep(3)
    }
}
