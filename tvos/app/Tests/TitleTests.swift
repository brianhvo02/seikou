// SPDX-License-Identifier: LGPL-3.0-or-later
import SwiftUI
import XCTest
@testable import Seikou

/** A title's screen, on states the script's own code wrote (js/fixtures/title-states.ts). */
@MainActor
final class TitleTests: XCTestCase {
    private var window: UIWindow?
    private var cache: ArtCache?
    /** The same with a poster that is almost white. */
    private var brightCache: ArtCache?

    override func setUp() async throws {
        cache = try await filled(gradientPoster())
        brightCache = try await filled(brightPoster())
    }

    /** A cache in which every title of the states has `poster`. */
    private func filled(_ poster: UIImage) async throws -> ArtCache {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        let cache = ArtCache(fetcher: FixedFetcher(data: try XCTUnwrap(poster.pngData())), directory: directory)
        for n in 1...4 { _ = await cache.image(String(repeating: "0", count: 31) + String(n), large: true) }
        return cache
    }

    override func tearDown() async throws {
        window?.isHidden = true
        window = nil
    }

    // MARK: what it looks like, with the focus where the screen puts it

    func testEpisodes() throws { try draw("episodes") }
    func testDiscs() throws { try draw("discs") }
    func testFilm() throws { try draw("film") }
    func testFilmOfOneDisc() throws { try draw("oneDisc") }
    func testNotPlayable() throws { try draw("notPlayable") }
    func testEditions() throws { try draw("editions") }
    func testLongSeason() throws { try draw("long") }
    func testLostNasWithRowsKept() throws { try draw("lost") }
    func testSeriesWithRelatedTitles() throws { try draw("related") }
    func testLostNasWithNothing() throws { try draw("closed") }

    /** 直, 骨 and 角 are drawn differently in Japanese and Chinese. */
    func testNamesOnlyInJapanese() throws { try draw("japanese", language: "zh-Hans") }

    /** The poster that is hardest to read over: the seasons, the tabs and the first rows stand where it is brightest. */
    func testBrightPoster() throws {
        let view = TitleView(state: try recorded("episodes")) { _ in }.environment(\.artCache, brightCache)
        Snapshot.assert(view, named: "title-bright", after: 1.5, focused: true)
    }

    /** What is read in the right column stands out from what is behind it by 4.5 to 1, WCAG's measure for text. */
    func testTheListReadsOverABrightPoster() throws {
        let view = TitleView(state: try recorded("episodes")) { _ in }.environment(\.artCache, brightCache)
        let pixels = Snapshot.pixels(Snapshot.render(view, after: 1.5, focused: true))
        let places: [(String, CGRect)] = [
            ("season not shown", CGRect(x: 960, y: 112, width: 118, height: 32)),
            ("tab not shown", CGRect(x: 1152, y: 192, width: 72, height: 30)),
            ("watched row's number", CGRect(x: 1010, y: 290, width: 28, height: 36)),
            ("watched row's name", CGRect(x: 1056, y: 290, width: 180, height: 36)),
            ("watched row's tick", CGRect(x: 1670, y: 290, width: 28, height: 36)),
            ("watched row's length", CGRect(x: 1720, y: 290, width: 84, height: 36)),
        ]
        for (what, box) in places {
            let contrast = contrast(pixels, box)
            print("TITLE CONTRAST \(what): \(String(format: "%.2f", contrast))")
            XCTAssertGreaterThanOrEqual(contrast, 4.5, what)
        }
    }

