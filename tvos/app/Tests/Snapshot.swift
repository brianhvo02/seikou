// SPDX-License-Identifier: LGPL-3.0-or-later
import SwiftUI
import XCTest
@testable import Seikou

/**
 * Draws a view as a 1920×1080 television screen and holds it against the picture kept in Snapshots/ beside this file.
 * A channel may differ by `channelTolerance`, and `pixelTolerance` of the pixels by more, for what the renderer does
 * not draw the same twice. Set `SNAPSHOT_RECORD=1` (`TEST_RUNNER_SNAPSHOT_RECORD=1` for xcodebuild) to write the
 * pictures instead. The pictures are those of the simulator named in tvos/README.md.
 */
enum Snapshot {
    static let size = CGSize(width: 1920, height: 1080)
    static let channelTolerance = 8
    static let pixelTolerance = 0.0002

    private static let folder = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("Snapshots")
    private static let recording = ProcessInfo.processInfo.environment["SNAPSHOT_RECORD"] == "1"

    /** With `focused` the view is in the key window, where it has the focus as on a television. */
    @MainActor
    static func render(_ view: some View, after settle: Double = 0.3, focused: Bool = false) -> UIImage {
        let host = UIHostingController(rootView: view.frame(width: size.width, height: size.height).ignoresSafeArea())
        host.overrideUserInterfaceStyle = .dark
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        let window = scene.map { UIWindow(windowScene: $0) } ?? UIWindow()
        window.frame = CGRect(origin: .zero, size: size)
        window.rootViewController = host
        if focused { window.makeKeyAndVisible() } else { window.isHidden = false }
        defer { window.isHidden = true }
        host.view.frame = window.bounds
        host.view.layoutIfNeeded()
        // SwiftUI puts some of a screen up a turn of the run loop later, and a scroll or a fade takes its time
        RunLoop.main.run(until: Date(timeIntervalSinceNow: settle))
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.preferredRange = .standard
        return UIGraphicsImageRenderer(size: size, format: format).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
    }

    /** The pixels of `image`, four bytes each. */
    static func pixels(_ image: UIImage) -> [UInt8] {
        let (width, height) = (Int(size.width), Int(size.height))
        var bytes = [UInt8](repeating: 0, count: width * height * 4)
        guard let cg = image.cgImage else { return bytes }
        bytes.withUnsafeMutableBytes { buffer in
            let context = CGContext(data: buffer.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                                    space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
            context?.draw(cg, in: CGRect(x: 0, y: 0, width: width, height: height))
        }
        return bytes
    }

    /** The share of pixels of two screens that differ by more than the channel tolerance. */
    static func difference(_ a: UIImage, _ b: UIImage) -> Double {
        let (x, y) = (pixels(a), pixels(b))
        var different = 0
        for i in stride(from: 0, to: x.count, by: 4) where (0..<3).contains(where: { abs(Int(x[i + $0]) - Int(y[i + $0])) > channelTolerance }) {
            different += 1
        }
        return Double(different) / Double(x.count / 4)
    }

    @MainActor
    static func assert(_ view: some View, named name: String, after settle: Double = 0.3, focused: Bool = false, file: StaticString = #filePath, line: UInt = #line) {
        let drawn = render(view, after: settle, focused: focused)
        let url = folder.appendingPathComponent("\(name).png")
        if recording {
            XCTAssertNoThrow(try drawn.pngData()?.write(to: url), file: file, line: line)
            return
        }
        guard let kept = UIImage(contentsOfFile: url.path) else {
            return XCTFail("no picture \(name).png: record it with SNAPSHOT_RECORD=1", file: file, line: line)
        }
        let share = difference(drawn, kept)
        if share > pixelTolerance {
            // beside the kept one, where it can be looked at
            let failed = FileManager.default.temporaryDirectory.appendingPathComponent("\(name)-failed.png")
            try? drawn.pngData()?.write(to: failed)
            XCTFail("\(name): \(share * 100)% of the pixels differ; drawn: \(failed.path)", file: file, line: line)
        }
    }
}

/** A made-up poster: a gradient and a disc, drawn here so that no real picture is ever in a test. */
func gradientPoster() -> UIImage {
    let size = CGSize(width: 460, height: 690)
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    format.preferredRange = .standard
    return UIGraphicsImageRenderer(size: size, format: format).image { context in
        let colours = [UIColor(red: 0.15, green: 0.25, blue: 0.56, alpha: 1).cgColor, UIColor(red: 0.48, green: 0.23, blue: 0.16, alpha: 1).cgColor]
        let gradient = CGGradient(colorsSpace: CGColorSpace(name: CGColorSpace.sRGB), colors: colours as CFArray, locations: [0, 1])!
        context.cgContext.drawLinearGradient(gradient, start: .zero, end: CGPoint(x: size.width, y: size.height), options: [])
        UIColor(red: 1, green: 0.84, blue: 0.54, alpha: 1).setFill()
        context.cgContext.fillEllipse(in: CGRect(x: 270, y: 110, width: 100, height: 100))
    }
}

/** A made-up poster that is almost white, with a dark figure that would be seen wherever the picture itself is drawn. */
func brightPoster() -> UIImage {
    let size = CGSize(width: 460, height: 690)
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    format.preferredRange = .standard
    return UIGraphicsImageRenderer(size: size, format: format).image { context in
        UIColor(white: 0.97, alpha: 1).setFill()
        context.fill(CGRect(origin: .zero, size: size))
        UIColor(red: 0.1, green: 0.1, blue: 0.14, alpha: 1).setFill()
        context.cgContext.fillEllipse(in: CGRect(x: 200, y: 110, width: 60, height: 60))
    }
}
