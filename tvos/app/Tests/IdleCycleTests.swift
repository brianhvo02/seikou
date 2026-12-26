// SPDX-License-Identifier: LGPL-3.0-or-later
import XCTest
@testable import Seikou

/** A clock that moves only when a test says so. */
@MainActor
final class SteppedClock: CycleClock {
    private(set) var now = 0.0
    private var waits: [(id: Int, at: Double, run: @MainActor () -> Void)] = []
    private var last = 0

    func after(_ seconds: Double, _ run: @escaping @MainActor () -> Void) -> () -> Void {
        last += 1
        let id = last
        waits.append((id, now + seconds, run))
        return { [weak self] in self?.waits.removeAll { $0.id == id } }
    }

    /** Moves on to `time`, running what falls due on the way. */
    func go(to time: Double) {
        while let next = waits.filter({ $0.at <= time + 1e-6 }).min(by: { $0.at < $1.at }) {
            waits.removeAll { $0.id == next.id }
            now = next.at
            next.run()
        }
        now = time
    }
}

@MainActor
final class IdleCycleTests: XCTestCase {
    private let clock = SteppedClock()

    private func cycle(_ ids: [String] = ["a", "b", "c"], running: Bool = true) -> IdleCycle {
        let cycle = IdleCycle(clock: clock)
        cycle.take(ids)
        cycle.run(running)
        return cycle
    }

    private func press(_ key: IdleCycle.Key, _ cycle: IdleCycle) {
        cycle.pressed(key)
        cycle.released()
    }

    func testNothingStepsWhileAKeyIsHeld() {
        let cycle = cycle()
        cycle.pressed(.other)
        clock.go(to: 30)
        XCTAssertNil(cycle.showing)
        cycle.released()
        clock.go(to: 38)
        XCTAssertEqual(cycle.showing, "a")
    }

    func testASwipeThatMovesTheFocusCountsAsAKey() {
        let cycle = cycle()
        clock.go(to: 8)
        cycle.moved()
        XCTAssertNil(cycle.showing)
        clock.go(to: 15.9)
        XCTAssertNil(cycle.showing)
    }

    func testStepsEveryEightSeconds() {
        let cycle = cycle()
        clock.go(to: 7.9)
        XCTAssertNil(cycle.showing)
        clock.go(to: 8)
        XCTAssertEqual(cycle.showing, "a")
        clock.go(to: 15.9)
        XCTAssertEqual(cycle.showing, "a")
        clock.go(to: 16)
        XCTAssertEqual(cycle.showing, "b")
        clock.go(to: 32)
        XCTAssertEqual(cycle.showing, "a", "after the last title comes the first")
    }

    func testAnArrowGoesBackToTheFocusAndWaitsAnew() {
        let cycle = cycle()
        clock.go(to: 10)
        press(.other, cycle)
        XCTAssertNil(cycle.showing)
        clock.go(to: 17.9)
        XCTAssertNil(cycle.showing)
        clock.go(to: 18)
        XCTAssertEqual(cycle.showing, "b", "it goes on where it was")
    }

    func testAKeyBeforeTheFirstTitlePutsItOff() {
        let cycle = cycle()
        clock.go(to: 7)
        press(.other, cycle)
        clock.go(to: 14.9)
        XCTAssertNil(cycle.showing)
        clock.go(to: 15)
        XCTAssertEqual(cycle.showing, "a")
    }

    func testSelectOpensTheTitleOnShowElseTheCard() {
        let cycle = cycle()
        let card = Action.continue(discKey: "d1", playlistId: "00001")
        guard case .continue = cycle.choice(card) else { return XCTFail("the card's own action") }
        clock.go(to: 8)
        guard case .openTitle(id: "a") = cycle.choice(card) else { return XCTFail("the title on show") }
    }

    func testTheTitleOnShowStaysWhileSelectIsPressed() {
        let cycle = cycle()
        clock.go(to: 15.9)
        press(.select, cycle)
        clock.go(to: 16.5)
        XCTAssertEqual(cycle.showing, "a")
    }

    /** Reduce Motion, another screen or tab on top, or the app not active: the view turns it off for each. */
    func testNeverWhileOff() {
        let cycle = cycle(running: false)
        clock.go(to: 60)
        XCTAssertNil(cycle.showing)
        press(.other, cycle)
        clock.go(to: 120)
        XCTAssertNil(cycle.showing)
        cycle.run(true)
        clock.go(to: 128)
        XCTAssertEqual(cycle.showing, "a")
        cycle.run(false)
        XCTAssertNil(cycle.showing)
        clock.go(to: 200)
        XCTAssertNil(cycle.showing)
    }

    func testItRunsOnlyInFrontWithMotionAndWithoutVoiceOver() {
        for inFront in [true, false] {
            for tab in LibraryTab.allCases {
                for active in [true, false] {
                    for reduceMotion in [true, false] {
                        for voiceOver in [true, false] {
                            XCTAssertEqual(
                                IdleCycle.runs(inFront: inFront, tab: tab, active: active, reduceMotion: reduceMotion, voiceOver: voiceOver),
                                inFront && tab == .library && active && !reduceMotion && !voiceOver
                            )
                        }
                    }
                }
            }
        }
    }

    func testANewListStartsAtItsFirstTitleAndATitleItLacksIsNoLongerShown() {
        let cycle = cycle()
        clock.go(to: 16)
        cycle.take(["x", "y"])
        XCTAssertNil(cycle.showing)
        clock.go(to: 24)
        XCTAssertEqual(cycle.showing, "x")
    }

    func testNothingToShowShowsNothing() {
        let cycle = cycle([])
        clock.go(to: 30)
        XCTAssertNil(cycle.showing)
    }
}
