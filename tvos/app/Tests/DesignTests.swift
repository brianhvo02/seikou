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

    func testTheTypeSizes() {
        XCTAssertEqual([Theme.body, Theme.heading, Theme.title, Theme.display], [29, 34, 46, 78])
    }
}
