// SPDX-License-Identifier: LGPL-3.0-or-later
import XCTest
@testable import Seikou

@MainActor
final class RemoteReaderTests: XCTestCase {
    private let clock = SteppedClock()
    private var sent: [String] = []
    private lazy var reader = RemoteReader(clock: clock) { [unowned self] in self.sent.append(Self.words($0)) }

    /** The surface is 1000 points wide in these tests, and the film 1000 s long. */
    private static let width = 1000.0
    private static let film = 1000e6

    // MARK: presses

    func testAShortPressIsATapAndALongOneAHold() {
        for key in [ActionKey.select, .left, .right] {
            sent = []
            let start = clock.now
            reader.pressed(key)
            clock.go(to: start + 0.49)
            reader.released(key)
            clock.go(to: start + 2)
            XCTAssertEqual(sent, ["\(key) down", "\(key) up"])
            sent = []
            reader.pressed(key)
            clock.go(to: start + 2.49)
            XCTAssertEqual(sent, ["\(key) down"])
            clock.go(to: start + 2.5)
            XCTAssertEqual(sent, ["\(key) down", "\(key) held"])
            clock.go(to: start + 9)
            reader.released(key)
            XCTAssertEqual(sent, ["\(key) down", "\(key) held", "\(key) up"], "it is said once")
        }
    }

    func testOnlySelectLeftAndRightAreHeld() {
        for key in [ActionKey.up, .down, .playPause] {
            sent = []
            reader.pressed(key)
            clock.go(to: clock.now + 3)
            reader.released(key)
            XCTAssertEqual(sent, ["\(key) down", "\(key) up"])
        }
    }

    func testAMenuGetsNoHolds() {
        reader.menuUp = true
        reader.pressed(.right)
        clock.go(to: 2)
        reader.released(.right)
        XCTAssertEqual(sent, ["right down", "right up"])
        // one that comes up during a press, and one that goes
        sent = []
        reader.menuUp = false
        reader.pressed(.select)
        reader.menuUp = true
        clock.go(to: 4)
        reader.released(.select)
        XCTAssertEqual(sent, ["select down", "select up"])
        sent = []
        reader.pressed(.select)
        reader.menuUp = false
        clock.go(to: 6)
        reader.released(.select)
        XCTAssertEqual(sent, ["select down", "select up"])
    }

    func testACancelledPress() {
        reader.pressed(.right)
        clock.go(to: 0.4)
        reader.cancelled(.right)
        XCTAssertFalse(reader.pressing)
        clock.go(to: 2)
        reader.released(.right)
        XCTAssertEqual(sent, ["right down"], "the script would take its end for a tap")
        reader.pressed(.right)
        clock.go(to: 3)
        reader.cancelled(.right)
        XCTAssertEqual(sent, ["right down", "right down", "right held", "right up"])
    }

    func testASecondButtonDuringAHold() {
        reader.pressed(.right)
        clock.go(to: 1)
        reader.pressed(.select)
        reader.released(.right)
        XCTAssertTrue(reader.pressing)
        clock.go(to: 1.5)
        reader.released(.select)
        XCTAssertFalse(reader.pressing)
        XCTAssertEqual(sent, ["right down", "right held", "select down", "right up", "select held", "select up"])
    }

    func testAViewCanWatchWhetherAKeyIsDown() {
        var changes = 0
        withObservationTracking { _ = reader.pressing } onChange: { changes += 1 }
        reader.bar = bar()
        reader.menuUp = true
        XCTAssertEqual(changes, 0)
        reader.pressed(.right)
        XCTAssertEqual(changes, 1)
    }

    func testAPressWhoseEndNeverCameGivesWayToTheNext() {
        reader.pressed(.left)
        clock.go(to: 0.4)
        reader.pressed(.left)
        clock.go(to: 0.8)
        XCTAssertEqual(sent, ["left down", "left down"], "the hold counts from the new press")
        clock.go(to: 0.9)
        XCTAssertEqual(sent.last, "left held")
    }

    func testLettingGoLeavesNothingDown() {
        reader.pressed(.left)
        clock.go(to: 1)
        reader.pressed(.select)
        reader.letGo()
        XCTAssertFalse(reader.pressing)
        clock.go(to: 5)
        XCTAssertEqual(sent, ["left down", "left held", "select down", "left up"])
        reader.bar = bar()
        sent = []
        swipe(300)
        XCTAssertFalse(sent.isEmpty, "a new touch is read again")
    }

    // MARK: swipes

