// SPDX-License-Identifier: LGPL-3.0-or-later
import CoreMedia
import CoreVideo
import Metal
import XCTest
@testable import Seikou

/** Pictures drawn from kept ones, against the engine's own references. */
final class DeinterlaceDrawTests: XCTestCase {
    /** One whose slots 0 to 4 hold the fixture's frames. */
    private func bound(_ f: Fixture) throws -> Deinterlace {
        let d = try XCTUnwrap(Deinterlace(device: try XCTUnwrap(MTLCreateSystemDefaultDevice())))
        for i in 0..<f.frames { d.bind(slot: i, picture: f.frame(i)) }
        return d
    }

    private func draw(_ p: Fixture.Picture, with d: Deinterlace) throws {
        let plan = p.plan
        if plan.kind == "rows" { return d.drawRows(even: try XCTUnwrap(plan.even), odd: try XCTUnwrap(plan.odd)) }
        d.drawField(
            prev: try XCTUnwrap(plan.prev), cur: try XCTUnwrap(plan.cur), next: try XCTUnwrap(plan.next), parity: try XCTUnwrap(plan.parity),
            dspParity: try XCTUnwrap(plan.dspParity), intra: try XCTUnwrap(plan.intra), cheap: p.cheap)
    }

    private func picture(_ name: String, _ f: Fixture) throws -> Fixture.Picture { try XCTUnwrap(f.pictures.first { $0.name == name }) }

    func testEveryPictureEqualsTheEnginesByteForByte() throws {
        let f = try Fixture.load(), d = try bound(f)
        XCTAssertEqual(f.pictures.count, 13)
        for p in f.pictures {
            try draw(p, with: d)
            d.settle()
            XCTAssertEqual(d.take().failure, "", p.name)
            let got = bytes(of: try XCTUnwrap(d.drawn, p.name)), expected = bytes(of: f.buffer(at: p.offset))
            XCTAssertEqual(got.count, expected.count, p.name)
            let apart = zip(got, expected).map { abs(Int($0) - Int($1)) }
            print("drawn \(p.name): \(apart.filter { $0 > 0 }.count) of \(expected.count) bytes differ, by \(apart.max() ?? 0) at most")
            XCTAssertTrue(got == expected, p.name)
        }
    }

    func testAPictureKeepsItsSourcesColourAndShapeButNotItsFields() throws {
        let f = try Fixture.load(), d = try bound(f), source = f.frame(2)
        let aspect = [kCVImageBufferPixelAspectRatioHorizontalSpacingKey: 10, kCVImageBufferPixelAspectRatioVerticalSpacingKey: 11] as CFDictionary
        let stays: [(CFString, CFTypeRef)] = [
            (kCVImageBufferYCbCrMatrixKey, kCVImageBufferYCbCrMatrix_ITU_R_601_4), (kCVImageBufferColorPrimariesKey, kCVImageBufferColorPrimaries_SMPTE_C),
            (kCVImageBufferTransferFunctionKey, kCVImageBufferTransferFunction_ITU_R_709_2), (kCVImageBufferPixelAspectRatioKey, aspect),
        ]
        let goes: [(CFString, CFTypeRef)] = [
            (kCVImageBufferFieldCountKey, 2 as CFNumber), (kCVImageBufferFieldDetailKey, kCVImageBufferFieldDetailTemporalTopFirst),
        ]
        for (key, value) in stays + goes { CVBufferSetAttachment(source, key, value, .shouldPropagate) }
        d.bind(slot: 2, picture: source)
        for name in ["weave", "top-mid"] {
            try draw(try picture(name, f), with: d)
            d.settle()
            let drawn = try XCTUnwrap(d.drawn)
            for (key, value) in stays { XCTAssertTrue(CFEqual(CVBufferCopyAttachment(drawn, key, nil), value), "\(name): \(key)") }
            for (key, _) in goes { XCTAssertNil(CVBufferCopyAttachment(drawn, key, nil), "\(name): \(key)") }
        }
        // a buffer used before carries nothing over from the picture it held
        d.bind(slot: 2, picture: f.frame(2))
        for _ in 0..<8 {
            try draw(try picture("weave", f), with: d)
            d.settle()
            XCTAssertNil(CVBufferCopyAttachment(try XCTUnwrap(d.drawn), kCVImageBufferColorPrimariesKey, nil))
        }
    }

    func testThePictureIsANewBufferEachTime() throws {
        let f = try Fixture.load(), d = try bound(f), one = try picture("weave", f), two = try picture("top-mid", f)
        try draw(one, with: d)
        d.settle()
        let first = try XCTUnwrap(d.drawn)
        try draw(two, with: d)
        d.settle()
        let second = try XCTUnwrap(d.drawn)
        XCTAssertNotEqual(IOSurfaceGetID(try XCTUnwrap(CVPixelBufferGetIOSurface(first)).takeUnretainedValue()), IOSurfaceGetID(try XCTUnwrap(CVPixelBufferGetIOSurface(second)).takeUnretainedValue()))
        XCTAssertTrue(bytes(of: first) == bytes(of: f.buffer(at: one.offset)))
        XCTAssertEqual(CVPixelBufferGetPixelFormatType(first), kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)
    }

