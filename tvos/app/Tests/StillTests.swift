// SPDX-License-Identifier: LGPL-3.0-or-later
import AVFoundation
import ImageIO
import JavaScriptCore
import UniformTypeIdentifiers
import XCTest
@testable import Seikou

/** The still a disc's Java puts behind its menu (Sources/Player/Still.swift), and the video's place over it, on files and pictures made here. */
final class StillTests: XCTestCase {
    private let still = StillOut.shared, video = VideoOut.shared
    private let hd = CGRect(x: 0, y: 0, width: 1920, height: 1080)

    override func setUp() {
        super.setUp()
        still.reset()
        still.place(in: hd)
    }

    override func tearDown() {
        still.reset()
        video.setArea(nil)
        super.tearDown()
    }

    /** Red and green over blue and white, in quarters. */
    private func quarters(_ width: Int = 64, _ height: Int = 36) throws -> CGImage {
        let srgb = try XCTUnwrap(CGColorSpace(name: CGColorSpace.sRGB))
        let ctx = try XCTUnwrap(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: srgb, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        // CoreGraphics counts rows from the bottom
        for (color, x, y) in [([1, 0, 0, 1], 0, 1), ([0, 1, 0, 1], 1, 1), ([0, 0, 1, 1], 0, 0), ([1, 1, 1, 1], 1, 0)] as [([CGFloat], Int, Int)] {
            ctx.setFillColor(try XCTUnwrap(CGColor(colorSpace: srgb, components: color)))
            ctx.fill(CGRect(x: x * width / 2, y: y * height / 2, width: width / 2, height: height / 2))
        }
        return try XCTUnwrap(ctx.makeImage())
    }

    private func file(_ image: CGImage, _ type: UTType = .png, _ more: [CFString: Any] = [:]) throws -> Data {
        let data = NSMutableData()
        let to = try XCTUnwrap(CGImageDestinationCreateWithData(data, type.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(to, image, more as CFDictionary)
        XCTAssertTrue(CGImageDestinationFinalize(to))
        return data as Data
    }

    /** A still of 64×36, decoded and kept. */
    private func keep() throws -> Int { try XCTUnwrap(still.decode(try file(quarters()))).id }

    /** The player's view, laid out at `size`. */
    @MainActor
    private func surface(_ size: CGSize = Snapshot.size) -> PlayerSurface {
        let view = PlayerSurface(frame: CGRect(origin: .zero, size: size))
        view.backgroundColor = .black
        video.place(in: view)
        return view
    }

    /** One plain green picture, shown at once whatever the picture clock says. */
    private func green(_ width: Int, _ height: Int) throws -> CMSampleBuffer {
        var made: CVPixelBuffer?
        CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_32BGRA, [kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary] as CFDictionary, &made)
        let buffer = try XCTUnwrap(made)
        CVPixelBufferLockBaseAddress(buffer, [])
        let row = CVPixelBufferGetBytesPerRow(buffer), at = try XCTUnwrap(CVPixelBufferGetBaseAddress(buffer)).assumingMemoryBound(to: UInt8.self)
        for y in 0..<height { for x in 0..<width { for (c, v) in [0, 200, 0, 255].enumerated() { at[y * row + x * 4 + c] = UInt8(v) } } }
        CVPixelBufferUnlockBaseAddress(buffer, [])
        var format: CMVideoFormatDescription?, sample: CMSampleBuffer?
        CMVideoFormatDescriptionCreateForImageBuffer(allocator: nil, imageBuffer: buffer, formatDescriptionOut: &format)
        var timing = CMSampleTimingInfo(duration: .invalid, presentationTimeStamp: .zero, decodeTimeStamp: .invalid)
        CMSampleBufferCreateReadyWithImageBuffer(allocator: nil, imageBuffer: buffer, formatDescription: try XCTUnwrap(format), sampleTiming: &timing, sampleBufferOut: &sample)
        let ready = try XCTUnwrap(sample)
        let of = unsafeBitCast(CFArrayGetValueAtIndex(try XCTUnwrap(CMSampleBufferGetSampleAttachmentsArray(ready, createIfNecessary: true)), 0), to: CFMutableDictionary.self)
        CFDictionarySetValue(of, Unmanaged.passUnretained(kCMSampleAttachmentKey_DisplayImmediately).toOpaque(), Unmanaged.passUnretained(kCFBooleanTrue).toOpaque())
        return ready
    }

    // MARK: files

    func testAPngAJpegAndAGifAreKeptAtTheirSize() throws {
        let made = try [UTType.png, .jpeg, .gif].map { try XCTUnwrap(still.decode(try file(quarters(), $0)), $0.identifier) }
        XCTAssertEqual(made.map(\.width), [64, 64, 64])
        XCTAssertEqual(made.map(\.height), [36, 36, 36])
        // a number is never used twice, whatever other tests have kept before
        XCTAssertEqual(made.map { $0.id - made[0].id }, [0, 1, 2])
        XCTAssertGreaterThan(made[0].id, 0)
        XCTAssertEqual(still.kept, 3)
    }

    /** As on the site, which heeds a file's pixels and not its dots an inch. */
    func testAFileWithPixelsThatAreNotSquareKeepsThemAll() throws {
        for type in [UTType.png, .jpeg] {
            let made = try XCTUnwrap(still.decode(try file(quarters(), type, [kCGImagePropertyDPIWidth: 72, kCGImagePropertyDPIHeight: 144])))
            XCTAssertEqual([made.width, made.height], [64, 36], type.identifier)
        }
    }

    func testAJpegIsTurnedAsItsOrientationSays() throws {
        let made = try XCTUnwrap(still.decode(try file(quarters(), .jpeg, [kCGImagePropertyOrientation: 6])))
        XCTAssertEqual([made.width, made.height], [36, 64])
    }

    func testWhatIsNoPictureIsRefused() throws {
        XCTAssertNil(still.decode(Data("sixteen letters.".utf8)))
        XCTAssertNil(still.decode(Data()))
        XCTAssertNil(still.decode(try file(quarters(), .tiff)))
        XCTAssertEqual(still.kept, 0)
    }

    func testAPictureTooLargeIsRefused() throws {
        XCTAssertNil(still.decode(try file(quarters(4100, 4100))))
        XCTAssertEqual(still.kept, 0)
    }

    // MARK: the still's layer

    func testAStillIsShownInItsPartOfTheScreen() throws {
        let id = try keep()
        still.show(id, in: CGRect(x: 0, y: 0, width: 0.5, height: 1))
        XCTAssertEqual(still.layer.frame, CGRect(x: 0, y: 0, width: 960, height: 1080))
        let shown = try XCTUnwrap(still.layer.contents) as! CGImage
        XCTAssertEqual([shown.width, shown.height], [64, 36])
    }

    func testTheScreenRectangleMovesTheStill() throws {
        still.show(try keep(), in: CGRect(x: 0, y: 0, width: 0.5, height: 1))
        still.place(in: CGRect(x: 0, y: 140, width: 1920, height: 800))
        XCTAssertEqual(still.layer.frame, CGRect(x: 0, y: 140, width: 960, height: 800))
    }

    func testHidingTakesThePictureOffTheLayer() throws {
        still.show(try keep(), in: CGRect(x: 0, y: 0, width: 1, height: 1))
        XCTAssertNotNil(still.layer.contents)
        still.hide()
        XCTAssertNil(still.layer.contents)
        XCTAssertEqual(still.kept, 1)
    }

    func testAFreedPictureStaysOnTheLayerUntilHidden() throws {
        let id = try keep()
        still.show(id, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        still.free(id)
        XCTAssertEqual(still.kept, 0)
        XCTAssertNotNil(still.layer.contents)
        still.hide()
        XCTAssertNil(still.layer.contents)
    }

    func testAnIdNotKeptShowsNothing() throws {
        let id = try keep()
        still.free(id)
        still.show(id, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        still.show(0, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        XCTAssertNil(still.layer.contents)
    }

    // MARK: the video over it

    @MainActor
    func testTheStillLiesUnderTheVideoAndThePlanesStayOver() {
        let view = surface()
        XCTAssertEqual(view.layer.sublayers?.map(ObjectIdentifier.init), ([still.layer, video.layer] + Overlay.planes.map(\.layer)).map(ObjectIdentifier.init))
    }

    @MainActor
    func testTheVideoIsFittedIntoItsArea() {
        let view = surface()
        let planes = Overlay.planes.map { $0.layer.frame }
        video.setArea(CGRect(x: 0.25, y: 0.5, width: 0.5, height: 0.5))
        XCTAssertEqual(video.layer.frame, CGRect(x: 480, y: 540, width: 960, height: 540))
        XCTAssertEqual(Overlay.planes.map { $0.layer.frame }, planes)
        XCTAssertEqual(planes, [hd, hd, hd])
        withExtendedLifetime(view) {}
    }

    /** In a view that is not 16:9 the area is a part of the rectangle the planes cover, and so is the still's. */
    @MainActor
    func testAnAreaIsAPartOfThePlanesRectangle() throws {
        let view = surface(CGSize(width: 1920, height: 1280))
        video.setArea(CGRect(x: 0.5, y: 0, width: 0.5, height: 0.5))
        still.show(try keep(), in: CGRect(x: 0, y: 0, width: 0.5, height: 1))
        XCTAssertEqual(video.layer.frame, CGRect(x: 960, y: 100, width: 960, height: 540))
        XCTAssertEqual(still.layer.frame, CGRect(x: 0, y: 100, width: 960, height: 1080))
        withExtendedLifetime(view) {}
    }

    @MainActor
    func testTheVideoGoesBackToTheWholeView() {
        let view = surface()
        video.setArea(CGRect(x: 0.25, y: 0.5, width: 0.5, height: 0.5))
        video.setArea(nil)
        XCTAssertEqual(video.layer.frame, view.bounds)
    }

    @MainActor
    func testANewScriptFindsNothing() throws {
        let view = surface()
        still.show(try keep(), in: CGRect(x: 0, y: 0, width: 0.5, height: 1))
        video.setArea(CGRect(x: 0.25, y: 0.5, width: 0.5, height: 0.5))
        installPlayerNatives(try XCTUnwrap(JSContext()))
        XCTAssertEqual(still.kept, 0)
        XCTAssertNil(still.layer.contents)
        XCTAssertEqual(video.layer.frame, view.bounds)
    }

    /** As the script calls: off the main thread, and the order of the calls is the order on the screen. */
    @MainActor
    func testCallsFromAnotherThreadReachTheLayersInOrder() throws {
        let view = surface(), png = try file(quarters())
        let done = expectation(description: "the calls were made")
        Thread { [still, video] in
            if let made = still.decode(png) {
                still.show(made.id, in: CGRect(x: 0, y: 0, width: 1, height: 1))
                still.hide()
                still.show(made.id, in: CGRect(x: 0, y: 0, width: 0.5, height: 1))
                still.free(made.id)
            }
            video.setArea(CGRect(x: 0, y: 0, width: 0.5, height: 0.5))
            DispatchQueue.main.async { done.fulfill() }
        }.start()
        wait(for: [done], timeout: 20)
        XCTAssertNotNil(still.layer.contents)
        XCTAssertEqual(still.layer.frame, CGRect(x: 0, y: 0, width: 960, height: 1080))
        XCTAssertEqual(video.layer.frame, CGRect(x: 0, y: 0, width: 960, height: 540))
        withExtendedLifetime(view) {}
    }

    /** What the system draws of the two layers: the still in the bars of a 4:3 picture, and whole once the picture is removed. */
    @MainActor
    func testTheStillIsSeenBesideThePictureAndOnceItIsGone() throws {
        let view = surface()
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        let window = scene.map { UIWindow(windowScene: $0) } ?? UIWindow()
        window.frame = hd
        window.rootViewController = UIViewController()
        window.rootViewController?.view = view
        window.isHidden = false
        defer {
            video.clear()
            window.isHidden = true
        }
        /** The middle of the screen, and its left edge. */
        func seen() -> [[UInt8]] {
            RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.5))
            let format = UIGraphicsImageRendererFormat()
            format.scale = 1
            format.preferredRange = .standard
            let pixels = Snapshot.pixels(UIGraphicsImageRenderer(size: hd.size, format: format).image { _ in window.drawHierarchy(in: hd, afterScreenUpdates: true) })
            // in the upper half of the screen, and both in the still's left half, which is red there
            return [900, 60].map { x in (0..<3).map { pixels[(270 * 1920 + x) * 4 + $0] } }
        }
        let red: [UInt8] = [255, 0, 0], green: [UInt8] = [0, 200, 0]
        still.show(try keep(), in: CGRect(x: 0, y: 0, width: 1, height: 1))
        video.layer.enqueue(try self.green(640, 480))
        XCTAssertEqual(seen(), [green, red])
        video.clear()
        XCTAssertEqual(seen(), [red, red])
    }
}
