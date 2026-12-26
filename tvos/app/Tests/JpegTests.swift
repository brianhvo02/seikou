// SPDX-License-Identifier: LGPL-3.0-or-later
import ImageIO
import JavaScriptCore
import UniformTypeIdentifiers
import XCTest
@testable import Seikou

/** The pictures a disc's Java loads from JPEG files (Sources/Player/Jpeg.swift), on files made here. */
final class JpegTests: XCTestCase {
    private let red: [Int] = [230, 20, 20], green: [Int] = [20, 200, 20], blue: [Int] = [20, 20, 230], white: [Int] = [250, 250, 250]

    /** Red and green over blue and white, in quarters. */
    private func quarters(_ width: Int, _ height: Int, space: CGColorSpace = CGColorSpaceCreateDeviceRGB(), info: CGImageAlphaInfo = .noneSkipLast) throws -> CGImage {
        let ctx = try XCTUnwrap(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: space, bitmapInfo: info.rawValue))
        let srgb = try XCTUnwrap(CGColorSpace(name: CGColorSpace.sRGB))
        // CoreGraphics counts rows from the bottom
        for (color, x, y) in [(red, 0, 1), (green, 1, 1), (blue, 0, 0), (white, 1, 0)] {
            ctx.setFillColor(try XCTUnwrap(CGColor(colorSpace: srgb, components: color.map { CGFloat($0) / 255 } + [1])))
            ctx.fill(CGRect(x: x * width / 2, y: y * height / 2, width: width / 2, height: height / 2))
        }
        return try XCTUnwrap(ctx.makeImage())
    }

    private func file(_ image: CGImage, _ more: [CFString: Any] = [:], type: UTType = .jpeg) throws -> Data {
        let data = NSMutableData()
        let to = try XCTUnwrap(CGImageDestinationCreateWithData(data, type.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(to, image, [kCGImageDestinationLossyCompressionQuality: 0.95].merging(more) { $1 } as CFDictionary)
        XCTAssertTrue(CGImageDestinationFinalize(to))
        return data as Data
    }

    /** The middle of each quarter, from the top left, a row at a time. */
    private func assertQuarters(_ picture: Jpeg.Picture, _ expected: [[Int]], within: Int = 12, line: UInt = #line) {
        let (w, h) = (picture.width, picture.height)
        XCTAssertEqual(picture.rgba.count, w * h * 4, line: line)
        for (i, color) in expected.enumerated() {
            let at = ((i / 2 * 2 + 1) * h / 4 * w + (i % 2 * 2 + 1) * w / 4) * 4
            for c in 0..<3 { XCTAssertEqual(Int(picture.rgba[at + c]), color[c], accuracy: within, "quarter \(i), channel \(c)", line: line) }
        }
        XCTAssertTrue(stride(from: 3, to: picture.rgba.count, by: 4).allSatisfy { picture.rgba[$0] == 255 }, "alpha", line: line)
    }

    func testRowsFromTheTopInRGBAWithNoPadding() throws {
        // a width whose rows a bitmap would otherwise pad
        let picture = try XCTUnwrap(Jpeg.decode(try file(quarters(70, 38))))
        XCTAssertEqual([picture.width, picture.height], [70, 38])
        assertQuarters(picture, [red, green, blue, white])
    }

    func testAProgressiveFile() throws {
        let data = try file(quarters(64, 48), [kCGImagePropertyJFIFDictionary: [kCGImagePropertyJFIFIsProgressive: true]])
        XCTAssertNotNil(data.range(of: Data([0xff, 0xc2])), "not progressive")
        assertQuarters(try XCTUnwrap(Jpeg.decode(data)), [red, green, blue, white])
    }

    func testAFileInCMYK() throws {
        let data = try file(quarters(64, 48, space: CGColorSpaceCreateDeviceCMYK(), info: .none))
        let source = try XCTUnwrap(CGImageSourceCreateWithData(data as CFData, nil))
        let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
        XCTAssertEqual(properties?[kCGImagePropertyColorModel] as? String, kCGImagePropertyColorModelCMYK as String)
        // print colours are duller, and which is which is what matters
        assertQuarters(try XCTUnwrap(Jpeg.decode(data)), [red, green, blue, white], within: 90)
    }

    /** As createImageBitmap turns a picture on the site. */
    func testAPictureIsTurnedAsItsFileSays() throws {
        let turned: [Int: [[Int]]] = [
            1: [red, green, blue, white], 2: [green, red, white, blue], 3: [white, blue, green, red], 4: [blue, white, red, green],
            5: [red, blue, green, white], 6: [blue, red, white, green], 7: [white, green, blue, red], 8: [green, white, red, blue],
        ]
        for (orientation, expected) in turned.sorted(by: { $0.key < $1.key }) {
            let picture = try XCTUnwrap(Jpeg.decode(try file(quarters(64, 32), [kCGImagePropertyOrientation: orientation])))
            XCTAssertEqual([picture.width, picture.height], orientation < 5 ? [64, 32] : [32, 64], "orientation \(orientation)")
            assertQuarters(picture, expected)
        }
    }

    func testWhatIsNoPictureIsRefused() throws {
        let data = try file(quarters(64, 48))
        XCTAssertNil(Jpeg.decode(Data()))
        XCTAssertNil(Jpeg.decode(Data((0..<500).map { UInt8(truncatingIfNeeded: $0 * 7) })))
        XCTAssertNil(Jpeg.decode(Data([0xff, 0xd8, 0xff, 0xe0] + [UInt8](repeating: 0x55, count: 500))))
        XCTAssertNil(Jpeg.decode(data.prefix(20)))
        XCTAssertNil(Jpeg.decode(try file(quarters(64, 48), type: .png)))
    }

    /** The size is refused by what the file says, before there is memory for its pixels. */
    func testAPictureOverTheLimitIsRefused() throws {
        var data = try file(quarters(64, 48))
        let frame = try XCTUnwrap(data.range(of: Data([0xff, 0xc0]))).lowerBound
        // its height and width; the rest of the larger picture is missing, which the system's decoder lets pass
        data.replaceSubrange(frame + 5..<frame + 9, with: [0x10, 0x00, 0x10, 0x00])
        XCTAssertEqual(Jpeg.decode(data)?.rgba.count, 4096 * 4096 * 4)
        data.replaceSubrange(frame + 5..<frame + 9, with: [0x10, 0x01, 0x10, 0x00])
        XCTAssertNil(Jpeg.decode(data))
    }

    /** As Java's thread calls it: a script engine of its own, off the main thread. */
    func testTheScriptsFunction() throws {
        let data = try file(quarters(16, 8))
        let done = expectation(description: "the script ran")
        var answers: [String] = []
        let thread = Thread {
            let ctx = JSContext(virtualMachine: JSVirtualMachine())!
            installJavaNatives(ctx)
            // a view into the middle of a buffer, as a view of Java's bytes may be
            ctx.setObject(uint8Array(Data([1, 2, 3]) + data + Data([4]), in: ctx), forKeyedSubscript: "whole" as NSString)
            answers = ["[p[0], p[1], p[2] instanceof Uint8Array, p[2].length, p[2][3]].join()", "p[2][0] > 200 && p[2][1] < 60 && p[2][2] < 60", "jpegDecode(new Uint8Array(9)) === null", "jpegDecode('text') === null"].map {
                ctx.evaluateScript("var p = jpegDecode(whole.subarray(3, whole.length - 1)); \($0)")!.toString()
            }
            done.fulfill()
        }
        thread.start()
        wait(for: [done], timeout: 20)
        XCTAssertEqual(answers, ["16,8,true,512,255", "true", "true", "true"])
    }
}
