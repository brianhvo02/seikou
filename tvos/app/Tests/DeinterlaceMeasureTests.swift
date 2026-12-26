// SPDX-License-Identifier: LGPL-3.0-or-later
import CoreVideo
import Metal
import XCTest
@testable import Seikou

/** The field measurements on the GPU, against the engine's own counts, and the queue they are asked through. */
final class DeinterlaceMeasureTests: XCTestCase {
    private func deinterlace() throws -> Deinterlace { try XCTUnwrap(Deinterlace(device: try XCTUnwrap(MTLCreateSystemDefaultDevice()))) }

    /** One whose slots 0 to 4 hold the fixture's frames. */
    private func bound(_ f: Fixture) throws -> Deinterlace {
        let d = try deinterlace()
        for i in 0..<f.frames { d.bind(slot: i, picture: f.frame(i)) }
        return d
    }

    // MARK: the counts

    func testTheFramesAreTheFixturesBytes() throws {
        let f = try Fixture.load()
        XCTAssertEqual(bytes(of: f.frame(0)).count, f.width * f.height * 3 / 2)
        XCTAssertEqual(bytes(of: f.buffer(at: f.pictures[0].offset)), bytes(of: f.frame(2)), "the woven picture is frame 2")
    }

    func testCountsEqualTheEnginesOnTheSameFrames() throws {
        let f = try Fixture.load(), d = try bound(f)
        for (k, m) in f.measures.enumerated() { d.measure(id: k, prev: m.prev, cur: m.cur, next: m.next) }
        d.settle()
        let news = d.take()
        XCTAssertEqual(news.failure, "")
        XCTAssertEqual(news.answers.count, f.measures.count)
        for (k, m) in f.measures.enumerated() {
            let counts = news.answers.first { $0.id == k }?.counts
            print("measure \(k): \(counts ?? []), the engine's \(m.counts)")
            XCTAssertEqual(counts, m.counts, "measure \(k)")
        }
        XCTAssertEqual(news.answers.first?.pixels, 136 * 72)
        XCTAssertTrue(d.take().answers.isEmpty, "an answer is told once")
    }

    func testManyMeasurementsOnTheWayAtOnceKeepTheirCounts() throws {
        let f = try Fixture.load(), d = try bound(f)
        for id in 0..<100 { let m = f.measures[id % f.measures.count]; d.measure(id: id, prev: m.prev, cur: m.cur, next: m.next) }
        d.settle()
        let answers = d.take().answers
        XCTAssertEqual(answers.map(\.id).sorted(), Array(0..<100))
        for answer in answers { XCTAssertEqual(answer.counts, f.measures[answer.id % f.measures.count].counts, "measure \(answer.id)") }
    }

    /** Sizes whose cells and blocks are cut at the edges, down to one cell, counted here by the definition's own words. */
    func testOtherSizesCountByTheDefinition() throws {
        for (width, height) in [(64, 64), (66, 6), (8, 130), (200, 134), (2, 4), (1920, 1080)] {
            let frames = (0..<3).map { made(width, height, seed: UInt32($0 + 1)) }
            let d = try deinterlace()
            for (i, frame) in frames.enumerated() { d.bind(slot: i, picture: frame) }
            d.settle()
            let from = CACurrentMediaTime()
            d.measure(id: 0, prev: 0, cur: 1, next: 2)
            d.settle()
            let ms = (CACurrentMediaTime() - from) * 1000
            let counts = d.take().answers.first?.counts
            print("measured \(width)x\(height) in \(String(format: "%.1f", ms)) ms: \(counts ?? [])")
            XCTAssertEqual(counts, counted(frames.map { Array(bytes(of: $0)[..<(width * height)]) }, width, height), "\(width)x\(height)")
        }
    }

    /** Stripes that shift from field to field and frame to frame, with noise: it combs in many places, and not in all. */
    private func made(_ width: Int, _ height: Int, seed: UInt32) -> CVPixelBuffer {
        let out = makeBuffer(width, height)
        CVPixelBufferLockBaseAddress(out, [])
        defer { CVPixelBufferUnlockBaseAddress(out, []) }
        let base = CVPixelBufferGetBaseAddressOfPlane(out, 0)!.assumingMemoryBound(to: UInt8.self), stride = CVPixelBufferGetBytesPerRowOfPlane(out, 0)
        var state = seed
        for y in 0..<height {
            for x in 0..<width {
                state = state &* 1_664_525 &+ 1_013_904_223
                let bright = ((x + (y & 1) * 9 + Int(seed) * 5) / 11) % 2 == 0
                base[y * stride + x] = UInt8((bright ? 180 : 60) + Int(state >> 16) % 40)
            }
        }
        return out
    }