    func testAPictureIsDrawnFromWhatTheSlotsHeldWhenAsked() throws {
        let f = try Fixture.load(), d = try bound(f), p = try picture("top-mid", f)
        try draw(p, with: d)
        for slot in 1...3 { d.bind(slot: slot, picture: f.frame(4)) }
        d.settle()
        XCTAssertTrue(bytes(of: try XCTUnwrap(d.drawn)) == bytes(of: f.buffer(at: p.offset)))
    }

    func testAnotherSizeGetsBuffersOfItsOwn() throws {
        let f = try Fixture.load(), d = try bound(f)
        try draw(try picture("weave", f), with: d)
        d.bind(slot: 0, picture: makeBuffer(64, 48))
        d.drawRows(even: 0, odd: 0)
        d.settle()
        XCTAssertEqual(d.take().failure, "")
        XCTAssertEqual(CVPixelBufferGetWidth(try XCTUnwrap(d.drawn)), 64)
        XCTAssertEqual(CVPixelBufferGetHeight(try XCTUnwrap(d.drawn)), 48)
    }

    func testADrawFromAnEmptySlotIsAFailure() throws {
        let f = try Fixture.load()
        for ask in [{ $0.drawRows(even: 0, odd: 9) }, { $0.drawField(prev: 0, cur: 1, next: 9, parity: 0, dspParity: 1, intra: false, cheap: false) }] as [(Deinterlace) -> Void] {
            let d = try bound(f)
            ask(d)
            d.settle()
            XCTAssertEqual(d.take().failure, "nothing in slot 9")
            XCTAssertNil(d.drawn)
        }
    }

    func testADrawTheGPUFailsAtIsAFailure() throws {
        let f = try Fixture.load(), d = try bound(f)
        d.succeeded = { _ in false }
        d.drawRows(even: 0, odd: 0)
        d.settle()
        XCTAssertEqual(d.take().failure, "a picture could not be drawn")
        XCTAssertNil(d.drawn)
    }

    func testDrawingFromPicturesOfTwoSizesIsAFailure() throws {
        let f = try Fixture.load(), d = try bound(f)
        d.bind(slot: 1, picture: makeBuffer(64, 64))
        d.drawRows(even: 0, odd: 1)
        d.settle()
        XCTAssertEqual(d.take().failure, "pictures of two sizes")
    }

    func testADrawTheGPURefusedOffScreenIsDoneOnTheWayBack() throws {
        let f = try Fixture.load(), d = try bound(f), p = try picture("top-mid", f)
        d.settle()
        let refused = expectation(description: "refused")
        var given = 0
        d.succeeded = { [unowned d] work in
            given += 1
            if given > 1 { return work.status == .completed }
            d.setOnScreen(false)
            refused.fulfill()
            return false
        }
        try draw(p, with: d)
        wait(for: [refused], timeout: 5)
        d.setOnScreen(true)
        d.settle()
        XCTAssertEqual(given, 2)
        XCTAssertEqual(d.take().failure, "")
        XCTAssertTrue(bytes(of: try XCTUnwrap(d.drawn)) == bytes(of: f.buffer(at: p.offset)))
    }

    /** The picture behind the refused one is finished first, and each still goes out with its own time, in the order asked. */
    func testARefusedDrawDoneBehindALaterOneKeepsItsPlaceAndTime() throws {
        let f = try Fixture.load(), d = try bound(f), a = try picture("top-mid", f), b = try picture("bottom-mid", f)
        d.settle()
        let lock = NSLock()
        var shown: [CMSampleBuffer] = [], given = 0
        d.present = { sample in lock.withLock { shown.append(sample) } }
        d.clock = { (0, false) }
        let asked = DispatchSemaphore(value: 0), refused = expectation(description: "refused")
        d.succeeded = { [unowned d] work in
            given += 1
            if given > 1 { return work.status == .completed }
            asked.wait()
            d.setOnScreen(false)
            refused.fulfill()
            return false
        }
        try draw(a, with: d)
        d.show(us: 1_000_000, durationUs: 16_683)
        try draw(b, with: d)
        d.show(us: 1_016_683, durationUs: 16_683)
        Thread.sleep(forTimeInterval: 0.2)
        asked.signal()
        wait(for: [refused], timeout: 5)
        d.setOnScreen(true)
        d.settle()
        XCTAssertEqual(given, 3)
        XCTAssertEqual(d.take().failure, "")
        XCTAssertEqual(shown.map { CMSampleBufferGetPresentationTimeStamp($0).value }, [1_000_000, 1_016_683])
        for (sample, p) in zip(shown, [a, b]) { XCTAssertTrue(bytes(of: try XCTUnwrap(CMSampleBufferGetImageBuffer(sample))) == bytes(of: f.buffer(at: p.offset)), p.name) }
    }

    /** The time of a picture of a television's size, for the record; the simulator's says nothing of a television. */
    func testAWholePictureIsDrawn() throws {
        let f = try Fixture.load(), d = try bound(f)
        for slot in 0..<3 { d.bind(slot: slot, picture: makeBuffer(1920, 1080)) }
        d.settle()
        for cheap in [false, true] {
            let from = CACurrentMediaTime()
            d.drawField(prev: 0, cur: 1, next: 2, parity: 0, dspParity: 1, intra: false, cheap: cheap)
            d.settle()
            print("drew 1920x1080\(cheap ? ", cheap" : "") in \(String(format: "%.1f", (CACurrentMediaTime() - from) * 1000)) ms")
            XCTAssertEqual(d.take().failure, "")
            XCTAssertNotNil(d.drawn)
        }
    }
}
