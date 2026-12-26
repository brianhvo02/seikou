// SPDX-License-Identifier: LGPL-3.0-or-later
import SwiftUI
import XCTest
@testable import Seikou

final class DesignTests: XCTestCase {
    func testTheFocusedThingGrowsUnlessMotionIsReduced() {
        XCTAssertEqual(FocusLight.scale(focused: true, reduceMotion: false), 1.09)
        XCTAssertEqual(FocusLight.scale(focused: true, reduceMotion: true), 1)
        XCTAssertEqual(FocusLight.scale(focused: false, reduceMotion: false), 1)
    }

    func testTheSitesFaceIsRegisteredAndItsWeightFollows() {
        let regular = Theme.uiFont(Theme.body)
        let bold = Theme.uiFont(Theme.body, weight: 700)
        XCTAssertEqual(regular.familyName, "Instrument Sans")
        XCTAssertEqual(bold.familyName, "Instrument Sans")
        XCTAssertEqual(regular.pointSize, 29)
        let width = { (font: UIFont) in ("Starfall Wanderer" as NSString).size(withAttributes: [.font: font]).width }
        XCTAssertGreaterThan(width(bold), width(regular) + 4)
    }

    /** The names src/ui/name-lang.test.ts holds the site's rule to. */
    func testAJapaneseNameIsKnownByItsCharacters() {
        for name in ["星降りの旅人", "Starfall Wanderer (星降りの旅人)", "ｽﾀｰﾌｫｰﾙ", "月影"] {
            XCTAssertTrue(isJapanese(name), name)
        }
        for name in ["Starfall Wanderer", "Pokémon", ""] {
            XCTAssertFalse(isJapanese(name), name)
        }
    }

    func testPairingSendsTheCodeAsTyped() throws {
        let action = try XCTUnwrap(PairView.action(code: "K7QM-4XP2-R9TD", busy: false))
        guard case let .pair(code) = action else { return XCTFail("not a pair action") }
        XCTAssertEqual(code, "K7QM-4XP2-R9TD")
    }

    func testNothingIsSentWithNoCodeOrWhileOneIsTried() {
        XCTAssertNil(PairView.action(code: "", busy: false))
        XCTAssertNil(PairView.action(code: "K7QM", busy: true))
    }

    func testTheTypeSizes() {
        XCTAssertEqual([Theme.body, Theme.heading, Theme.title, Theme.display], [29, 34, 46, 78])
    }
}