    /** The ten counts as `FrameMetrics` in the engine defines them. */
    private func counted(_ frames: [[UInt8]], _ width: Int, _ height: Int) -> [UInt32] {
        func sign(_ c: Int, _ up: Int, _ down: Int, _ up2: Int, _ down2: Int) -> Int {
            let du = c - up, dd = c - down
            guard (du > 0) == (dd > 0), min(abs(du), abs(dd)) > 12, abs(2 * c - up2 - down2) < 2 * min(abs(du), abs(dd)) else { return 0 }
            return du.signum()
        }
        let across = (width + 63) / 64, down = (height + 63) / 64
        // a row and a column of empty cells past the edge
        let row = across + 1
        var most: [UInt32] = [], totals: [UInt32] = []
        // the frames the even and the odd rows are from: woven, topPrev, bottomPrev, topNext, bottomNext
        for (even, odd) in [(1, 1), (1, 0), (0, 1), (1, 2), (2, 1)] {
            let at = { (x: Int, y: Int) in Int(frames[y % 2 == 0 ? even : odd][y * width + x]) }
            var cells = [UInt32](repeating: 0, count: row * (down + 1))
            if height >= 5, width >= 3 {
                for y in 2..<height - 2 {
                    let signs = (0..<width).map { sign(at($0, y), at($0, y - 1), at($0, y + 1), at($0, y - 2), at($0, y + 2)) }
                    for x in 1..<width - 1 where signs[x] != 0 && signs[x - 1] == signs[x] && signs[x + 1] == signs[x] { cells[y / 64 * row + x / 64] += 1 }
                }
            }
            totals.append(cells.reduce(0, +))
            var largest: UInt32 = 0
            for j in 0..<max(1, down - 1) {
                for i in 0..<max(1, across - 1) {
                    let first = j * row + i
                    largest = max(largest, cells[first] + cells[first + 1] + cells[first + row] + cells[first + row + 1])
                }
            }
            most.append(largest)
        }
        var difference: UInt32 = 0
        for (a, b) in zip(frames[1], frames[0]) { difference += UInt32(abs(Int(a) - Int(b))) }
        return most + totals[1...] + [difference]
    }

    // MARK: the queue

    func testASlotIsMeasuredAsItWasWhenAsked() throws {
        let f = try Fixture.load(), d = try bound(f), m = f.measures[1]
        d.measure(id: 1, prev: m.prev, cur: m.cur, next: m.next)
        d.bind(slot: m.cur, picture: f.frame(4))
        d.settle()
        XCTAssertEqual(d.take().answers.first?.counts, m.counts)
    }

    func testAMeasurementDoesNotWaitForTheGPU() throws {
        let f = try Fixture.load(), d = try bound(f), m = f.measures[1]
        d.settle()
        // the queue stands still on a picture that has not come, so nothing can be answered yet
        d.kept.want(7)
        d.bind(slot: 9, us: 7)
        let told = expectation(description: "the answer has come")
        d.onNews = { told.fulfill() }
        d.measure(id: 1, prev: m.prev, cur: m.cur, next: m.next)
        XCTAssertTrue(d.take().answers.isEmpty)
        d.kept.arrived(7, f.frame(0))
        wait(for: [told], timeout: 5)
        XCTAssertEqual(d.take().answers.first?.counts, m.counts)
    }

    func testAKeptPictureIsBoundByItsTime() throws {
        let f = try Fixture.load(), d = try deinterlace(), m = f.measures[1]
        for i in 0..<3 {
            d.kept.want(Double(i))
            d.bind(slot: i, us: Double(i))
            d.kept.arrived(Double(i), f.frame(i))
        }
        d.measure(id: 1, prev: m.prev, cur: m.cur, next: m.next)
        d.settle()
        XCTAssertEqual(d.take().answers.first?.counts, m.counts)
        XCTAssertEqual(d.kept.count, 0)
    }