    func testAClickMovesNothing() {
        reader.bar = bar()
        reader.touched()
        reader.pressed(.right)
        move(200)
        clock.go(to: 1)
        move(400)
        reader.released(.right)
        move(700)
        reader.lifted()
        XCTAssertEqual(sent, ["right down", "right held", "right up"])
        XCTAssertNil(reader.marker)
        // the finger may come down after the button
        sent = []
        reader.pressed(.right)
        reader.touched()
        reader.released(.right)
        move(300)
        reader.lifted()
        XCTAssertEqual(sent, ["right down", "right up"])
        swipe(300)
        XCTAssertNotNil(reader.marker, "the next touch is a swipe")
    }

    func testASwipeKeepsItsDirection() throws {
        reader.bar = bar(at: 500)
        reader.touched()
        move(30, 39)
        XCTAssertNil(reader.marker, "no clear movement yet")
        move(41, 39)
        XCTAssertNotNil(reader.marker)
        let before = try XCTUnwrap(reader.marker)
        move(141, 800)
        XCTAssertEqual(try XCTUnwrap(reader.marker), before + 5e6, accuracy: 1)
        reader.lifted()
        XCTAssertTrue(sent.allSatisfy { $0.hasPrefix("scrub") })
        // and one that began upwards moves no marker; the focus is the system's
        reader.bar = nil
        reader.bar = bar()
        sent = []
        reader.touched()
        move(0, -50)
        move(600, -50)
        reader.lifted()
        XCTAssertEqual(sent, [])
        XCTAssertNil(reader.marker)
    }

    func testASwipeInAMenuIsOneArrow() {
        reader.menuUp = true
        for (x, y, key) in [(50.0, 10.0, "right"), (-50, 10, "left"), (10, 50, "down"), (10, -50, "up")] {
            sent = []
            reader.touched()
            move(x, y)
            move(x * 10, y * 10)
            move(-x * 10, -y * 10)
            reader.lifted()
            XCTAssertEqual(sent, ["\(key) down", "\(key) up"])
        }
    }

    func testASwipeOverTheFilmShowsTheBarThenScrubs() throws {
        reader.touched()
        move(100)
        move(300)
        XCTAssertEqual(sent, ["up down", "up up"])
        XCTAssertNil(reader.marker)
        reader.bar = bar(at: 500)
        XCTAssertNil(reader.marker, "the thumb has not moved since")
        move(400)
        XCTAssertEqual(try XCTUnwrap(reader.marker), 505e6, accuracy: 1)
        reader.lifted()
        XCTAssertEqual(sent, ["up down", "up up", "scrub 505", "scrub 505"])
        // up and down over the film are the keys
        for (y, key) in [(-60.0, "up"), (60, "down")] {
            reader.bar = nil
            sent = []
            reader.touched()
            move(0, y)
            move(0, y * 5)
            reader.lifted()
            XCTAssertEqual(sent, ["\(key) down", "\(key) up"])
        }
    }

    func testASwipeOverBeforeTheBarCameMovesNothing() {
        swipe(300)
        reader.bar = bar()
        clock.go(to: 5)
        XCTAssertEqual(sent, ["up down", "up up"])
        XCTAssertNil(reader.marker)
    }

    func testAScrubIsSaidTenTimesASecondAtMostAndOnLifting() {
        reader.bar = bar(at: 500)
        reader.touched()
        for step in 0...20 {
            clock.go(to: Double(step) / 100)
            move(40 + Double(step) * 20)
        }
        XCTAssertEqual(sent, ["scrub 500", "scrub 509", "scrub 519"], "the last of each tenth of a second")
        reader.lifted()
        XCTAssertEqual(sent.last, "scrub 520")
        XCTAssertEqual(sent.count, 4)
        clock.go(to: 3)
        XCTAssertEqual(sent.count, 4)
        // what the script has heard already stays as it is said on lifting: the marker's time to live counts from there
        reader.bar = bar(at: 500, scrub: 520)
        reader.touched()
        reader.lifted()
        XCTAssertEqual(sent.count, 4, "a touch that moves nothing says nothing")
    }

    func testTheMarkerStaysInsideTheFilm() {
        reader.bar = bar(at: 2)
        swipe(-900)
        XCTAssertEqual(reader.marker, 0)
        reader.bar = nil
        reader.bar = bar(at: 999)
        swipe(900)
        XCTAssertEqual(reader.marker, Self.film)
    }

