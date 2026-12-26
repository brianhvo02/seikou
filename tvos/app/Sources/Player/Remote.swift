// SPDX-License-Identifier: LGPL-3.0-or-later
// The Siri Remote while something plays: every button goes to the script, which decides what it does then.
import UIKit

/** What the remote's buttons and swipes are to the script. */
enum Remote {
    /** The key of a button; nil for Menu, which is Back, and for one that is the system's. */
    static func key(for button: UIPress.PressType) -> ActionKey? {
        switch button {
        case .upArrow: .up
        case .downArrow: .down
        case .leftArrow: .left
        case .rightArrow: .right
        case .select: .select
        case .playPause: .playPause
        default: nil
        }
    }

    /** Whether a button is the script's, and not the system's. */
    static func takes(_ button: UIPress.PressType) -> Bool { button == .menu || key(for: button) != nil }

    /** Which way a swipe on the touch surface moves, or nil: one that is no single direction. */
    static func key(for swipe: UISwipeGestureRecognizer.Direction) -> ActionKey? {
        switch swipe {
        case .up: .up
        case .down: .down
        case .left: .left
        case .right: .right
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
    /** The keys that are down: the script has been told so, and is told when each comes up. */
    private var down: Set<ActionKey> = []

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

    @objc func swiped(_ swipe: UISwipeGestureRecognizer) {
        guard let key = Remote.key(for: swipe.direction) else { return }
        send(.key(key: key, phase: .down))
        send(.key(key: key, phase: .up))
    }

    /**
     * A key is told to the script as it goes down and as it comes up; Menu is Back once, as it goes down. Menu is taken
     * here as well and not by a SwiftUI exit command, which would take the arrows away from this view. What the script
     * has no use for stays the system's.
     */
    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        for press in presses {
            if press.type == .menu { send(.back) }
            guard let key = Remote.key(for: press.type) else { continue }
            down.insert(key)
            send(.key(key: key, phase: .down))
        }
        let left = systems(presses)
        if !left.isEmpty { super.pressesBegan(left, with: event) }
    }

    override func pressesChanged(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let left = systems(presses)
        if !left.isEmpty { super.pressesChanged(left, with: event) }
    }

    // the system would act on the end of a Menu press it saw no beginning of
    override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        release(presses)
        let left = systems(presses)
        if !left.isEmpty { super.pressesEnded(left, with: event) }
    }

    // a press the system takes away is over too: the script would wait for its end for ever
    override func pressesCancelled(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        release(presses)
        let left = systems(presses)
        if !left.isEmpty { super.pressesCancelled(left, with: event) }
    }

    /** Says that keys came up, of those the script knows to be down. */
    private func release(_ presses: Set<UIPress>) {
        for press in presses {
            if let key = Remote.key(for: press.type), down.remove(key) != nil { send(.key(key: key, phase: .up)) }
        }
    }

    private func systems(_ presses: Set<UIPress>) -> Set<UIPress> { presses.filter { !Remote.takes($0.type) } }
}
