// SPDX-License-Identifier: LGPL-3.0-or-later
import JavaScriptCore
import XCTest
@testable import Seikou

/** What the player's script finds installed (Sources/Player/PlayerNatives.swift). */
final class NativesTests: XCTestCase {
    /** Every function of `DeinterlaceNatives` in js/engine-parts.ts is there, and says that the app cannot deinterlace. */
    func testTheDeinterlacersFunctions() throws {
        let ctx = try XCTUnwrap(JSContext())
        installPlayerNatives(ctx)
        for name in [
            "vtCanDeinterlace", "vtKeep", "vtBind", "vtForget", "vtMeasure", "vtDrawRows", "vtDrawField", "vtShow", "vtRate",
            "vtDeinterlaceReset", "vtDeinterlaceTake",
        ] {
            XCTAssertEqual(ctx.evaluateScript("typeof \(name)")?.toString(), "function", name)
        }
        XCTAssertEqual(ctx.evaluateScript("vtCanDeinterlace() === false")?.toBool(), true)
        XCTAssertEqual(ctx.evaluateScript("const news = vtDeinterlaceTake(); Array.isArray(news) && JSON.stringify(news)")?.toString(), #"[[],"",0,0]"#)
        XCTAssertNil(ctx.exception)
    }
}
