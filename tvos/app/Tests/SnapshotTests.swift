// SPDX-License-Identifier: LGPL-3.0-or-later
import SwiftUI
import XCTest
@testable import Seikou

/** The screens and cards as drawn, all with made-up names and pictures. */
@MainActor
final class SnapshotTests: XCTestCase {
    private func pair(busy: Bool = false, error: String? = nil) -> some View {
        PairView(busy: busy, error: error) { _ in }
    }

    func testPairWaitingForACode() {
        Snapshot.assert(pair(), named: "pair-idle")
    }

    func testPairTryingACode() {
        Snapshot.assert(pair(busy: true), named: "pair-busy")
    }

    func testPairSayingWhatWentWrong() {
        Snapshot.assert(pair(error: "That pairing code is wrong or has expired."), named: "pair-error")
    }

    /** The comparison is fine enough to see one short word change. */
    func testAChangedWordFailsTheComparison() {
        let share = Snapshot.difference(Snapshot.render(pair()), Snapshot.render(pair(busy: true)))
        XCTAssertGreaterThan(share, Snapshot.pixelTolerance)
    }

    func testCardWithArt() async throws {
        let cache = try await heldCache()
        Snapshot.assert(row(PosterCard(art: Art(id: "p1"), name: "Starfall Wanderer", nameJa: "星降る旅人"), cache), named: "card-art")
    }

    func testCardInFocus() async throws {
        let cache = try await heldCache()
        let card = PosterCard(art: Art(id: "p1"), name: "Lantern Road", nameJa: nil).modifier(FocusLight(focused: true))
        Snapshot.assert(row(card, cache), named: "card-focused")
    }

    func testCardInFocusWithMotionReduced() async throws {
        let cache = try await heldCache()
        let card = PosterCard(art: Art(id: "p1"), name: "Lantern Road", nameJa: nil)
            .modifier(FocusLightLook(focused: true, reduceMotion: true, cornerRadius: Theme.cardRadius))
        Snapshot.assert(row(card, cache), named: "card-focused-reduced-motion")
    }

    func testCardWithoutAPoster() {
        Snapshot.assert(row(PosterCard(art: nil, name: "The Glass Orchard", nameJa: "星降る旅人"), nil), named: "card-no-poster")
    }

    private func row(_ card: some View, _ cache: ArtCache?) -> some View {
        ZStack {
            Theme.night
            card
        }
        .environment(\.artCache, cache)
    }

    /** A cache that has the made-up poster in memory already. */
    private func heldCache() async throws -> ArtCache {
        let data = try XCTUnwrap(gradientPoster().pngData())
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        let cache = ArtCache(fetcher: FixedFetcher(data: data), directory: directory)
        let image = await cache.image("p1", large: false)
        XCTAssertNotNil(image)
        return cache
    }
}

struct FixedFetcher: ArtFetching {
    let data: Data
    func fetch(_ id: String, large: Bool) async throws -> Data { data }
}
