// SPDX-License-Identifier: LGPL-3.0-or-later
import AVKit
import SwiftUI
import XCTest
@testable import Seikou

/** The sheet before something plays and the player's screen, on states the script's own code wrote (js/fixtures/player-states.ts). */
@MainActor
final class PlayerTests: XCTestCase {
    private var window: UIWindow?
    private var cache: ArtCache?

    override func setUp() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        let cache = ArtCache(fetcher: FixedFetcher(data: try XCTUnwrap(gradientPoster().pngData())), directory: directory)
        for n in 1...4 { _ = await cache.image(String(repeating: "0", count: 31) + String(n), large: true) }
        self.cache = cache
    }

    override func tearDown() async throws {
        window?.isHidden = true
        window = nil
    }

    // MARK: what the sheet looks like, with the focus where it puts it

    func testResume() throws { try draw("resume") }
    func testTooSlow() throws { try draw("tooSlow") }
    func testChecking() throws { try draw("checking") }
    func testOpening() throws { try draw("opening") }
    func testUnplayable() throws { try draw("unplayable") }

    private func draw(_ name: String, line: UInt = #line) throws {
        // the system's own sign of a wait never looks the same twice
        UIView.setAnimationsEnabled(false)
        defer { UIView.setAnimationsEnabled(true) }
        let view = PreflightSheet(state: try sheet(name)) { _ in }.environment(\.artCache, cache)
        Snapshot.assert(view, named: "sheet-\(name)", after: 1.5, focused: true, line: line)
    }

    // MARK: where the sheet's focus goes

    func testTheFocusStartsAtTheChoiceTheScriptNames() throws {
        XCTAssertEqual(try show("resume").focus, .choice("resume"))
        XCTAssertEqual(try show("tooSlow").focus, .choice("level"))
        XCTAssertEqual(try show(altered("resume") { $0["focus"] = NSNull() }).focus, .choice("resume"))
        XCTAssertEqual(try show(altered("resume") { $0["focus"] = "gone" }).focus, .choice("resume"))
    }

    /** With nothing that can be in focus, Menu would leave the app. */
    func testSomethingIsAlwaysInFocus() throws {
        XCTAssertEqual(try show("checking").focus, .back)
        XCTAssertEqual(try show("unplayable").focus, .back)
        XCTAssertEqual(try show("opening").focus, .choice("resume"))
    }

    func testTheFocusFollowsWhatTheScriptNamesNext() throws {
        let stage = try show("checking")
        stage.go(to: try sheet("resume"))
        XCTAssertEqual(stage.focus, .choice("resume"))
        stage.go(to: try sheet("tooSlow"))
        XCTAssertEqual(stage.focus, .choice("level"))
        stage.go(to: try sheet("checking"))
        XCTAssertEqual(stage.focus, .back)
        XCTAssertEqual(stage.sent.count, 0)
    }

    /** What lies under the sheet can take neither the focus nor Menu, whether it is a title or the library. */
    func testTheLibraryUnderTheSheetTakesNothing() throws {
        let library = try JSONSerialization.jsonObject(with: file("library-states")) as? [String: Any]
        let stage = try show(altered("resume") { $0["under"] = library?["full"] })
        XCTAssertEqual(stage.focus, .choice("resume"))
        XCTAssertTrue(MenuToTop(position: LibraryPosition(), top: "a", inFront: true) {}.takes("b"))
        XCTAssertFalse(MenuToTop(position: LibraryPosition(), top: "a", inFront: true) {}.takes("a"))
        XCTAssertFalse(MenuToTop(position: LibraryPosition(), top: nil, inFront: true) {}.takes("b"))
        XCTAssertFalse(MenuToTop(position: LibraryPosition(), top: "a", inFront: false) {}.takes("b"))
    }

    // MARK: the player

    func testWhatIsSaidOverThePicture() throws {
        for name in ["opening", "playing", "message", "paused", "pausedMenu"] {
            Snapshot.assert(PlayerWords(state: try playing(name)).background(Color(white: 0.35)), named: "player-\(name)")
        }
    }

    func testThePictureFillsTheScreenUnderThePlanesAndHasTheFocus() throws {
        let window = try put(PlayerView(state: try playing("playing")) { _ in })
        run(0.5)
        let surface = try XCTUnwrap(surfaces(window).first)
        XCTAssertEqual(surface.convert(surface.bounds, to: window), CGRect(x: 0, y: 0, width: 1920, height: 1080))
        XCTAssertTrue(surface.isFocused)
        let layers = try XCTUnwrap(surface.layer.sublayers)
        XCTAssertTrue(layers.first === VideoOut.shared.layer)
        XCTAssertEqual(layers.dropFirst().map(ObjectIdentifier.init), Overlay.planes.map { ObjectIdentifier($0.layer) })
        XCTAssertTrue(layers.allSatisfy { $0.frame == surface.bounds })
    }

    /** Playing a second time: the picture and the planes are the app's only ones, and go to the new screen whole. */
    func testASecondPlayTakesThePictureAndThePlanesOver() throws {
        let first = try put(PlayerView(state: try playing("playing")) { _ in })
        run(0.3)
        let old = try XCTUnwrap(surfaces(first).first)
        XCTAssertEqual(old.layer.sublayers?.count, 4)
        let second = try put(PlayerView(state: try playing("playing")) { _ in })
        run(0.3)
        let new = try XCTUnwrap(surfaces(second).first)
        XCTAssertFalse(old === new)
        XCTAssertEqual(new.layer.sublayers?.map(ObjectIdentifier.init), ([VideoOut.shared.layer] + Overlay.planes.map(\.layer)).map(ObjectIdentifier.init))
        XCTAssertEqual(old.layer.sublayers?.count ?? 0, 0)
    }

    /** The mode asked for a film goes with the player's screen, and not between two streams on it. */
    func testTheTelevisionsModeIsGivenBackWhenThePlayerLeaves() throws {
        final class Modes: DisplayModes {
            var given = 0
            var preferredDisplayCriteria: AVDisplayCriteria? { didSet { if preferredDisplayCriteria == nil { given += 1 } } }
        }
        let modes = Modes()
        let real = VideoOut.shared.displayModes
        VideoOut.shared.displayModes = { _ in modes }
        defer { VideoOut.shared.displayModes = real }
        let host = Shown(try decoded(recorded("player", "playing")))
        _ = try put(host.view)
        run(0.3)
        for name in ["opening", "message", "playing"] {
            host.state = try decoded(recorded("player", name))
            VideoOut.shared.clear()
            run(0.2)
        }
        XCTAssertEqual(modes.given, 0)
        host.state = .starting(message: nil)
        run(0.5)
        XCTAssertEqual(modes.given, 1)
    }

    /** Nothing here is a player to the system, whose screen saver would come over a film. */
    func testTheScreenStaysOnOnlyWhileSomethingPlays() throws {
        for (name, stays) in [("playing", true), ("paused", false), ("menu", true)] {
            _ = try put(PlayerView(state: try playing(name)) { _ in })
            run(0.3)
            XCTAssertEqual(UIApplication.shared.isIdleTimerDisabled, stays, name)
            _ = try put(StartingView(message: nil))
            run(0.3)
            XCTAssertFalse(UIApplication.shared.isIdleTimerDisabled, "after \(name)")
        }
    }

    /** Each key goes down and comes up, and Menu is Back as it goes down; the end of a press the system cancels is not told, as it would be a tap. */
    func testEveryButtonOfTheRemoteIsTheScripts() throws {
        let controller = PlayerController()
        var sent: [String] = []
        controller.send = { action in
            switch action {
            case let .key(key, phase): sent.append("\(key.rawValue) \(phase.rawValue)")
            case .back: sent.append("back")
            default: sent.append("?")
            }
        }
        let buttons: [(UIPress.PressType, [String])] = [
            (.upArrow, ["up down", "up up"]), (.downArrow, ["down down", "down up"]), (.leftArrow, ["left down", "left up"]),
            (.rightArrow, ["right down", "right up"]), (.select, ["select down", "select up"]),
            (.playPause, ["playPause down", "playPause up"]), (.menu, ["back"]),
        ]
        for (button, expected) in buttons {
            sent = []
            controller.pressesBegan([Press(button)], with: nil)
            XCTAssertEqual(sent, [expected[0]], "it counts as it goes down")
            controller.pressesEnded([Press(button)], with: nil)
            XCTAssertEqual(sent, expected)
            controller.pressesEnded([Press(button)], with: nil)
            XCTAssertEqual(sent, expected, "the end of a press that began elsewhere is not told")
        }
        sent = []
        controller.pressesBegan([Press(.rightArrow)], with: nil)
        controller.pressesCancelled([Press(.rightArrow)], with: nil)
        XCTAssertEqual(sent, ["right down"])
        controller.pressesBegan([Press(.rightArrow)], with: nil)
        run(0.7)
        XCTAssertEqual(sent, ["right down", "right down", "right held"])
        controller.pressesCancelled([Press(.rightArrow)], with: nil)
        XCTAssertEqual(sent, ["right down", "right down", "right held", "right up"])
    }

    func testNothingStaysDownWhenThePictureLeaves() throws {
        let controller = PlayerController()
        var sent: [String] = []
        controller.send = { if case let .key(key, phase) = $0 { sent.append("\(key.rawValue) \(phase.rawValue)") } }
        let window = try put(controller)
        run(0.3)
        controller.pressesBegan([Press(.rightArrow)], with: nil)
        run(0.7)
        controller.pressesBegan([Press(.select)], with: nil)
        window.rootViewController = UIViewController()
        run(1)
        XCTAssertFalse(controller.reader.pressing)
        XCTAssertEqual(sent, ["right down", "right held", "select down", "right up"])
        sent = []
        controller.pressesBegan([Press(.leftArrow)], with: nil)
        NotificationCenter.default.post(name: UIApplication.willResignActiveNotification, object: nil)
        run(0.7)
        XCTAssertFalse(controller.reader.pressing)
        XCTAssertEqual(sent, ["left down"])
    }

    /** A thumb that slips off a key that is down would take the focus from the picture, and the press with it. */
    func testThePictureKeepsTheFocusWhileAKeyIsDown() {
        let controller = PlayerController()
        let picture = controller.view
        XCTAssertFalse(controller.keepsFocus(from: picture))
        controller.pressesBegan([Press(.rightArrow)], with: nil)
        XCTAssertTrue(controller.keepsFocus(from: picture))
        XCTAssertFalse(controller.keepsFocus(from: UIButton()))
        controller.pressesEnded([Press(.rightArrow)], with: nil)
        XCTAssertFalse(controller.keepsFocus(from: picture))
    }

    /** The reader knows the bar and the menu the script has put up. */
    func testTheReaderFollowsTheState() throws {
        let host = Shown(try decoded(recorded("player", "bar")))
        let window = try put(host.view)
        run(0.3)
        let controller = try XCTUnwrap(sequence(first: try XCTUnwrap(surfaces(window).first) as UIResponder, next: \.next).lazy.compactMap { $0 as? PlayerController }.first)
        XCTAssertEqual(controller.reader.bar?.timeUs, 6_000_000)
        XCTAssertFalse(controller.reader.menuUp)
        host.state = try decoded(recorded("player", "menu"))
        run(0.3)
        XCTAssertNil(controller.reader.bar)
        XCTAssertTrue(controller.reader.menuUp)
    }

    // MARK: help

    /** A press of a button of the remote, which only the system makes otherwise. */
    private final class Press: UIPress {
        private let button: UIPress.PressType
        init(_ button: UIPress.PressType) { self.button = button }
        override var type: UIPress.PressType { button }
    }

    @MainActor
    private final class Stage: ObservableObject {
        @Published var state: SheetState
        var focus: SheetPlace?
        var sent: [Action] = []
        let run: (Double) -> Void

        init(_ state: SheetState, run: @escaping (Double) -> Void) { (self.state, self.run) = (state, run) }

        func go(to state: SheetState) {
            self.state = state
            run(1)
        }
    }

    /** The player's screen while something plays, as the app puts it up and takes it down. */
    @MainActor
    private final class Shown: ObservableObject {
        @Published var state: ViewState
        init(_ state: ViewState) { self.state = state }
        var view: some View { Screen(shown: self) }

        private struct Screen: View {
            @ObservedObject var shown: Shown
            var body: some View {
                if let playing = PlayingState(shown.state) { PlayerView(state: playing) { _ in } } else { StartingView(message: nil) }
            }
        }
    }

    private struct Staged: View {
        @ObservedObject var stage: Stage
        var body: some View { PreflightSheet(state: stage.state, send: { stage.sent.append($0) }, onFocus: { stage.focus = $0 }) }
    }

    private func show(_ name: String) throws -> Stage { try show(try sheet(name)) }

    private func show(_ state: SheetState) throws -> Stage {
        let stage = Stage(state, run: run)
        _ = try put(Staged(stage: stage))
        run(1)
        return stage
    }

    private func put(_ view: some View) throws -> UIWindow { try put(UIHostingController(rootView: view)) }

    private func put(_ controller: UIViewController) throws -> UIWindow {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        window?.isHidden = true
        window?.rootViewController = nil
        let window = UIWindow(windowScene: scene)
        window.rootViewController = controller
        window.makeKeyAndVisible()
        self.window = window
        return window
    }

    private func run(_ seconds: Double) { RunLoop.main.run(until: Date(timeIntervalSinceNow: seconds)) }
    private func surfaces(_ view: UIView) -> [PlayerSurface] { (view as? PlayerSurface).map { [$0] } ?? view.subviews.flatMap(surfaces) }

    private func file(_ name: String) throws -> Data {
        try Data(contentsOf: XCTUnwrap(Bundle(for: Self.self).url(forResource: name, withExtension: "json")))
    }

    private func recorded(_ kind: String, _ name: String) throws -> [String: Any] {
        let all = try XCTUnwrap(JSONSerialization.jsonObject(with: file("player-states")) as? [String: [String: [String: Any]]])
        return try XCTUnwrap(all[kind]?[name])
    }

    private func decoded(_ state: [String: Any]) throws -> ViewState { try JSONDecoder().decode(ViewState.self, from: JSONSerialization.data(withJSONObject: state)) }
    private func sheet(_ name: String) throws -> SheetState { try altered(name) { _ in } }
    private func playing(_ name: String) throws -> PlayingState { try XCTUnwrap(PlayingState(try decoded(recorded("player", name)))) }

    /** A recorded sheet with something of it changed. */
    private func altered(_ name: String, _ change: (inout [String: Any]) -> Void) throws -> SheetState {
        var state = try recorded("sheet", name)
        change(&state)
        return try XCTUnwrap(SheetState(try decoded(state)))
    }
}