    func testSelectSeeksToTheMarkerAndPlayPauseSaysItFirst() throws {
        reader.bar = bar(at: 500)
        swipe(240)
        reader.bar = bar(at: 500, scrub: 510)
        sent = []
        reader.pressed(.select)
        clock.go(to: 5)
        reader.released(.select)
        XCTAssertEqual(sent, ["seek 510"], "no key, no hold")
        XCTAssertEqual(reader.marker, 510e6, "until the script has the film there")
        // a second press before the script's answer is a press like any other
        reader.pressed(.select)
        reader.released(.select)
        XCTAssertEqual(sent, ["seek 510", "select down", "select up"])
        reader.bar = bar(at: 510)
        XCTAssertNil(reader.marker)

        swipe(-240)
        reader.bar = bar(at: 510, scrub: 500)
        sent = []
        reader.pressed(.playPause)
        reader.released(.playPause)
        XCTAssertEqual(sent, ["scrub 500", "playPause down", "playPause up"])
        reader.bar = bar(at: 500)
        XCTAssertNil(reader.marker)
    }

    func testASeekBeforeTheScriptHeardOfTheMarkerLeavesNone() {
        reader.bar = bar(at: 500)
        swipe(240)
        reader.pressed(.select)
        reader.released(.select)
        reader.bar = bar(at: 510)
        XCTAssertNil(reader.marker)
    }

    func testTheMarkerGoesWithTheScripts() throws {
        reader.bar = bar(at: 500)
        swipe(240)
        reader.bar = bar(at: 501)
        XCTAssertEqual(reader.marker, 510e6, "the script has not heard of it yet")
        reader.bar = bar(at: 501, scrub: 505)
        XCTAssertEqual(reader.marker, 510e6, "the thumb is ahead of the script")
        reader.pressed(.left)
        reader.released(.left)
        reader.bar = bar(at: 501, scrub: 500)
        XCTAssertEqual(reader.marker, 500e6)
        var moves = 0
        withObservationTracking { _ = reader.marker } onChange: { moves += 1 }
        reader.bar = bar(at: 502)
        XCTAssertNil(reader.marker)
        XCTAssertEqual(moves, 1)
        swipe(240)
        reader.bar = nil
        XCTAssertNil(reader.marker)
    }

    /** What the thumb did last is said before a key that moves the marker on from there. */
    func testAnArrowMovesTheMarkerOnFromWhereTheThumbLeftIt() {
        reader.bar = bar(at: 500)
        reader.touched()
        move(40)
        move(240)
        reader.pressed(.right)
        reader.released(.right)
        clock.go(to: 1)
        XCTAssertEqual(sent, ["scrub 500", "scrub 510", "right down", "right up"])
    }

    /** With the thumb resting, the script gives the marker up; a small movement does not bring it back, a clear one does. */
    func testAMarkerGivenUpUnderTheThumb() throws {
        reader.bar = bar(at: 500)
        reader.touched()
        move(240)
        reader.bar = bar(at: 500, scrub: 510)
        reader.bar = bar(at: 505)
        sent = []
        move(270)
        clock.go(to: 1)
        XCTAssertNil(reader.marker)
        XCTAssertEqual(sent, [])
        move(380)
        XCTAssertEqual(try XCTUnwrap(reader.marker), 510e6, accuracy: 1)
        reader.bar = nil
        sent = []
        reader.lifted()
        XCTAssertEqual(sent, [], "lifting brings back no marker that is gone")
    }

    /** The script takes no marker while the film has no place, and says nothing of it. */
    func testAMarkerTheScriptNeverTakesGoes() {
        reader.bar = bar(at: 500)
        swipe(240)
        clock.go(to: 1.9)
        XCTAssertNotNil(reader.marker)
        clock.go(to: 2)
        XCTAssertNil(reader.marker)
        // one it took stays as long as the script has it
        swipe(240)
        reader.bar = bar(at: 500, scrub: 510)
        clock.go(to: 6)
        XCTAssertNotNil(reader.marker)
    }

    /** Back is no key of its own to the script, so the end of a hold under it is still told. */
    func testBackDuringAHold() {
        reader.bar = bar()
        reader.touched()
        reader.pressed(.right)
        clock.go(to: 1)
        reader.back()
        XCTAssertTrue(reader.pressing)
        clock.go(to: 3)
        reader.released(.right)
        move(500)
        reader.lifted()
        clock.go(to: 5)
        XCTAssertEqual(sent, ["right down", "right held", "back", "right up"])
    }