    func testAForgottenPictureIsLetGoAndABoundOneStays() throws {
        let f = try Fixture.load(), d = try deinterlace(), m = f.measures[1]
        for i in 0..<4 { d.kept.want(Double(i)) }
        for i in 0..<3 {
            d.bind(slot: i, us: Double(i))
            d.forget(us: Double(i))
        }
        d.forget(us: 3)
        for i in 0..<4 { d.kept.arrived(Double(i), f.frame(i)) }
        d.measure(id: 1, prev: m.prev, cur: m.cur, next: m.next)
        d.settle()
        let news = d.take()
        XCTAssertEqual(news.failure, "")
        XCTAssertEqual(news.answers.first?.counts, m.counts)
        XCTAssertEqual(d.kept.count, 0)
    }

    func testItCanGoWhileTheGPUStillHoldsItsPictures() throws {
        let f = try Fixture.load(), m = f.measures[1]
        for round in 0..<100 {
            let d = try bound(f)
            d.measure(id: round, prev: m.prev, cur: m.cur, next: m.next)
            // the picture measured is the work's alone from here
            d.bind(slot: m.cur, picture: f.frame(4))
            d.settle()
            XCTAssertEqual(d.take().answers.first?.counts, m.counts)
        }
    }

    // MARK: failures

    func testAnEmptySlotIsAFailureNotACrash() throws {
        let f = try Fixture.load(), d = try bound(f)
        let told = expectation(description: "the failure is told")
        d.onNews = { told.fulfill() }
        d.measure(id: 0, prev: 0, cur: 9, next: 1)
        d.measure(id: 1, prev: 0, cur: 1, next: 2)
        d.settle()
        wait(for: [told], timeout: 1)
        d.onNews = nil
        let news = d.take()
        XCTAssertEqual(news.failure, "nothing in slot 9")
        XCTAssertTrue(news.answers.isEmpty)
        // told once, and nothing is done until a reset
        d.measure(id: 2, prev: 0, cur: 1, next: 2)
        d.settle()
        let after = d.take()
        XCTAssertEqual(after.failure, "")
        XCTAssertTrue(after.answers.isEmpty)
        d.reset()
        for i in 0..<3 { d.bind(slot: i, picture: f.frame(i)) }
        d.measure(id: 3, prev: 0, cur: 1, next: 2)
        d.settle()
        XCTAssertEqual(d.take().answers.map(\.id), [3])
    }

    func testASlotThatIsNotThereIsAFailure() throws {
        let f = try Fixture.load()
        for slot in [-1, 10] {
            let d = try bound(f)
            d.measure(id: 0, prev: 0, cur: 1, next: slot)
            d.settle()
            XCTAssertEqual(d.take().failure, "nothing in slot \(slot)")
            d.reset()
            d.bind(slot: slot, picture: f.frame(0))
            d.settle()
            XCTAssertEqual(d.take().failure, "no slot \(slot)")
        }
    }

    func testAPictureThatFailedOrIsNotKeptIsAFailure() throws {
        let d = try deinterlace()
        d.kept.want(5)
        d.kept.arrived(5, nil)
        d.bind(slot: 0, us: 5)
        d.settle()
        XCTAssertEqual(d.take().failure, "no picture for 5")
        d.reset()
        d.bind(slot: 0, us: 6)
        d.settle()
        XCTAssertEqual(d.take().failure, "no picture for 6")
    }

    func testAPictureInAnotherFormatIsAFailure() throws {
        let d = try deinterlace()
        d.bind(slot: 0, picture: makeBuffer(136, 72, kCVPixelFormatType_32BGRA))
        d.settle()
        XCTAssertEqual(d.take().failure, "a picture in BGRA, not 420v")
    }

    func testPicturesOfTwoSizesAreAFailure() throws {
        let f = try Fixture.load(), d = try bound(f)
        d.bind(slot: 0, picture: makeBuffer(64, 64))
        d.measure(id: 0, prev: 0, cur: 1, next: 2)
        d.settle()
        XCTAssertEqual(d.take().failure, "pictures of two sizes")
    }

    func testAMeasurementTheGPUFailsAtIsAnsweredWithNothing() throws {
        let f = try Fixture.load(), d = try bound(f)
        d.succeeded = { _ in false }
        d.measure(id: 4, prev: 0, cur: 1, next: 2)
        d.settle()
        let news = d.take()
        XCTAssertEqual(news.answers.map(\.id), [4])
        XCTAssertNil(news.answers[0].counts)
    }

    // MARK: a reset