    /** The contrast of light words in `box` with what is behind them: its lightest pixel against its middling one. */
    private func contrast(_ pixels: [UInt8], _ box: CGRect) -> Double {
        var light: [Double] = []
        for y in Int(box.minY)..<Int(box.maxY) {
            for x in Int(box.minX)..<Int(box.maxX) {
                let at = (y * 1920 + x) * 4
                let linear = (0..<3).map { i -> Double in
                    let c = Double(pixels[at + i]) / 255
                    return c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4)
                }
                light.append(0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2])
            }
        }
        light.sort()
        return (light[light.count - 1] + 0.05) / (light[light.count / 2] + 0.05)
    }

    /** Not in an async test: the screen's own tasks, which place the focus, would wait for the test to end. */
    private func draw(_ name: String, language: String = "en", line: UInt = #line) throws {
        let view = TitleView(state: try recorded(name)) { _ in }
            .environment(\.artCache, cache)
            .typesettingLanguage(.init(identifier: language))
        Snapshot.assert(view, named: "title-\(name)", after: 1.5, focused: true, line: line)
    }

    // MARK: where the focus goes

    func testTheFocusStartsAtWhatTheScriptNames() throws {
        let stage = try show("long")
        XCTAssertEqual(stage.focus, .row("anilist:1#two#22"))
        XCTAssertEqual(stage.sent.count, 0)
    }

    func testTheFocusStartsAtTheMainButtonWhereNothingIsNamed() throws {
        XCTAssertEqual(try show("film").focus, .main)
        // named, but not in the list in view
        XCTAssertEqual(try show("discs").focus, .main)
    }

    func testAnotherSeasonOrTabTakesTheFocusOnlyWhereTheStateNamesOne() throws {
        let stage = try show("episodes")
        stage.go(to: try recorded("discs"))
        XCTAssertEqual(stage.focus, .main, "the row is not in the list any more, and nothing in it is named")
        stage.go(to: try recorded("episodes"))
        XCTAssertEqual(stage.focus, .row("anilist:1#two#5"))
        XCTAssertEqual(stage.sent.count, 0)
    }

    /** Back from a related title the focus is on it; another tab or season then leaves the focus where it was chosen. */
    func testARelatedTitleTheScriptStillNamesTakesTheFocusOnlyOnce() throws {
        XCTAssertEqual(try show("related").focus, .related("tmdb:8"))
        let (episodes, discs) = (try recorded("related").follow, try recorded("relatedDiscs").follow)
        XCTAssertEqual(episodes.named, .related("tmdb:8"))
        XCTAssertEqual(discs.named, .related("tmdb:8"))
        XCTAssertNil(discs.place(after: episodes, last: .tab(.discs)))
        XCTAssertNil(episodes.place(after: discs, last: .tab(.episodes)))
        let first = try altered("related") { state in
            state["seasons"] = (state["seasons"] as? [[String: Any]])?.enumerated().map { i, season in season.merging(["shown": i == 0]) { $1 } }
        }.follow
        XCTAssertNotEqual(first.season, episodes.season)
        XCTAssertNil(first.place(after: episodes, last: .season("anilist:1#one")))
        // and once the script names it anew
        let before = try altered("related") { $0["focus"] = NSNull() }.follow
        XCTAssertEqual(episodes.place(after: before, last: .main), .related("tmdb:8"))
    }

    /** The row in focus went with its season, and nothing is named in the new one. */
    func testAFocusWhosePlaceIsGoneGoesToTheMainButton() throws {
        let stage = try show("episodes")
        stage.go(to: try recorded("firstSeason"))
        XCTAssertEqual(stage.focus, .main)
    }

    func testTheFocusComesInWithTheTitleAfterARetry() throws {
        let stage = try show("closed")
        XCTAssertEqual(stage.focus, .retry)
        stage.go(to: try recorded("episodes"))
        XCTAssertEqual(stage.focus, .row("anilist:1#two#5"))
    }

    /** With nothing that can be in focus, Menu would leave the app. */
    func testSomethingIsAlwaysInFocus() throws {
        XCTAssertEqual(try show(try blank()).focus, .words)
        let bare = try altered("oneDisc") { $0["main"] = NSNull(); $0["notPlayable"] = "Not playable on Apple TV yet" }
        XCTAssertEqual(try show(bare).focus, .words)
    }

    func testANewStateLeavesTheFocusAlone() throws {
        let stage = try show("film")
        XCTAssertEqual(stage.focus, .main)
        stage.go(to: try altered("film") { $0["main"] = ["label": "Resume", "action": ["do": "play"]] })
        XCTAssertEqual(stage.focus, .main)
    }

    // MARK: over the library

    /** The library is not kept under a title, so nothing of it goes on there: `KeyWatch` is part of it alone. */
    func testTheLibraryIsGoneWhileATitleIsUp() throws {
        let hosts = Hosts(ScriptHost(state: try state("library-states", "full")))
        let window = try put(Root(hosts: hosts))
        run(0.5)
        XCTAssertEqual(watchers(window).count, 1)
        hosts.host = ScriptHost(state: try state("title-states", "episodes"))
        run(1)
        XCTAssertEqual(watchers(window).count, 0)
        XCTAssertFalse(scrolls(window).isEmpty, "the title's list is up")
        hosts.host = ScriptHost(state: try state("library-states", "full"))
        run(0.5)
        XCTAssertEqual(watchers(window).count, 1)
    }

    private final class Hosts: ObservableObject {
        @Published var host: ScriptHost
        init(_ host: ScriptHost) { self.host = host }
    }

    private struct Root: View {
        @ObservedObject var hosts: Hosts
        var body: some View { RootView().environmentObject(hosts.host) }
    }

    // MARK: help

    /** The screen in the key window, where it can have the focus, with the states it is given and what it sends. */
    @MainActor
    private final class Stage: ObservableObject {
        @Published var state: TitleState
        var focus: TitlePlace?
        var sent: [Action] = []
        let run: (Double) -> Void

        init(_ state: TitleState, run: @escaping (Double) -> Void) { (self.state, self.run) = (state, run) }

        func go(to state: TitleState) {
            self.state = state
            run(1)
        }
    }

    private struct Staged: View {
        @ObservedObject var stage: Stage
        var body: some View { TitleView(state: stage.state, send: { stage.sent.append($0) }, onFocus: { stage.focus = $0 }) }
    }

    private func show(_ name: String) throws -> Stage { try show(try recorded(name)) }

    private func show(_ state: TitleState) throws -> Stage {
        let stage = Stage(state, run: run)
        _ = try put(Staged(stage: stage))
        run(1)
        return stage
    }

    private func put(_ view: some View) throws -> UIWindow {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        window?.isHidden = true
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: view)
        window.makeKeyAndVisible()
        self.window = window
        return window
    }

    private func run(_ seconds: Double) { RunLoop.main.run(until: Date(timeIntervalSinceNow: seconds)) }

    private func scrolls(_ view: UIView) -> [UIView] { (view is UIScrollView ? [view] : []) + view.subviews.flatMap(scrolls) }
    private func watchers(_ view: UIView) -> [UIView] { (view is KeyWatch.Watcher ? [view] : []) + view.subviews.flatMap(watchers) }

    private func file(_ name: String) throws -> Data {
        try Data(contentsOf: XCTUnwrap(Bundle(for: Self.self).url(forResource: name, withExtension: "json")))
    }

    private func state(_ file: String, _ name: String) throws -> ViewState {
        try XCTUnwrap(JSONDecoder().decode([String: ViewState].self, from: self.file(file))[name])
    }

    private func recorded(_ name: String) throws -> TitleState { try XCTUnwrap(TitleState(try state("title-states", name))) }

    /** A recorded state with something of it changed. */
    private func altered(_ name: String, _ change: (inout [String: Any]) -> Void) throws -> TitleState {
        let all = try XCTUnwrap(JSONSerialization.jsonObject(with: file("title-states")) as? [String: [String: Any]])
        var one = try XCTUnwrap(all[name])
        change(&one)
        return try XCTUnwrap(TitleState(try JSONDecoder().decode(ViewState.self, from: JSONSerialization.data(withJSONObject: one))))
    }

    private func blank() throws -> TitleState { try altered("closed") { $0["message"] = NSNull() } }
}
