// SPDX-License-Identifier: LGPL-3.0-or-later
import SwiftUI
import XCTest
@testable import Seikou

/** The script's thread and what is passed to it, with small scripts in place of the app's own. */
@MainActor
final class ScriptHostTests: XCTestCase {
    private let failure = ViewState.starting(message: "Seikō couldn't start. Close the app and open it again.")

    private func script(_ text: String) throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).js")
        try Data(text.utf8).write(to: url)
        addTeardownBlock { try? FileManager.default.removeItem(at: url) }
        return url
    }

    /** Waits until `host` shows a state that is JSON-equal to `state`. */
    private func wait(_ host: ScriptHost, for state: ViewState, _ why: String = "", line: UInt = #line) async throws {
        for _ in 0..<200 {
            if try same(host.state, state) { return }
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTFail("\(why) \(host.state) is shown, not \(state)", line: line)
    }

    private func same(_ a: ViewState, _ b: ViewState) throws -> Bool {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        return try encoder.encode(a) == encoder.encode(b)
    }

    /** What was asked before the failure and what is asked after it both end, and nothing is kept for a script that never comes. */
    func testAScriptThatDoesNotStartSaysSoAndLeavesNobodyWaiting() async throws {
        let scripts: [(String, URL?)] = [
            ("missing", nil),
            ("unreadable", URL(fileURLWithPath: "/nowhere/main.js")),
            ("broken", try script("this is no script")),
            ("throwing", try script("throw new Error('no')")),
        ]
        for (name, url) in scripts {
            let host = ScriptHost(script: url)
            let art = Task { await host.artAddress("a1", large: false) }
            let code = Task { await host.groupedCode("ABCD") }
            host.send(.retry)
            try await Task.sleep(for: .milliseconds(50))
            XCTAssertEqual(host.callsWaiting, 3, name)
            host.start()
            try await wait(host, for: failure, name)
            let (address, grouped) = await (art.value, code.value)
            XCTAssertNil(address, name)
            XCTAssertEqual(grouped, "ABCD", name)
            host.send(.back)
            host.setActive(false)
            let (later, typed) = await (host.artAddress("a2", large: true), host.groupedCode("EF"))
            XCTAssertNil(later, name)
            XCTAssertEqual(typed, "EF", name)
            XCTAssertEqual(host.callsWaiting, 0, name)
        }
    }

    /** What the viewer does and the app's leaving and coming back reach the script in the order they happened. */
    func testTheScriptHearsOfThingsInOrder() async throws {
        let host = ScriptHost(script: try script("""
        const heard = [];
        const note = (what) => { heard.push(what); hostShow(JSON.stringify({ screen: 'pair', busy: false, error: heard.join(' ') })); };
        globalThis.act = (json) => note(JSON.parse(json).do);
        globalThis.setActive = (on) => note(on ? 'active' : 'away');
        globalThis.frame = () => {};
        globalThis.idle = () => false;
        globalThis.nextTimerMs = () => -1;
        """))
        host.send(.play)
        host.start()
        host.setActive(false)
        host.setActive(true)
        host.send(.key(key: .playPause))
        host.send(.back)
        try await wait(host, for: .pair(busy: false, error: "play away active key back"))
    }

    func testWhatIsSaidOfAFailedStart() throws {
        Snapshot.assert(StartingView(message: ScriptHost.failedMessage), named: "starting-failed")
    }
}
