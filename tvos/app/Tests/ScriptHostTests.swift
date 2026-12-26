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
        host.send(.key(key: .playPause, phase: .down))
        host.send(.back)
        try await wait(host, for: .pair(busy: false, error: "play away active key back"))
    }

    // MARK: a script that stops

    private let stopped = ViewState.starting(message: "Seikō stopped responding. Close the app and open it again.")

    /** Says what it hears, and after a `play` the frame that follows takes `seconds`, in which nothing is taken. */
    private func stalling(_ seconds: Double, patience: Double = 0.4) async throws -> ScriptHost {
        let host = ScriptHost(script: try script("""
        const heard = [];
        let stall = false;
        const note = (what) => { heard.push(what); hostShow(JSON.stringify({ screen: 'pair', busy: false, error: heard.join(' ') })); };
        globalThis.act = (json) => { const what = JSON.parse(json).do; if (what === 'retry') return; note(what); stall = what === 'play'; };
        globalThis.setActive = (on) => note(on ? 'active' : 'away');
        globalThis.frame = () => { if (!stall) return; stall = false; const end = now() + \(seconds * 1000); while (now() < end); };
        globalThis.idle = () => false;
        globalThis.nextTimerMs = () => -1;
        """), patience: patience)
        host.start()
        host.send(.play)
        try await wait(host, for: .pair(busy: false, error: "play"))
        return host
    }

    private func sleep(_ seconds: Double) async throws { try await Task.sleep(for: .seconds(seconds)) }

    func testABackThatIsNotTakenSaysSoUntilTheScriptGoesOn() async throws {
        let host = try await stalling(2)
        host.send(.back)
        try await sleep(0.2)
        XCTAssertTrue(try same(host.state, .pair(busy: false, error: "play")), "it has its time first")
        host.send(.back)
        try await wait(host, for: stopped)
        try await wait(host, for: .pair(busy: false, error: "play back back"), "it goes on")
        try await sleep(0.6)
        XCTAssertTrue(try same(host.state, .pair(busy: false, error: "play back back")))
    }

    /** The first call it takes is one that brings no new screen. */
    func testAScriptThatGoesOnWithNothingToShowHasItsScreenBack() async throws {
        let host = try await stalling(1.5)
        host.send(.retry)
        host.send(.back)
        try await wait(host, for: stopped)
        let states = expectation(description: "the screen before comes back")
        states.assertForOverFulfill = false
        let watch = host.$state.sink { if case .pair(_, "play") = $0 { states.fulfill() } }
        await fulfillment(of: [states], timeout: 5)
        watch.cancel()
    }

    /** Off screen the script is held up with everything else: only the time on it counts. */
    func testTimeAwayFromTheAppDoesNotCount() async throws {
        let host = try await stalling(4, patience: 0.8)
        host.send(.back)
        try await sleep(0.2)
        host.setActive(false)
        try await sleep(1.4)
        XCTAssertTrue(try same(host.state, .pair(busy: false, error: "play")))
        host.setActive(true)
        try await sleep(0.2)
        XCTAssertTrue(try same(host.state, .pair(busy: false, error: "play")), "what was left goes on, it does not run out at once")
        try await wait(host, for: stopped)
    }

    /** Taken is enough: this script does nothing visible with it. Nor does anything but `back` count. */
    func testABackThatIsTakenAndChangesNothingIsNoTrouble() async throws {
        let host = ScriptHost(script: try script("""
        globalThis.act = () => {};
        globalThis.frame = () => {};
        globalThis.idle = () => false;
        globalThis.nextTimerMs = () => -1;
        """), patience: 0.3)
        host.start()
        host.send(.back)
        try await sleep(1)
        XCTAssertTrue(try same(host.state, .starting(message: nil)))
        let slow = try await stalling(1.2, patience: 0.3)
        slow.send(.key(key: .playPause, phase: .down))
        try await sleep(0.8)
        XCTAssertTrue(try same(slow.state, .pair(busy: false, error: "play")))
    }

    func testWhatIsSaidOfAFailedStart() throws {
        Snapshot.assert(StartingView(message: ScriptHost.failedMessage), named: "starting-failed")
        Snapshot.assert(StartingView(message: ScriptHost.stoppedMessage), named: "starting-stopped")
    }
}
