// SPDX-License-Identifier: LGPL-3.0-or-later
import XCTest

/**
 * The library driven by the remote's keys, on the state in the file `STATE_FILE` names (tvos/tools/library-state.ts
 * writes one). With `SHOTS` naming a folder, the screen is written there along the way, and what each second's frames
 * took in frames.txt.
 */
@MainActor
final class LibraryRemoteTests: XCTestCase {
    private let app = XCUIApplication()
    private let remote = XCUIRemote.shared

    override func setUp() async throws {
        continueAfterFailure = false
        let file = ProcessInfo.processInfo.environment["STATE_FILE"]
        try XCTSkipIf(file == nil, "no STATE_FILE")
        app.launchArguments = ["--state-file", file!]
        if let shots { app.launchArguments += ["--frames", shots.appendingPathComponent("frames.txt").path] }
        app.launch()
        XCTAssertTrue(focused.waitForExistence(timeout: 20))
        sleep(2)
    }

    private var shots: URL? { ProcessInfo.processInfo.environment["SHOTS"].map { URL(fileURLWithPath: $0) } }

    private var focused: XCUIElement { app.descendants(matching: .any).matching(NSPredicate(format: "hasFocus == true")).firstMatch }

    private func shot(_ name: String) {
        guard let shots else { return }
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: shots.appendingPathComponent("\(name).png"))
    }

    private func press(_ key: XCUIRemote.Button, _ times: Int = 1) {
        for _ in 0..<times { remote.press(key) }
        usleep(700_000)
    }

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

    func testLeftAloneTheTopStepsAndNothingBelowMoves() {
        let card = focused.label
        sleep(11)
        shot("idle-1")
        XCTAssertEqual(focused.label, card)
        sleep(8)
        shot("idle-2")
        press(.up)
        press(.down)
        shot("idle-3")
    }

    func testHoldingAKeyKeepsScrolling() {
        let calls = calls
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
        XCTAssertEqual(self.calls, calls, "moving about asks the script nothing")
    }

    /** How many calls the script has had, as the app last wrote it. */
    private var calls: Substring? {
        let lines = (shots?.appendingPathComponent("frames.txt")).flatMap { try? String(contentsOf: $0, encoding: .utf8) }
        return lines?.split(separator: "\n").last?.split(separator: " ").last
    }
}
