// SPDX-License-Identifier: LGPL-3.0-or-later
import JavaScriptCore
import XCTest
@testable import Seikou

/** What the player's script finds installed (Sources/Player/PlayerNatives.swift). */
final class NativesTests: XCTestCase {
    private func script() throws -> JSContext {
        let ctx = try XCTUnwrap(JSContext())
        installPlayerNatives(ctx)
        return ctx
    }

    /** Every function of `DeinterlaceNatives` in js/engine-parts.ts is there, and the app says that it can deinterlace. */
    func testTheDeinterlacersFunctions() throws {
        let ctx = try script()
        for name in [
            "vtCanDeinterlace", "vtKeep", "vtBind", "vtForget", "vtMeasure", "vtDrawRows", "vtDrawField", "vtShow", "vtRate",
            "vtDeinterlaceReset", "vtDeinterlaceTake",
        ] {
            XCTAssertEqual(ctx.evaluateScript("typeof \(name)")?.toString(), "function", name)
        }
        XCTAssertEqual(ctx.evaluateScript("vtCanDeinterlace() === true")?.toBool(), true)
        XCTAssertEqual(ctx.evaluateScript("vtDeinterlaceReset(); const news = vtDeinterlaceTake(); Array.isArray(news) && JSON.stringify(news)")?.toString(), #"[[],"",0,0]"#)
        XCTAssertNil(ctx.exception)
    }

    /** The script's calls reach the deinterlacer, and its answers the script: the counts as words, or null. */
    func testTheScriptMeasuresDrawsAndShows() throws {
        let ctx = try script(), f = try Fixture.load(), m = f.measures[1]
        XCTAssertEqual(ctx.evaluateScript("vtCanDeinterlace()")?.toBool(), true)
        let d = try XCTUnwrap(Deinterlace.shared), present = d.present
        XCTAssertTrue(VideoOut.shared.deinterlace === d)
        var shown = 0
        d.present = { _ in shown += 1 }
        defer {
            d.succeeded = { $0.status == .completed }
            d.reset()
            d.present = present
        }
        d.reset()
        // the app the tests run in has no script to say that it is on screen
        Deinterlace.setAppOnScreen(true)
        for i in 0..<f.frames { d.bind(slot: i, picture: f.frame(i)) }
        ctx.evaluateScript("vtMeasure(7, \(m.prev), \(m.cur), \(m.next)); vtDrawRows(0, 1); vtShow(5, 6); vtDrawField(0, 1, 2, 0, 1, false, true); vtShow(7, 8)")
        d.settle()
        XCTAssertEqual(shown, 2)
        let told = "(([answers, failure, shown, late]) => JSON.stringify([answers.map(([id, c, n]) => [id, c instanceof Uint32Array ? [...c] : c, n]), failure, shown, late]))(vtDeinterlaceTake())"
        XCTAssertEqual(ctx.evaluateScript(told)?.toString(), "[[[7,[\(m.counts.map(String.init).joined(separator: ","))],\(136 * 72)]],\"\",2,0]")
        d.succeeded = { _ in false }
        ctx.evaluateScript("vtMeasure(8, 0, 1, 2)")
        d.settle()
        XCTAssertEqual(ctx.evaluateScript(told)?.toString(), "[[[8,null,\(136 * 72)]],\"\",0,0]")
        XCTAssertNil(ctx.exception)
    }
}
