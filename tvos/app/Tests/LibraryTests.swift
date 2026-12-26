// SPDX-License-Identifier: LGPL-3.0-or-later
import SwiftUI
import XCTest
@testable import Seikou

/** The library screen, on states the script's own code wrote (js/fixtures/library-states.ts) and on a very long one. */
@MainActor
final class LibraryTests: XCTestCase {
    /** Kept on screen for a test. */
    private var window: UIWindow?

    override func tearDown() async throws {
        window?.isHidden = true
        window = nil
    }

    // MARK: what it looks like

    func testFullLibrary() async throws {
        Snapshot.assert(view(try recorded("full")).environment(\.artCache, try await posters()), named: "library-full")
    }

    func testEmptyLibrary() throws {
        Snapshot.assert(view(try recorded("empty")), named: "library-empty")
    }

    func testClosedLibrary() throws {
        Snapshot.assert(view(try recorded("closed")), named: "library-closed")
    }

    func testClosedLibraryWithDiscsToContinue() async throws {
        Snapshot.assert(view(try recorded("closedContinuing")).environment(\.artCache, try await posters()), named: "library-closed-continuing")
    }

    func testDeepInTheTitlesWithEveryLetter() async throws {
        let state = try long(300, focus: "t150", letters: ["#"] + (65...90).map { String(UnicodeScalar(UInt8($0))) })
        let cache = ArtCache(fetcher: DrawnPosters(), directory: directory())
        for index in 130..<175 { _ = await cache.image("p\(index)", large: false) }
        _ = await cache.image("p150", large: true)
        Snapshot.assert(view(state).environment(\.artCache, cache), named: "library-titles", after: 1.5)
    }

    /** A title or a person with only a Japanese name: 直, 骨 and 角 are drawn differently in Japanese and Chinese. */
    func testNamesOnlyInJapanese() {
        let lead = Lead(titleId: "t1", name: "直角の骨", nameJa: nil, facts: ["2021"], badges: [], left: nil, art: nil)
        Snapshot.assert(HStack(spacing: 0) {
            LeadWords(lead: lead).padding(.leading, Theme.margin).frame(width: 960, alignment: .leading)
            Settings(who: "直角").frame(width: 960).clipped()
        }
        .background(Theme.night)
        // where a name that is not said to be Japanese is drawn in Chinese forms
        .typesettingLanguage(.init(identifier: "zh-Hans")), named: "library-japanese")
    }

    func testSettings() {
        Snapshot.assert(Settings(), named: "library-settings")
    }

    private struct Settings: View {
        var who = "Mika"
        @FocusState private var focus: Bool?
        var body: some View {
            ZStack(alignment: .topLeading) {
                Backdrop()
                SettingsView(who: who, unpair: {}, focus: $focus, place: true).padding(.leading, Theme.margin).padding(.top, 200)
            }
        }
    }

    // MARK: moving about

    func testRowsRestWithTheRowInFocusUnderTheTop() {
        let snap = RowSnap(titlesAt: LibraryLayout.continuingBlock)
        XCTAssertEqual(snap.rest(near: 10), 0)
        XCTAssertEqual(snap.rest(near: LibraryLayout.continuingBlock - 30), LibraryLayout.continuingBlock)
        let second = snap.rest(near: LibraryLayout.continuingBlock + LibraryLayout.rowPitch)
        XCTAssertEqual(snap.rest(near: second + LibraryLayout.rowPitch + 100), second + LibraryLayout.rowPitch)
    }

    func testMovingThroughTheTitlesSendsNothing() throws {
        let state = try long(1500)
        let position = LibraryPosition()
        var sent = 0
        let rows = try show(LibraryView(state: state, inFront: true, position: position) { _ in sent += 1 }, key: false)
        for index in stride(from: 0, to: 1500, by: 75) {
            position.move(to: state.titles[index].id, .titles, index: index)
            run(0.05)
        }
        position.move(to: state.titles[1400].id, .letters, index: 1400)
        position.leave()
        run(0.6)
        XCTAssertEqual(sent, 0)
        XCTAssertGreaterThan(rows.contentOffset.y, 190 * LibraryLayout.rowPitch, "the rows went along")
    }