    /** The question that Back brings up may take the focus only once Menu is up again. */
    func testMenuIsAKeyThatIsDownUntilItsEnd() {
        reader.menuPressed()
        XCTAssertEqual(sent, ["back"])
        XCTAssertTrue(reader.keepsFocus)
        // beside another key either may come up first
        reader.pressed(.right)
        reader.menuReleased()
        XCTAssertTrue(reader.keepsFocus)
        reader.released(.right)
        XCTAssertFalse(reader.keepsFocus)
        reader.menuPressed()
        reader.pressed(.right)
        reader.released(.right)
        XCTAssertTrue(reader.keepsFocus)
        reader.letGo()
        XCTAssertFalse(reader.keepsFocus, "its end may never come")
        XCTAssertEqual(sent, ["back", "right down", "right up", "back", "right down", "right up"])
    }

    /** What the thumb still does as Back goes down, and what of its movement was not said yet, brings no marker back. */
    func testBackDuringASwipe() {
        reader.bar = bar(at: 500)
        reader.touched()
        move(40)
        move(240)
        XCTAssertEqual(sent, ["scrub 500"], "the rest waits for its tenth of a second")
        XCTAssertTrue(reader.scrubbing)
        reader.back()
        XCTAssertNil(reader.marker)
        XCTAssertFalse(reader.keepsFocus)
        move(600)
        reader.lifted()
        clock.go(to: 5)
        XCTAssertEqual(sent, ["scrub 500", "back"])
        XCTAssertNil(reader.marker)
        // the next swipe is one like any other
        swipe(240)
        XCTAssertNotNil(reader.marker)
    }

    func testAClickAfterAClearMovementEndsTheSwipe() throws {
        reader.bar = bar(at: 500)
        reader.touched()
        move(240)
        reader.bar = bar(at: 500, scrub: 510)
        sent = []
        reader.pressed(.right)
        XCTAssertFalse(reader.scrubbing)
        XCTAssertTrue(reader.keepsFocus, "for the key now")
        move(600)
        reader.released(.right)
        move(900)
        reader.lifted()
        clock.go(to: 5)
        XCTAssertEqual(sent, ["right down", "right up"])
        XCTAssertEqual(try XCTUnwrap(reader.marker), 510e6, accuracy: 1)
        // in a menu it is one arrow and then the key
        reader.bar = nil
        reader.menuUp = true
        sent = []
        reader.touched()
        move(60)
        reader.pressed(.select)
        move(300)
        reader.released(.select)
        reader.lifted()
        XCTAssertEqual(sent, ["right down", "right up", "select down", "select up"])
    }

    /** The bar comes up in the middle of the first swipe, whose view must keep the focus until the finger is up. */
    func testTheFocusIsKeptForAsLongAsTheFingerScrubs() {
        reader.touched()
        move(30)
        XCTAssertFalse(reader.keepsFocus)
        move(100)
        XCTAssertTrue(reader.keepsFocus)
        reader.bar = bar()
        move(200)
        XCTAssertTrue(reader.keepsFocus)
        reader.lifted()
        XCTAssertFalse(reader.keepsFocus)
        // a finger that goes up or down keeps nothing: it moves the focus
        reader.touched()
        move(0, 100)
        XCTAssertFalse(reader.keepsFocus)
        reader.lifted()
        reader.touched()
        move(100)
        reader.letGo()
        XCTAssertFalse(reader.keepsFocus)
    }

    // MARK: the recogniser

    /** The system's part of it is made up here: a finger's place and speed. Its touches cannot be, as it reads them itself. */
    private final class Thumb: ThumbRecognizer {
        var at = CGPoint.zero
        var going = CGPoint.zero
        var now = UIGestureRecognizer.State.possible
        override var state: UIGestureRecognizer.State {
            get { now }
            set { now = newValue }
        }
        override func translation(in view: UIView?) -> CGPoint { at }
        override func velocity(in view: UIView?) -> CGPoint { going }
    }

    /** The focus would never move again if the reader thought a finger was still down. */
    func testAGestureThatEndsWithoutTheEndOfItsTouchLiftsTheFinger() {
        reader.bar = bar(at: 500)
        let thumb = Thumb(reader: reader)
        thumb.landed()
        reader.moved(CGPoint(x: 100, y: 0), speed: 200, across: Self.width)
        XCTAssertTrue(reader.keepsFocus)
        thumb.reset()
        XCTAssertFalse(thumb.touching)
        XCTAssertFalse(reader.keepsFocus)
    }

