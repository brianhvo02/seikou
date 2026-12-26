// SPDX-License-Identifier: LGPL-3.0-or-later
import CoreGraphics
import XCTest

/**
 * Interlaced discs that play through the deinterlacer, on the made-up NAS (`pair`; tvos/tools/interlaced-discs.ts makes
 * the discs). The picture has a red strip on its left and a white bar that crosses it in two seconds, 15 pixels a field:
 * two moments woven into one picture give its edges teeth of that length. What the script took each stream for is read
 * from the app's log afterwards (tvos/tools/sim-e2e.ts).
 */
@MainActor
final class DeinterlaceRemoteTests: RemoteTestCase {
    func testAnInterlacedDiscPlays() throws {
        try pair()
        open("Willow Gate Dawn")
        goToDisc("Vol.1")
        play()
        press(.select)
        comesIntoFocus("Timeline")
        playsOn()
        sleep(3)
        shot("e2e-interlaced")
        try moves()

        press(.playPause)
        sleep(2)
        let still = try clean()
        XCTAssertEqual(try clean(), still, "the picture stands")
        // the picture of the new time comes without play
        press(.right)
        sleep(2)
        shot("e2e-interlaced-skipped")
        let skipped = try clean()
        XCTAssertNotEqual(skipped, still, "the picture is another")
        // the picture clock is behind the film by the sound's lead, a third of a second: where that is before the key
        // picture the film was found from, the key picture is what there is to show
        let ahead = tenSecondsOn(from: still).map { (skipped - $0 + 1880) % 1880 }
        XCTAssertTrue(ahead.contains { $0 < 400 || $0 > 1840 }, "ten seconds on from \(still) the bar is not at \(skipped)")
        press(.playPause)
        try moves()

        press(.right)
        try moves()
        try awayAndBack(2)
        press(.playPause)
        try moves()
        press(.playPause)
        sleep(1)
        let left = try clean()
        try awayAndBack(2, to: left)
        shot("e2e-interlaced-back")
        press(.playPause)
        try moves()
        leave(pausing: true)
    }

    /** Film carried as interlaced video by 3:2 pulldown; and after it, in the same run of the app, a progressive disc. */
    func testAFilmInPulldownPlaysAndAProgressiveDiscAfterIt() throws {
        try pair()
        open("Willow Gate Dawn")
        goToDisc("Vol.2")
        play()
        sleep(4)
        shot("e2e-interlaced-film")
        try moves()
        leave(pausing: true)

        press(.menu)
        open("Starfall Wanderer")
        goToDisc("Vol.2")
        play()
        press(.select)
        comesIntoFocus("Timeline")
        playsOn()
        shot("e2e-progressive-after")
        leave(pausing: true)
    }

    /** Where the bar may be ten seconds after it was at `bar`: 900 pixels a second, round at 1880, in a clip of 4.004 s over and over. */
    private func tenSecondsOn(from bar: Int) -> [Int] {
        // it is at the same place twice in the clip
        let times = [Double(bar) / 900, Double(bar + 1880) / 900].filter { $0 < 4.004 }
        return times.map { (time: Double) -> Int in
            let then = (time + 10).truncatingRemainder(dividingBy: 4.004)
            return Int((then * 900).truncatingRemainder(dividingBy: 1880))
        }
    }

    /** Leaves for the Home Screen and comes back, `times` times: each time a picture is there before play is pressed, at `bar` if that is given. */
    private func awayAndBack(_ times: Int, to bar: Int? = nil, line: UInt = #line) throws {
        for _ in 0..<times {
            remote.press(.home)
            XCTAssertTrue(app.wait(for: .runningBackground, timeout: 10) || app.state != .runningForeground, "the app is left", line: line)
            sleep(3)
            app.activate()
            wait("the app is back with its film", timeout: 15, line: line) { app.state == .runningForeground && (pauseSign.exists || timelineSays.hasPrefix("Paused")) }
            sleep(1)
            let back = try clean(line: line)
            if let bar { XCTAssertEqual(back, bar, "the picture it was left at", line: line) }
        }
    }

    /** The bar goes on between looks, and none of the pictures has teeth. */
    private func moves(line: UInt = #line) throws {
        var seen = Set<Int>()
        for _ in 0..<6 { seen.insert(try clean(line: line)) }
        XCTAssertGreaterThan(seen.count, 3, "the picture moves", line: line)
    }

    /** Where the white bar is in the picture on the screen, whose colours are the fixture's and whose bar has straight edges. */
    private func clean(line: UInt = #line) throws -> Int {
        let image = try XCTUnwrap(XCUIScreen.main.screenshot().image.cgImage)
        let (width, height) = (1920, 1080)
        var pixels = [UInt8](repeating: 0, count: width * height * 4)
        let space = try XCTUnwrap(CGColorSpace(name: CGColorSpace.sRGB))
        try XCTUnwrap(CGContext(data: &pixels, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4, space: space, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
            .draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        let at = { (x: Int, y: Int) in pixels[((y * width + x) * 4)..<((y * width + x) * 4 + 3)].map(Int.init) }
        // the pattern's own coloured line sweeps over the strip, and is at one of these heights at most
        let strip = [130, 200, 400].map { at(20, $0) }
        guard strip.filter({ $0[0] > 180 && $0[1] < 80 && $0[2] < 80 }).count >= 2 else {
            shot("no-picture")
            XCTFail("the picture's left is \(strip), not red", line: line)
            return -1
        }
        // above what the player draws over the picture, and inside the bar's height
        let edges = (320..<440).compactMap { y in (0..<width).first { x in at(x, y).allSatisfy { $0 > 215 } } }
        // teeth change from row to row; the simulator's decoder also leaves whole blocks of a wrong colour beside the bar
        let teeth = zip(edges, edges.dropFirst()).filter { abs($0 - $1) > 6 }.count
        if edges.count < 120 || teeth > 30 {
            shot("teeth")
            XCTFail("the bar was found in \(edges.count) of 120 rows, and its edge jumps \(teeth) times", line: line)
            return -1
        }
        return edges.sorted()[edges.count / 2]
    }
}
