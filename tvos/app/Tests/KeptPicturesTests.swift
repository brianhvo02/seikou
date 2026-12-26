// SPDX-License-Identifier: LGPL-3.0-or-later
import CoreVideo
import VideoToolbox
import XCTest
@testable import Seikou

/** Decoded pictures kept by their time, and the decoder that gives them. */
final class KeptPicturesTests: XCTestCase {
    private let elsewhere = DispatchQueue(label: "KeptPicturesTests", attributes: .concurrent)

    private func picture() throws -> CVPixelBuffer {
        var out: CVPixelBuffer?
        CVPixelBufferCreate(nil, 16, 16, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, nil, &out)
        return try XCTUnwrap(out)
    }

    /** What `body` gives, and the seconds it took. */
    private func timed<T>(_ body: () -> T) -> (T, TimeInterval) {
        let from = CACurrentMediaTime()
        return (body(), CACurrentMediaTime() - from)
    }

    /** Takes the picture of `us` on another thread, runs `meanwhile` once that is under way, and gives what was taken and the seconds from then on. */
    private func taken(_ kept: KeptPictures, _ us: Double, era: Int? = nil, _ meanwhile: () -> Void) -> (CVPixelBuffer?, TimeInterval) {
        let done = expectation(description: "taken")
        var got: CVPixelBuffer?
        elsewhere.async {
            got = kept.take(us, timeout: 5, era: era)
            done.fulfill()
        }
        Thread.sleep(forTimeInterval: 0.05)
        let (_, seconds) = timed {
            meanwhile()
            wait(for: [done], timeout: 6)
        }
        return (got, seconds)
    }

    func testAPictureIsTakenOnceItHasCome() throws {
        let kept = KeptPictures(), sent = try picture()
        kept.want(1000)
        elsewhere.asyncAfter(deadline: .now() + 0.05) { kept.arrived(1000, sent) }
        XCTAssertTrue(kept.take(1000) === sent)
        XCTAssertEqual(kept.count, 0)
        XCTAssertNil(kept.take(1000), "a picture is taken once")
    }

    func testTakeGivesUpAfterItsTimeout() {
        let kept = KeptPictures()
        kept.want(1000)
        let (got, seconds) = timed { kept.take(1000, timeout: 0.05) }
        XCTAssertNil(got)
        XCTAssertGreaterThanOrEqual(seconds, 0.045)
        XCTAssertLessThan(seconds, 0.2)
        XCTAssertFalse(kept.awaits(1000), "a picture given up is not kept when it comes after all")
    }

    func testAFailedPictureIsNotWaitedFor() {
        let kept = KeptPictures()
        kept.want(1000)
        kept.arrived(1000, nil)
        let (got, seconds) = timed { kept.take(1000) }
        XCTAssertNil(got)
        XCTAssertLessThan(seconds, 0.05)
    }

    func testAFailureWakesWhoeverWaits() {
        let kept = KeptPictures()
        kept.want(1000)
        let (got, seconds) = taken(kept, 1000) { kept.arrived(1000, nil) }
        XCTAssertNil(got)
        XCTAssertLessThan(seconds, 0.2)
    }

    func testAResetWakesWhoeverWaits() {
        let kept = KeptPictures()
        kept.want(1000)
        let (got, seconds) = taken(kept, 1000) { kept.reset() }
        XCTAssertNil(got)
        XCTAssertLessThan(seconds, 0.2)
    }

    func testAPictureWantedAgainAfterAResetIsNotTheOldWaitersToTake() throws {
        let kept = KeptPictures(), new = try picture()
        kept.want(1000)
        let before = kept.era
        let (got, _) = taken(kept, 1000, era: before) {
            kept.reset()
            kept.want(1000)
            kept.arrived(1000, new)
        }
        XCTAssertNil(got)
        XCTAssertNil(kept.take(1000, era: before), "nor of one that asks late")
        XCTAssertTrue(kept.take(1000, era: kept.era) === new)
    }

    func testWhatIsNotWantedIsNotKept() throws {
        let kept = KeptPictures()
        kept.arrived(1000, try picture())
        XCTAssertEqual(kept.count, 0)
        kept.want(2000)
        kept.forget(2000)
        kept.arrived(2000, try picture())
        XCTAssertEqual(kept.count, 0)
        let (got, seconds) = timed { kept.take(2000) }
        XCTAssertNil(got)
        XCTAssertLessThan(seconds, 0.05)
    }

    func testAwaitsOnlyWhatHasNotCome() throws {
        let kept = KeptPictures()
        XCTAssertFalse(kept.awaits(1000))
        kept.want(1000)
        kept.want(2000)
        XCTAssertTrue(kept.awaits(1000))
        kept.arrived(1000, try picture())
        kept.arrived(2000, nil)
        XCTAssertFalse(kept.awaits(1000))
        XCTAssertFalse(kept.awaits(2000))
        XCTAssertEqual(kept.count, 1)
    }

    func testWhilePausedNothingTimesOutOrFails() throws {
        let kept = KeptPictures(), sent = try picture()
        kept.want(1000)
        let done = expectation(description: "taken")
        var got: CVPixelBuffer?
        elsewhere.async {
            got = kept.take(1000, timeout: 0.1)
            done.fulfill()
        }
        kept.paused = true
        kept.arrived(1000, nil)
        Thread.sleep(forTimeInterval: 0.2)
        XCTAssertTrue(kept.awaits(1000))
        kept.paused = false
        // the whole timeout runs from here
        Thread.sleep(forTimeInterval: 0.05)
        kept.arrived(1000, sent)
        wait(for: [done], timeout: 2)
        XCTAssertTrue(got === sent)
    }

