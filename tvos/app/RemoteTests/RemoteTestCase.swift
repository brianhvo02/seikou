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
        try JSONSerialization.data(withJSONObject: state).write(to: file)
        for name in ["frames.txt", "sent.txt"] { try? FileManager.default.removeItem(at: folder.appendingPathComponent(name)) }
        app.launchArguments = ["--state-file", file.path, "--frames", folder.appendingPathComponent("frames.txt").path, "--sent", folder.appendingPathComponent("sent.txt").path]
        app.launch()
        XCTAssertTrue(focused.waitForExistence(timeout: 20))
        sleep(2)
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
}
