// SPDX-License-Identifier: LGPL-3.0-or-later
import SwiftUI
import XCTest
@testable import Seikou

/** A test of the player's screen, with a window to put it in and the states the script's own code wrote (js/fixtures/player-states.ts). */
@MainActor
class PlayerCase: XCTestCase {
    private var window: UIWindow?

    override func tearDown() async throws {
        window?.isHidden = true
        // the picture's layers go to whichever player lays out last, so none is left behind
        window?.rootViewController = nil
        window = nil
    }

    /** A press of a button of the remote, which only the system makes otherwise. */
    final class Press: UIPress {
        private let button: UIPress.PressType
        init(_ button: UIPress.PressType) { self.button = button }
        override var type: UIPress.PressType { button }
    }

    func put(_ view: some View) throws -> UIWindow { try put(UIHostingController(rootView: view)) }

    func put(_ controller: UIViewController) throws -> UIWindow {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        window?.isHidden = true
        window?.rootViewController = nil
        let window = UIWindow(windowScene: scene)
        window.rootViewController = controller
        window.makeKeyAndVisible()
        self.window = window
        return window
    }

    func run(_ seconds: Double) { RunLoop.main.run(until: Date(timeIntervalSinceNow: seconds)) }

    /** Every view of a kind in `view`. */
    func all<V: UIView>(_ kind: V.Type, in view: UIView) -> [V] { (view as? V).map { [$0] } ?? view.subviews.flatMap { all(kind, in: $0) } }
    func surfaces(_ view: UIView) -> [PlayerSurface] { all(PlayerSurface.self, in: view) }

    func controller(_ window: UIWindow) throws -> PlayerController {
        try XCTUnwrap(sequence(first: try XCTUnwrap(surfaces(window).first) as UIResponder, next: \.next).lazy.compactMap { $0 as? PlayerController }.first)
    }

    func file(_ name: String) throws -> Data {
        try Data(contentsOf: XCTUnwrap(Bundle(for: Self.self).url(forResource: name, withExtension: "json")))
    }

    func recorded(_ kind: String, _ name: String) throws -> [String: Any] {
        let all = try XCTUnwrap(JSONSerialization.jsonObject(with: file("player-states")) as? [String: [String: [String: Any]]])
        return try XCTUnwrap(all[kind]?[name])
    }

    func decoded(_ state: [String: Any]) throws -> ViewState { try JSONDecoder().decode(ViewState.self, from: JSONSerialization.data(withJSONObject: state)) }
    func playing(_ name: String) throws -> PlayingState { try XCTUnwrap(PlayingState(try decoded(recorded("player", name)))) }

    /** A recorded state of the player with something of it changed. */
    func playing(_ name: String, _ change: (inout [String: Any]) -> Void) throws -> PlayingState {
        var state = try recorded("player", name)
        change(&state)
        return try XCTUnwrap(PlayingState(try decoded(state)))
    }

    /** An action of the player's screen in a few words. */
    static func words(_ action: Action) -> String {
        switch action {
        case let .key(key, phase): "\(key.rawValue) \(phase.rawValue)"
        case let .panel(tab): "panel \(tab.rawValue)"
        case let .skipChapter(forward): "skipChapter \(forward ? "on" : "back")"
        case .back: "back"
        case .topMenu: "topMenu"
        case .hideControls: "hideControls"
        case let .chapter(index): "chapter \(Int(index))"
        case let .sound(track): "sound \(Int(track))"
        case let .subtitle(track): "subtitle \(track.map { "\(Int($0))" } ?? "off")"
        case let .level(level): "level \(level)"
        case .stop: "stop"
        case .keepPlaying: "keepPlaying"
        default: "?"
        }
    }
}

/** A test that takes the player's screen from one state to the next. */
@MainActor
class PlayerScreenCase: PlayerCase {
    /** The player's screen while something plays, and where its focus is. */
    @MainActor
    final class Stage: ObservableObject {
        @Published var state: PlayingState
        var focus: BarPlace?
        var panel: PanelPlace?
        var ask: String?
        var sent: [String] = []
        weak var window: UIWindow!
        let test: PlayerScreenCase

        init(_ state: PlayingState, test: PlayerScreenCase) { (self.state, self.test) = (state, test) }

        var controller: PlayerController { try! test.controller(window) }
        var picture: PlayerSurface { test.surfaces(window)[0] }
        var pads: [BarPad] { test.all(BarPad.self, in: window) }

        func pad(_ label: String) throws -> BarPad { try XCTUnwrap(pads.first { $0.accessibilityLabel == label }) }
        func go(to name: String) throws { go(to: try test.playing(name)) }
        func go(to state: PlayingState) {
            self.state = state
            test.run(1)
        }

        /** The buttons that can have the focus, as the focus system has them, from the left. */
        func buttons() throws -> [any UIFocusItem] {
            var found: [any UIFocusItem] = []
            func look(_ container: any UIFocusItemContainer) {
                for item in container.focusItems(in: CGRect(x: -5000, y: -5000, width: 20000, height: 20000)) {
                    // the picture and the bar's other places are views of the app's own
                    if item.canBecomeFocused, !(item is BarPad), !(item is PlayerSurface), !found.contains(where: { $0 === item }) { found.append(item) }
                    if let inner = item.focusItemContainer, inner !== container { look(inner) }
                }
            }
            look(try XCTUnwrap(window.focusItemContainer))
            return found.sorted { $0.frame.minX < $1.frame.minX }
        }
    }

    struct Staged: View {
        @ObservedObject var stage: Stage
        var body: some View {
            PlayerView(
                state: stage.state, send: { stage.sent.append(PlayerCase.words($0)) }, onFocus: { stage.focus = $0 },
                onPanel: { stage.panel = $0 }, onAsk: { stage.ask = $0 }
            )
        }
    }

    func show(_ name: String) throws -> Stage { try show(playing(name)) }

    func show(_ state: PlayingState) throws -> Stage {
        let stage = Stage(state, test: self)
        stage.window = try put(Staged(stage: stage))
        run(1)
        return stage
    }
}