    private func decode(_ units: [InterlacedUnit], into video: VideoOut, keep: Bool) {
        for unit in units { unit.data.withUnsafeBufferPointer { video.decode($0.baseAddress!, $0.count, ptsUs: unit.us, key: unit.key, keep: keep) } }
    }

    func testKeptPicturesComeFromTheDecoderInTheFormatAskedFor() throws {
        let units = try InterlacedUnit.all(), kept = KeptPictures(), video = VideoOut()
        XCTAssertEqual(units.count, 48)
        video.kept = kept
        decode(units, into: video, keep: true)
        for unit in units {
            let picture = try XCTUnwrap(kept.take(unit.us), "no picture for \(unit.us)")
            XCTAssertEqual(CVPixelBufferGetPixelFormatType(picture), kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)
            XCTAssertEqual(CVPixelBufferGetWidth(picture), 1920)
            XCTAssertNotNil(CVPixelBufferGetIOSurface(picture))
        }
        XCTAssertEqual(kept.count, 0)
        XCTAssertEqual(video.rate, 0, "kept units say nothing of the pictures' rate")
    }

    func testAFlushDropsWhatIsKeptAndStillInside() throws {
        let units = try InterlacedUnit.all(), kept = KeptPictures(), video = VideoOut()
        video.kept = kept
        decode(units, into: video, keep: true)
        video.flush()
        XCTAssertEqual(kept.count, 0)
        XCTAssertFalse(units.contains { kept.awaits($0.us) })
    }

    func testAStreamShownBeforeItIsKeptGetsPicturesToo() throws {
        let units = try InterlacedUnit.all(), kept = KeptPictures(), video = VideoOut()
        let second = try XCTUnwrap(units.lastIndex { $0.key })
        XCTAssertGreaterThan(second, 0)
        video.kept = kept
        decode(Array(units[..<second]), into: video, keep: false)
        XCTAssertEqual(kept.count, 0)
        decode(Array(units[second...]), into: video, keep: true)
        // from the key picture on in display order: those before it may need the pictures of the session that is gone
        for unit in units[second...] where unit.us >= units[second].us { XCTAssertNotNil(kept.take(unit.us), "no picture for \(unit.us)") }
    }

    func testComingBackDecodesAgainOnlyWhatIsStillAwaited() throws {
        let units = try InterlacedUnit.all(), kept = KeptPictures(), video = VideoOut()
        let gop = Array(units[..<(try XCTUnwrap(units.dropFirst().firstIndex { $0.key }))])
        video.kept = kept
        decode(gop, into: video, keep: true)
        for unit in gop { XCTAssertNotNil(kept.take(unit.us)) }
        // one of them, its picture lost with the decoder the system took
        kept.want(gop[5].us)
        video.resume()
        XCTAssertNotNil(kept.take(gop[5].us))
        XCTAssertEqual(kept.count, 0)
    }

    func testComingBackReachesAPictureFromBeforeTheLastKeyPicture() throws {
        let units = try InterlacedUnit.all(), kept = KeptPictures(), video = VideoOut()
        let second = try XCTUnwrap(units.lastIndex { $0.key })
        video.kept = kept
        decode(Array(units[..<second]), into: video, keep: true)
        for unit in units[..<second] { XCTAssertNotNil(kept.take(unit.us)) }
        // the last picture before the next key picture is lost with the decoder
        kept.want(units[second - 1].us)
        decode(Array(units[second...]), into: video, keep: true)
        for unit in units[second...] { XCTAssertNotNil(kept.take(unit.us)) }
        video.resume()
        XCTAssertNotNil(kept.take(units[second - 1].us))
        XCTAssertEqual(kept.count, 0)
    }

    /** An open group of pictures starts with parameter sets and no key unit, and a film may have nothing else after its first. */
    func testComingBackLateInAStreamWithOneKeyUnit() throws {
        let units = try InterlacedUnit.all(), kept = KeptPictures(), video = VideoOut()
        let times = units.map(\.us), length = times.max()! - times.min()! + 1_001_000 / 30
        video.kept = kept
        var last: [Double] = []
        for round in 0..<14 {
            let again = units.enumerated().map { InterlacedUnit(data: $1.data, us: $1.us + Double(round) * length, key: round == 0 && $0 == 0) }
            decode(again, into: video, keep: true)
            for unit in again { XCTAssertNotNil(kept.take(unit.us), "no picture for \(unit.us)") }
            last = again.map(\.us)
        }
        // more units than are ever remembered have gone by, and the newest pictures are lost with the decoder
        let lost = last.suffix(8)
        lost.forEach(kept.want)
        video.resume()
        for us in lost { XCTAssertNotNil(kept.take(us), "no picture for \(us)") }
        XCTAssertEqual(kept.count, 0)
    }

    func testAShownStreamsSessionIsMadeAsBefore() {
        let shown = OwnDecoder.attributes(keeping: false)
        XCTAssertEqual(shown as NSDictionary, [kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary] as [CFString: Any] as NSDictionary)
        let keeping = OwnDecoder.attributes(keeping: true)
        XCTAssertEqual(keeping[kCVPixelBufferPixelFormatTypeKey] as? OSType, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)
        XCTAssertEqual(keeping[kCVPixelBufferMetalCompatibilityKey] as? Bool, true)
        XCTAssertNotNil(keeping[kCVPixelBufferIOSurfacePropertiesKey])
    }
}