    /** Coming back from a title far down shows its row again. */
    func testOpensAtTheCardTheStateNames() throws {
        try opens(focusable: true)
        try opens(focusable: false)
    }

    private func opens(focusable: Bool) throws {
        let state = try long(1500, focus: "t1001")
        let position = LibraryPosition()
        let rows = try show(LibraryView(state: state, inFront: true, position: position) { _ in }, key: focusable)
        run(1)
        XCTAssertEqual(position.card, state.titles[1001].id)
        XCTAssertEqual(position.row, .titles(143))
        let top = LibraryLayout.headingBlock + 143 * LibraryLayout.rowPitch - LibraryLayout.rowTop
        XCTAssertEqual(rows.contentOffset.y, top, accuracy: 2)
    }

    /** The row of Continue watching holds more than it shows, and a card out of sight has to be brought in first. */
    func testOpensAtACardFarAlongContinueWatching() throws {
        let position = LibraryPosition()
        _ = try show(LibraryView(state: try long(50, focus: "c14", continuing: 50), inFront: true, position: position) { _ in })
        run(1.5)
        XCTAssertEqual(position.card, "c14")
        XCTAssertNil(position.way, "every card can be moved to")
        let row = try XCTUnwrap(scrolls(try XCTUnwrap(window)).first { $0.contentSize.width > $0.bounds.width })
        let left = Theme.margin + 14 * (Theme.cardSize.width + 30)
        XCTAssertGreaterThanOrEqual(left, row.contentOffset.x)
        XCTAssertLessThanOrEqual(left + Theme.cardSize.width, row.contentOffset.x + row.bounds.width)
    }

    /** The card to come back to cannot have the focus, as in a window that has none: no other card stays shut for it. */
    func testACardThatCannotHaveTheFocusShutsNoOther() throws {
        let position = LibraryPosition()
        _ = try show(LibraryView(state: try long(50, focus: "c14", continuing: 50), inFront: true, position: position) { _ in }, key: false)
        position.leave()
        XCTAssertEqual(position.way, "c14")
        run(2)
        XCTAssertNil(position.way)
    }

    /** A swipe up to a tab or to Try again changes no card and presses no key. */
    func testGoingToTheTopOfTheScreenEndsTheIdleCycle() throws {
        let clock = SteppedClock()
        let (cycle, position) = (IdleCycle(clock: clock), LibraryPosition())
        _ = try show(LibraryView(state: try long(50), inFront: true, cycle: cycle, position: position) { _ in }, key: false)
        run(1.5)
        cycle.run(true)
        clock.go(to: 8)
        XCTAssertEqual(cycle.showing, "t1")
        position.leave()
        run(0.1)
        XCTAssertNil(cycle.showing)
        clock.go(to: 15.9)
        XCTAssertNil(cycle.showing)
    }

    /** Fifteen hundred titles scrolled from end to end: next to no frame more than two frames' time late, and memory that levels off. */
    func testScrollsThroughFifteenHundredTitles() throws {
        let cache = ArtCache(fetcher: DrawnPosters(), directory: directory())
        let rows = try show(LibraryView(state: try long(1500), inFront: true) { _ in }.environment(\.artCache, cache))
        run(1)
        let before = FrameWatch.memory
        let scroller = Scroller(rows, speed: 3000)
        FrameWatch.shared.start()
        scroller.start()
        while !scroller.done { run(0.1) }
        let seen = FrameWatch.shared.stop()
        let after = FrameWatch.memory
        let line = "scrolled \(Int(rows.contentOffset.y)) pt: frames \(seen.frames) dropped \(seen.dropped) hitches \(seen.hitches) longest \(String(format: "%.1f", seen.longest)) ms, memory \(before >> 20) to \(after >> 20) MB"
        print("LIBRARY SCROLL \(line)")
        XCTContext.runActivity(named: line) { _ in }
        XCTAssertGreaterThan(rows.contentOffset.y, 200 * LibraryLayout.rowPitch)
        // a simulator on a busy Mac drops the odd frame of its own accord
        XCTAssertLessThan(Double(seen.hitches), Double(seen.frames) * 0.005, line)
        XCTAssertLessThan(Double(seen.dropped), Double(seen.frames) * 0.1, line)
        XCTAssertLessThan(after, before + 250 << 20, line)
    }