    func testAResetSkipsWhatWasQueuedBeforeIt() throws {
        let f = try Fixture.load(), d = try bound(f)
        d.settle()
        d.kept.want(7)
        d.bind(slot: 0, us: 7)
        d.measure(id: 0, prev: 0, cur: 1, next: 2)
        Thread.sleep(forTimeInterval: 0.05)
        let from = CACurrentMediaTime()
        d.reset()
        XCTAssertLessThan(CACurrentMediaTime() - from, 0.05, "a reset waits for nothing")
        d.settle()
        XCTAssertLessThan(CACurrentMediaTime() - from, 0.5, "the bind that waited has given up")
        let news = d.take()
        XCTAssertTrue(news.answers.isEmpty)
        XCTAssertEqual(news.failure, "")
        // the slots are empty too
        d.measure(id: 1, prev: 0, cur: 1, next: 2)
        d.settle()
        XCTAssertEqual(d.take().failure, "nothing in slot 0")
    }

    func testAResetDropsAFailureNotYetTold() throws {
        let d = try deinterlace()
        d.measure(id: 0, prev: 0, cur: 0, next: 0)
        d.settle()
        d.reset()
        XCTAssertEqual(d.take().failure, "")
    }

    func testANewStreamsPictureIsNotTakenByAnOldCall() throws {
        let f = try Fixture.load(), d = try deinterlace()
        for _ in 0..<100 {
            d.kept.want(7)
            d.bind(slot: 0, us: 7)
            d.forget(us: 8)
            d.reset()
            for us in [7.0, 8] {
                d.kept.want(us)
                d.kept.arrived(us, f.frame(0))
            }
            d.settle()
            XCTAssertEqual(d.kept.count, 2)
            XCTAssertEqual(d.take().failure, "")
            d.reset()
        }
    }

    func testAnAnswerTheGPUGivesAfterAResetIsDropped() throws {
        let f = try Fixture.load(), d = try bound(f)
        let done = expectation(description: "the GPU is done"), after = DispatchSemaphore(value: 0)
        // the reset comes when the work is done and not yet told of
        d.succeeded = { _ in
            done.fulfill()
            after.wait()
            return true
        }
        d.measure(id: 1, prev: 0, cur: 1, next: 2)
        wait(for: [done], timeout: 5)
        d.reset()
        after.signal()
        d.settle()
        XCTAssertTrue(d.take().answers.isEmpty)
    }

    // MARK: off screen

    func testOffScreenNothingIsDoneAndNothingFails() throws {
        let f = try Fixture.load(), d = try bound(f), m = f.measures[1]
        d.settle()
        d.setOnScreen(false)
        d.kept.want(7)
        d.kept.arrived(7, nil)
        XCTAssertTrue(d.kept.awaits(7), "a picture lost with the decoder is still awaited")
        d.bind(slot: 9, us: 7)
        d.measure(id: 1, prev: m.prev, cur: m.cur, next: m.next)
        Thread.sleep(forTimeInterval: 0.1)
        XCTAssertTrue(d.take().answers.isEmpty)
        d.setOnScreen(true)
        d.kept.arrived(7, f.frame(0))
        d.settle()
        let news = d.take()
        XCTAssertEqual(news.failure, "")
        XCTAssertEqual(news.answers.first?.counts, m.counts)
    }

    func testWorkTheGPURefusedOffScreenIsDoneOnTheWayBack() throws {
        let f = try Fixture.load(), d = try bound(f), m = f.measures[1]
        d.settle()
        let lock = NSLock()
        var given = 0
        let refused = expectation(description: "refused")
        d.succeeded = { [unowned d] work in
            lock.lock()
            defer { lock.unlock() }
            given += 1
            if given > 1 { return work.status == .completed }
            d.setOnScreen(false)
            refused.fulfill()
            return false
        }
        d.measure(id: 1, prev: m.prev, cur: m.cur, next: m.next)
        wait(for: [refused], timeout: 5)
        Thread.sleep(forTimeInterval: 0.05)
        XCTAssertTrue(d.take().answers.isEmpty)
        d.setOnScreen(true)
        d.settle()
        XCTAssertEqual(given, 2)
        XCTAssertEqual(d.take().answers.first?.counts, m.counts)
    }

    func testAResetOffScreenLetsNothingWait() throws {
        let f = try Fixture.load(), d = try bound(f)
        d.settle()
        d.setOnScreen(false)
        d.kept.want(7)
        d.bind(slot: 0, us: 7)
        d.reset()
        d.settle()
        d.setOnScreen(true)
        XCTAssertEqual(d.take().failure, "")
    }
}
