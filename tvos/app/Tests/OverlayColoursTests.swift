// SPDX-License-Identifier: LGPL-3.0-or-later
import XCTest
@testable import Seikou

/** The app's side of an Ultra HD disc's subtitle and menu colours: the script's tables, applied a pixel at a time. */
final class OverlayColoursTests: XCTestCase {
    /** Tables that leave a pixel as it is: a code value is its own light, and light over 255 is its code. */
    private func plain(matrix: [Float] = [1, 0, 0, 0, 1, 0, 0, 0, 1], scale: Float = 1 / 255) -> OverlayColours? {
        OverlayColours(nits: (0..<256).map(Float.init), matrix: matrix, scale: [Float](repeating: scale, count: 1021), steps: 4, encode: (0..<256).map { UInt8($0) })
    }

    func testAPixelGoesThroughTheTables() throws {
        let colours = try XCTUnwrap(plain())
        let (r, g, b) = colours.convert(10, 20, 30)
        XCTAssertEqual([r, g, b], [10, 20, 30])
    }

    func testTheMatrixMixesChannelsAndNothingGoesBelowBlackOrAboveWhite() throws {
        // red takes green's light as well; blue goes negative; the scale doubles what is left
        let colours = try XCTUnwrap(plain(matrix: [1, 1, 0, 0, 1, 0, 0, -1, 1], scale: 2 / 255))
        let (r, g, b) = colours.convert(100, 60, 20)
        XCTAssertEqual([r, g, b], [255, 120, 0])
    }

    func testTablesOfTheWrongSizeAreRefused() {
        XCTAssertNil(OverlayColours(nits: [0], matrix: [Float](repeating: 0, count: 9), scale: [1, 1], steps: 4, encode: [0, 255]))
        XCTAssertNil(OverlayColours(nits: [Float](repeating: 0, count: 256), matrix: [1], scale: [1, 1], steps: 4, encode: [0, 255]))
    }
}
