// SPDX-License-Identifier: LGPL-3.0-or-later
import AVFoundation
import AVKit
import Metal
import XCTest
@testable import Seikou

/** Drawn pictures on their way to the layer, what is told of them, and the rate asked of the television. */
final class DeinterlaceShowTests: XCTestCase {
    /** What went to the layer, and the picture clock. */
    private final class Screen {
        private let lock = NSLock()
        private var got: [CMSampleBuffer] = []
        private var time = (us: 0.0, running: false)

        var samples: [CMSampleBuffer] { lock.withLock { got } }
        var times: [Double] { samples.map { CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp($0)) } }

        init(_ d: Deinterlace) {
            d.present = { [self] sample in lock.withLock { got.append(sample) } }
            d.clock = { [self] in lock.withLock { time } }
        }

        func clock(_ us: Double, running: Bool) { lock.withLock { time = (us, running) } }
        func clear() { lock.withLock { got = [] } }
    }

    private final class Modes: DisplayModes {
        var asked: [AVDisplayCriteria] = []
        var preferredDisplayCriteria: AVDisplayCriteria? { didSet { if let preferredDisplayCriteria { asked.append(preferredDisplayCriteria) } } }
    }

    private func bound(_ f: Fixture) throws -> (Deinterlace, Screen) {
        let d = try XCTUnwrap(Deinterlace(device: try XCTUnwrap(MTLCreateSystemDefaultDevice())))
        for i in 0..<f.frames { d.bind(slot: i, picture: f.frame(i)) }
        return (d, Screen(d))
    }

    /** Draws and shows a picture at each of `times`, in seconds. */
    private func show(_ times: [Double], with d: Deinterlace) {
        for at in times {
            d.drawRows(even: 0, odd: 1)
            d.show(us: at * 1e6, durationUs: 1e6)
        }
    }

    private func decode(_ units: [InterlacedUnit], into video: VideoOut, keep: Bool) {
        for unit in units { unit.data.withUnsafeBufferPointer { video.decode($0.baseAddress!, $0.count, ptsUs: unit.us, key: unit.key, keep: keep) } }
    }

    // MARK: showing

    func testAPictureIsShownAtItsTimeForItsDuration() throws {
        let f = try Fixture.load(), (d, screen) = try bound(f)
        d.drawRows(even: 2, odd: 2)
        d.settle()
        let drawn = try XCTUnwrap(d.drawn)
        d.show(us: 2_000_000, durationUs: 16_683)
        d.settle()
        let sample = try XCTUnwrap(screen.samples.first)
        XCTAssertEqual(screen.samples.count, 1)
        XCTAssertEqual(CMSampleBufferGetPresentationTimeStamp(sample), CMTime(value: 2_000_000, timescale: 1_000_000))
        XCTAssertEqual(CMSampleBufferGetDuration(sample), CMTime(value: 16_683, timescale: 1_000_000))
        XCTAssertTrue(CMSampleBufferGetImageBuffer(sample) === drawn)
        XCTAssertNil(d.drawn, "it is shown once")
        XCTAssertEqual(d.take().shown, 1)
    }

    func testAPictureIsShownOnceTheGPUIsThroughAndInTheOrderAsked() throws {
        let f = try Fixture.load(), (d, screen) = try bound(f), expected = f.pictures.first { $0.name == "top-mid" }!
        d.settle()
        let hold = DispatchSemaphore(value: 0)
        d.succeeded = { work in
            hold.wait()
            return work.status == .completed
        }
        d.drawField(prev: 1, cur: 2, next: 3, parity: 0, dspParity: 1, intra: false, cheap: false)
        d.show(us: 1e6, durationUs: 1e6)
        // the slots go on to other pictures as soon as the show is asked
        for slot in 1...3 { d.bind(slot: slot, picture: f.frame(0)) }
        show([2], with: d)
        Thread.sleep(forTimeInterval: 0.1)
        XCTAssertTrue(screen.samples.isEmpty)
        hold.signal()
        hold.signal()
        d.settle()
        XCTAssertEqual(screen.times, [1, 2])
        XCTAssertTrue(bytes(of: try XCTUnwrap(CMSampleBufferGetImageBuffer(screen.samples[0]))) == bytes(of: f.buffer(at: expected.offset)))
    }

    func testShowingWithNothingDrawnIsAFailure() throws {
        let (d, screen) = try bound(try Fixture.load())
        d.show(us: 0, durationUs: 1)
        d.settle()
        XCTAssertEqual(d.take().failure, "nothing drawn")
        XCTAssertTrue(screen.samples.isEmpty)
    }

    func testHowLateAPictureWasIsTold() throws {
        let (d, screen) = try bound(try Fixture.load())
        for (us, running, late) in [(2_100_000, true, 100_000), (2_100_000, false, 0), (1_900_000, true, 0)] as [(Double, Bool, Double)] {
            screen.clock(us, running: running)
            show([2], with: d)
            d.settle()
            let news = d.take()
            XCTAssertEqual(news.lateUs, late, accuracy: 0.5)
            XCTAssertEqual(news.shown, 1)
        }
        // the worst of several, once
        screen.clock(2_100_000, running: true)
        show([1.5, 2, 2.05], with: d)
        d.settle()
        XCTAssertEqual(d.take().lateUs, 600_000, accuracy: 0.5)
        XCTAssertEqual(d.take().lateUs, 0)
        XCTAssertTrue(d.status().hasSuffix("5 bound, 6 drawn, 6 shown, 4 late, measured in 0 ms at worst"), d.status())
    }

    // MARK: coming back, and a reset

    func testComingBackShowsWhatWasNotDueAndTheLastThatWas() throws {
        let (d, screen) = try bound(try Fixture.load())
        show([1, 2, 3, 4], with: d)
        d.settle()
        XCTAssertEqual(screen.times, [1, 2, 3, 4])
        screen.clear()
        screen.clock(2_500_000, running: false)
        d.showAgain()
        XCTAssertEqual(screen.times, [2, 3, 4])
        XCTAssertEqual(d.take().shown, 4, "a picture counts once")
    }

    /** A pause or the way out sets the clock back to the engine's last frame, more than a field before the picture shown last. */
    func testComingBackHasAPictureThatIsDueAlthoughTheClockWasSetBack() throws {
        let (d, screen) = try bound(try Fixture.load())
        d.settle()
        let times = (0..<30).map { 1 + Double($0) / 59.94 }
        screen.clock(1_400_000, running: true)
        show(times, with: d)
        d.settle()
        XCTAssertEqual(screen.samples.count, 30)
        screen.clear()
        screen.clock(1_370_000, running: false)
        d.showAgain()
        XCTAssertLessThanOrEqual(try XCTUnwrap(screen.times.first), 1.37)
        XCTAssertEqual(try XCTUnwrap(screen.times.last), try XCTUnwrap(times.last), accuracy: 1e-5)
        XCTAssertLessThan(screen.samples.count, 15, "those long past are forgotten")
    }

    func testWhatIsFinishedOffScreenWaitsForTheLayerToBeFilledAgain() throws {
        let (d, screen) = try bound(try Fixture.load())
        show([1, 2], with: d)
        d.settle()
        let hold = DispatchSemaphore(value: 0)
        d.succeeded = { work in
            hold.wait()
            return work.status == .completed
        }
        show([3], with: d)
        Thread.sleep(forTimeInterval: 0.1)
        d.setOnScreen(false)
        hold.signal()
        d.settle()
        XCTAssertEqual(screen.times, [1, 2])
        screen.clear()
        screen.clock(1_500_000, running: false)
        d.showAgain()
        d.setOnScreen(true)
        XCTAssertEqual(screen.times, [1, 2, 3])
    }

    func testASeekForgetsThePicturesShown() throws {
        let (d, screen) = try bound(try Fixture.load())
        show([1, 2], with: d)
        d.settle()
        screen.clear()
        d.reset()
        d.showAgain()
        XCTAssertTrue(screen.samples.isEmpty)
        XCTAssertEqual(d.take().shown, 0)
    }

    func testAPictureTheGPUFinishesAfterAResetIsNeverShown() throws {
        let f = try Fixture.load(), (d, screen) = try bound(f)
        d.settle()
        let done = expectation(description: "the GPU is done"), after = DispatchSemaphore(value: 0)
        d.succeeded = { _ in
            done.fulfill()
            after.wait()
            return true
        }
        show([1], with: d)
        wait(for: [done], timeout: 5)
        d.reset()
        after.signal()
        d.settle()
        XCTAssertTrue(screen.samples.isEmpty)
        // nor is one drawn before it taken for one drawn after
        d.succeeded = { $0.status == .completed }
        d.show(us: 1, durationUs: 1)
        d.settle()
        XCTAssertEqual(d.take().failure, "nothing drawn")
    }

    func testAFlushOfThePictureIsNoFailureOfABindThatWaits() throws {
        let (d, _) = try bound(try Fixture.load()), video = VideoOut()
        video.deinterlace = d
        d.kept.want(7)
        d.bind(slot: 0, us: 7)
        d.settleSoon()
        video.flush()
        d.settle()
        XCTAssertEqual(d.take().failure, "")
        d.measure(id: 0, prev: 0, cur: 0, next: 0)
        d.settle()
        XCTAssertEqual(d.take().failure, "nothing in slot 0")
    }

    func testAPictureThatNeverComesStopsItWithinItsTimeout() throws {
        let (d, _) = try bound(try Fixture.load())
        d.timeout = 0.1
        d.kept.want(5)
        d.bind(slot: 0, us: 5)
        let from = CACurrentMediaTime()
        d.settle()
        XCTAssertLessThan(CACurrentMediaTime() - from, 1)
        XCTAssertEqual(d.take().failure, "no picture for 5")
    }

    // MARK: the television

    /** A picture's way out in a window whose television says what it was asked for. */
    private func television() throws -> (VideoOut, Modes, UIWindow) {
        let video = VideoOut(), modes = Modes(), view = UIView(), window = UIWindow(frame: CGRect(x: 0, y: 0, width: 100, height: 100))
        window.addSubview(view)
        video.view = view
        video.displayModes = { _ in modes }
        return (video, modes, window)
    }

    private func main() { RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.1)) }

    func testTheTelevisionIsAskedOnlyWhenTold() throws {
        let units = try InterlacedUnit.all(), (video, modes, window) = try television()
        let (d, _) = try bound(try Fixture.load())
        video.deinterlace = d
        decode(Array(units[..<40]), into: video, keep: true)
        main()
        XCTAssertTrue(modes.asked.isEmpty)
        video.ask(rate: 59.94)
        main()
        XCTAssertEqual(modes.asked.count, 1)
        XCTAssertEqual(video.modeAsked, 59.94)
        XCTAssertEqual(video.rate, 0, "the units come as often as before")
        withExtendedLifetime(window) {}
    }

    func testTheUnitsAfterAFailureDoNotAskForTheirOwnRate() throws {
        let units = try InterlacedUnit.all(), (video, modes, window) = try television()
        let (d, _) = try bound(try Fixture.load())
        video.deinterlace = d
        decode(Array(units[..<4]), into: video, keep: true)
        d.reset()
        decode(Array(units[4...]), into: video, keep: false)
        main()
        XCTAssertTrue(modes.asked.isEmpty)
        // another stream asks again
        video.flush()
        decode(units, into: video, keep: false)
        main()
        XCTAssertEqual(modes.asked.count, 1)
        XCTAssertEqual(video.modeAsked, 29.97, accuracy: 0.01)
        withExtendedLifetime(window) {}
    }

    func testARateTheScriptSaysHoldsForTheUnitsShownAfterIt() throws {
        let units = try InterlacedUnit.all(), (video, modes, window) = try television()
        video.flush()
        decode(Array(units[..<1]), into: video, keep: false)
        video.ask(rate: 59.94)
        decode(Array(units[1...]), into: video, keep: false)
        main()
        XCTAssertGreaterThan(units.count, 40, "thirty would be enough to count a rate from")
        XCTAssertEqual(modes.asked.count, 1)
        XCTAssertEqual(video.modeAsked, 59.94)
        withExtendedLifetime(window) {}
    }

    func testTheTelevisionIsToldOfThePictureShownLast() throws {
        let (video, modes, window) = try television(), (d, _) = try bound(try Fixture.load())
        video.deinterlace = d
        video.ask(rate: 50)
        main()
        XCTAssertTrue(modes.asked.isEmpty, "nothing is known of the picture")
        show([1], with: d)
        d.settle()
        video.ask(rate: 50)
        main()
        XCTAssertEqual(modes.asked.count, 1)
        XCTAssertEqual(CMVideoFormatDescriptionGetDimensions(try XCTUnwrap(d.shownFormat)).width, 136)
        withExtendedLifetime(window) {}
    }

    // MARK: whole

    /** The clock waits at the first unit kept, and coming back fills the layer with what was drawn. */
    func testTheClockWaitsAtTheFirstUnitKeptAndComingBackShowsAgain() throws {
        let units = try InterlacedUnit.all(), video = VideoOut(), (d, screen) = try bound(try Fixture.load())
        video.deinterlace = d
        video.flush()
        d.clock = { video.pictureClock }
        decode(Array(units[..<12]), into: video, keep: true)
        XCTAssertEqual(video.pictureClock.us, units[0].us, accuracy: 1)
        XCTAssertFalse(video.pictureClock.running)
        d.bind(slot: 0, us: units[0].us)
        d.drawRows(even: 0, odd: 0)
        d.show(us: units[0].us, durationUs: 16_683)
        d.settle()
        XCTAssertEqual(d.take().failure, "")
        XCTAssertEqual(screen.samples.count, 1)
        d.setOnScreen(false)
        video.resume()
        XCTAssertEqual(screen.samples.count, 2)
        d.setOnScreen(true)
        XCTAssertTrue(video.status().contains("; deinterlacer: "), video.status())
    }

    /** A stream that has gone on as decoded pictures does not come back with one made before that. */
    func testComingBackToAStreamNoLongerKeptShowsNoOldPicture() throws {
        let units = try InterlacedUnit.all(), video = VideoOut(), (d, screen) = try bound(try Fixture.load())
        video.deinterlace = d
        video.flush()
        decode(Array(units[..<12]), into: video, keep: true)
        d.bind(slot: 0, us: units[0].us)
        d.drawRows(even: 0, odd: 0)
        d.show(us: units[0].us, durationUs: 16_683)
        d.settle()
        XCTAssertEqual(screen.samples.count, 1)
        decode(Array(units[24...]), into: video, keep: false)
        video.resume()
        XCTAssertEqual(screen.samples.count, 1)
    }
}

private extension Deinterlace {
    /** Gives the queue time to come to a wait. */
    func settleSoon() { Thread.sleep(forTimeInterval: 0.05) }
}