    func testTheRecogniserTellsOfAFinger() throws {
        reader.bar = bar(at: 500)
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: Self.width, height: 500))
        // a swipe is measured on the window, so it goes as far on a narrow view
        let view = UIView(frame: CGRect(x: 0, y: 0, width: 100, height: 50))
        window.addSubview(view)
        let thumb = Thumb(reader: reader)
        view.addGestureRecognizer(thumb)
        XCTAssertEqual(thumb.allowedTouchTypes, [NSNumber(value: UITouch.TouchType.indirect.rawValue)])
        XCTAssertEqual(thumb.allowedPressTypes, [], "a click is not its business")

        thumb.landed()
        XCTAssertTrue(thumb.touching)
        (thumb.now, thumb.at, thumb.going) = (.began, CGPoint(x: 40, y: 0), CGPoint(x: -200, y: 900))
        thumb.moved()
        (thumb.now, thumb.at) = (.changed, CGPoint(x: 240, y: 0))
        thumb.moved()
        XCTAssertEqual(try XCTUnwrap(reader.marker), 510e6, accuracy: 1)
        thumb.lifted()
        XCTAssertFalse(thumb.touching)
        XCTAssertFalse(reader.scrubbing)
        XCTAssertEqual(sent.last, "scrub 510")

        // the end of its own recognition is no movement, and what comes after is
        thumb.landed()
        (thumb.now, thumb.at) = (.ended, CGPoint(x: 900, y: 0))
        thumb.moved()
        XCTAssertFalse(reader.scrubbing)
        thumb.now = .changed
        thumb.moved()
        XCTAssertTrue(reader.scrubbing)
        thumb.lifted()
        XCTAssertFalse(thumb.touching)
        XCTAssertFalse(reader.scrubbing)
    }

    func testAMaskedTimelineMovesNoMarker() {
        reader.bar = bar(at: 500, canSeek: false)
        reader.touched()
        move(100)
        move(500)
        reader.lifted()
        XCTAssertEqual(sent, ["scrub 500"], "once, for the script to say why")
        XCTAssertNil(reader.marker)
    }

    func testHowFarASwipeGoes() {
        XCTAssertEqual(RemoteReader.distance(1, speed: 0.3, durationUs: Self.film), 0.05 * Self.film, accuracy: 1)
        XCTAssertEqual(RemoteReader.distance(1, speed: 4, durationUs: Self.film), 0.25 * Self.film, accuracy: 1)
        XCTAssertEqual(RemoteReader.distance(1, speed: 0, durationUs: Self.film), 0.05 * Self.film, accuracy: 1)
        XCTAssertEqual(RemoteReader.distance(1, speed: 40, durationUs: Self.film), 0.25 * Self.film, accuracy: 1)
        XCTAssertEqual(RemoteReader.distance(-0.5, speed: 4, durationUs: Self.film), -0.125 * Self.film, accuracy: 1)
        var last = 0.0
        for step in 0...100 {
            let next = RemoteReader.distance(1, speed: Double(step) / 20, durationUs: Self.film)
            XCTAssertGreaterThanOrEqual(next, last)
            last = next
        }
    }

    func testAQuickSwipeGoesFurther() throws {
        reader.bar = bar(at: 0)
        reader.touched()
        move(40, speed: 4000)
        move(840, speed: 4000)
        XCTAssertEqual(try XCTUnwrap(reader.marker), 200e6, accuracy: 1)
    }

    // MARK: help

    private func move(_ x: Double, _ y: Double = 0, speed: Double = 200) {
        reader.moved(CGPoint(x: x, y: y), speed: speed, across: Self.width)
    }

    private func swipe(_ x: Double) {
        reader.touched()
        move(x)
        reader.lifted()
    }

    /** The bar of a film at `at` seconds, with the script's marker at `scrub`. */
    private func bar(at: Double = 100, scrub: Double? = nil, canSeek: Bool = true) -> PlayerBar {
        PlayerBar(
            title: "Starfall Wanderer", line: nil, timeUs: at * 1e6, time: "", durationUs: Self.film, length: "", chapterStarts: [],
            canSeek: canSeek, chapter: nil, scrub: scrub.map { PlayerBarScrub(timeUs: $0 * 1e6, time: "", chapter: nil) }, scan: nil,
            buttons: [], masked: "", mayHide: false
        )
    }

    private static func words(_ action: Action) -> String {
        switch action {
        case let .key(key, phase): "\(key.rawValue) \(phase.rawValue)"
        case let .scrub(timeUs): "scrub \(Int((timeUs / 1e6).rounded()))"
        case let .seek(timeUs): "seek \(Int((timeUs / 1e6).rounded()))"
        case .back: "back"
        default: "?"
        }
    }
}
