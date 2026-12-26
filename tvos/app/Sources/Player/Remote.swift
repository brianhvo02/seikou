// SPDX-License-Identifier: LGPL-3.0-or-later
// The Siri Remote while something plays: every button goes to the script, which decides what it does then.
import UIKit

/** What the remote's buttons and swipes are to the script. */
enum Remote {
    /** The action of a button; nil for one that is the system's. */
    static func action(for button: UIPress.PressType) -> Action? {
        switch button {
        case .upArrow: .key(key: .up)
        case .downArrow: .key(key: .down)
        case .leftArrow: .key(key: .left)
        case .rightArrow: .key(key: .right)
        case .select: .key(key: .select)
        case .playPause: .key(key: .playPause)
        case .menu: .back
        default: nil
        }
    }

    /** Which way a swipe on the touch surface moves, or nil: one that is no single direction. */
    static func action(for swipe: UISwipeGestureRecognizer.Direction) -> Action? {
        switch swipe {
        case .up: .key(key: .up)
        case .down: .key(key: .down)
        case .left: .key(key: .left)
        case .right: .key(key: .right)
        default: nil
        }
    }
}

/** The picture with the disc's planes over it, filling the screen. It has the focus, so that the remote's buttons come here. */
final class PlayerSurface: UIView {
    override var canBecomeFocused: Bool { true }

    override func layoutSubviews() {
        super.layoutSubviews()
        VideoOut.shared.place(in: self)
    }

    // from one stream or disc to the next this view stays, and the television's mode with it
    override func willMove(toWindow next: UIWindow?) {
        super.willMove(toWindow: next)
        if next == nil, let window, VideoOut.shared.view === self { VideoOut.shared.giveBackMode(of: window) }
    }
}

/** Holds the picture and hands on what the remote does. */
final class PlayerController: UIViewController {
    var send: (Action) -> Void = { _ in }

    override func loadView() {
        view = PlayerSurface()
        view.backgroundColor = .black
        view.accessibilityIdentifier = "player"
        // a swipe is a move like an arrow's press
        for direction in [UISwipeGestureRecognizer.Direction.up, .down, .left, .right] {
            let swipe = UISwipeGestureRecognizer(target: self, action: #selector(swiped))
            swipe.direction = direction
            view.addGestureRecognizer(swipe)
        }
    }

    override var preferredFocusEnvironments: [any UIFocusEnvironment] { [view] }

    @objc private func swiped(_ swipe: UISwipeGestureRecognizer) {
        if let action = Remote.action(for: swipe.direction) { send(action) }
    }

    /**
     * Each button counts when it goes down, once. Menu is taken here as well and not by a SwiftUI exit command, which
     * would take the arrows away from this view. What the script has no use for stays the system's.
     */
    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let left = presses.filter { press in
            guard let action = Remote.action(for: press.type) else { return true }
            send(action)
            return false
        }
        if !left.isEmpty { super.pressesBegan(left, with: event) }
    }

    override func pressesChanged(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let left = systems(presses)
        if !left.isEmpty { super.pressesChanged(left, with: event) }
    }

    // the system would act on the end of a Menu press it saw no beginning of
    override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let left = systems(presses)
        if !left.isEmpty { super.pressesEnded(left, with: event) }
    }

    override func pressesCancelled(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let left = systems(presses)
        if !left.isEmpty { super.pressesCancelled(left, with: event) }
    }

    private func systems(_ presses: Set<UIPress>) -> Set<UIPress> { presses.filter { Remote.action(for: $0.type) == nil } }
}