    // MARK: help

    /** Moves the rows a little every frame. */
    private final class Scroller: NSObject {
        private let view: UIScrollView
        private let speed: CGFloat
        private(set) var done = false

        init(_ view: UIScrollView, speed: CGFloat) { (self.view, self.speed) = (view, speed) }

        func start() { CADisplayLink(target: self, selector: #selector(step)).add(to: .main, forMode: .common) }

        @objc private func step(_ link: CADisplayLink) {
            let end = view.contentSize.height - view.bounds.height
            let y = min(end, view.contentOffset.y + speed * link.duration)
            view.contentOffset.y = y
            if y >= end {
                done = true
                link.invalidate()
            }
        }
    }

    private func view(_ state: LibraryState) -> some View { LibraryView(state: state, inFront: true) { _ in } }

    private func recorded(_ name: String) throws -> LibraryState {
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "library-states", withExtension: "json"))
        return try XCTUnwrap(LibraryState(try XCTUnwrap(JSONDecoder().decode([String: ViewState].self, from: Data(contentsOf: url))[name])))
    }

    private func long(_ count: Int, focus: String? = nil, letters: [String] = ["L"], continuing: Int = 0) throws -> LibraryState {
        let cards = (0..<count).map { Card(id: "t\($0)", name: "Lantern Road \($0)", nameJa: nil, poster: Art(id: "p\($0)"), action: .openTitle(id: "t\($0)")) }
        let leads = Dictionary(uniqueKeysWithValues: cards.map { ($0.id, Lead(titleId: $0.id, name: $0.name, nameJa: nil, facts: ["2021"], badges: [], left: nil, art: $0.poster)) })
        let left = (0..<continuing).map { Card(id: "c\($0)", name: "Signal Fires \($0)", nameJa: nil, poster: Art(id: "p\($0)"), action: .continue(discKey: "d\($0)", playlistId: "00001")) }
        let leftLeads = left.map { ($0.id, Lead(titleId: "t0", name: $0.name, nameJa: nil, facts: [], badges: [], left: nil, art: $0.poster)) }
        return try XCTUnwrap(LibraryState(.library(who: "Mika", message: nil, continuing: left, titles: cards, letters: letters.enumerated().map { LibraryLetter(letter: $1, index: Double($0 * count / letters.count)) }, leads: leads.merging(leftLeads) { a, _ in a }, idle: ["t1", "t2"], focus: focus)))
    }

    private func directory() -> URL {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        return directory
    }

    /** A cache with the made-up poster in memory for whatever the recorded states show. */
    private func posters() async throws -> ArtCache {
        let cache = ArtCache(fetcher: FixedFetcher(data: try XCTUnwrap(gradientPoster().pngData())), directory: directory())
        let states = [try recorded("full"), try recorded("closedContinuing")]
        for art in states.flatMap({ $0.titles + $0.continuing }).compactMap(\.poster) + states.flatMap(\.leads.values).compactMap(\.art) {
            _ = await cache.image(art.id, large: false)
            _ = await cache.image(art.id, large: true)
        }
        return cache
    }

    private func run(_ seconds: Double) { RunLoop.main.run(until: Date(timeIntervalSinceNow: seconds)) }

    /** Puts `view` on the screen and gives the scroll view its rows are in. Only in the key window can it have the focus. */
    private func show(_ view: some View, key: Bool = true) throws -> UIScrollView {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: view)
        if key { window.makeKeyAndVisible() } else { window.isHidden = false }
        self.window = window
        run(0.5)
        return try XCTUnwrap(scrolls(window).max { $0.contentSize.height < $1.contentSize.height })
    }

    private func scrolls(_ view: UIView) -> [UIScrollView] {
        ((view as? UIScrollView).map { [$0] } ?? []) + view.subviews.flatMap(scrolls)
    }
}
