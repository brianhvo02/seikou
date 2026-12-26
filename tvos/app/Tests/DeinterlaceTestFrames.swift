// SPDX-License-Identifier: LGPL-3.0-or-later
import CoreVideo
import XCTest

/** The made frames of `deinterlace-fixture.bin`, with the counts and pictures the engine's CPU references give for them. */
struct Fixture: Decodable {
    struct Measure: Decodable { let prev: Int; let cur: Int; let next: Int; let counts: [UInt32] }
    /** Which rows or which field a picture is drawn from: `DrawPlan` in the engine. */
    struct Plan: Decodable {
        let kind: String
        let even: Int?, odd: Int?
        let prev: Int?, cur: Int?, next: Int?, parity: Int?, dspParity: Int?, intra: Bool?
    }
    /** `offset` in bytes into the file. */
    struct Picture: Decodable { let name: String; let plan: Plan; let cheap: Bool; let offset: Int }

    let width: Int
    let height: Int
    let frames: Int
    let measures: [Measure]
    let pictures: [Picture]
    private var bytes: [UInt8] = []

    private enum CodingKeys: CodingKey { case width, height, frames, measures, pictures }
    private final class InTheTests {}

    static func load() throws -> Fixture {
        let bundle = Bundle(for: InTheTests.self)
        let read = { (kind: String) in try Data(contentsOf: XCTUnwrap(bundle.url(forResource: "deinterlace-fixture", withExtension: kind))) }
        var out = try JSONDecoder().decode(Fixture.self, from: read("json"))
        out.bytes = [UInt8](try read("bin"))
        return out
    }

    /** Frame `i`. */
    func frame(_ i: Int) -> CVPixelBuffer { buffer(at: i * width * height * 3 / 2) }

    /** The frame or picture whose bytes start at `offset`. */
    func buffer(at offset: Int) -> CVPixelBuffer {
        let out = makeBuffer(width, height)
        CVPixelBufferLockBaseAddress(out, [])
        defer { CVPixelBufferUnlockBaseAddress(out, []) }
        var from = offset
        for plane in 0..<2 {
            let base = CVPixelBufferGetBaseAddressOfPlane(out, plane)!, stride = CVPixelBufferGetBytesPerRowOfPlane(out, plane)
            for row in 0..<CVPixelBufferGetHeightOfPlane(out, plane) {
                bytes[from..<from + width].withUnsafeBytes { _ = memcpy(base + row * stride, $0.baseAddress!, width) }
                from += width
            }
        }
        return out
    }
}

/** An empty buffer as the decoder's kept pictures are made: an IOSurface Metal can read. */
func makeBuffer(_ width: Int, _ height: Int, _ format: OSType = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange) -> CVPixelBuffer {
    var out: CVPixelBuffer?
    let attributes: [CFString: Any] = [kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary, kCVPixelBufferMetalCompatibilityKey: true]
    CVPixelBufferCreate(nil, width, height, format, attributes as CFDictionary, &out)
    return out!
}

/** A buffer's two planes, rows packed. */
func bytes(of image: CVPixelBuffer) -> [UInt8] {
    CVPixelBufferLockBaseAddress(image, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(image, .readOnly) }
    return [0, 1].flatMap { plane -> [UInt8] in
        let base = CVPixelBufferGetBaseAddressOfPlane(image, plane)!, stride = CVPixelBufferGetBytesPerRowOfPlane(image, plane)
        let row = CVPixelBufferGetWidthOfPlane(image, plane) * (plane + 1)
        return (0..<CVPixelBufferGetHeightOfPlane(image, plane)).flatMap { Array(UnsafeRawBufferPointer(start: base + $0 * stride, count: row)) }
    }
}
