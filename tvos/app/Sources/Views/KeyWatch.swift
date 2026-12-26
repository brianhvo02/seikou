// SPDX-License-Identifier: LGPL-3.0-or-later
import SwiftUI

/** Tells of each key pressed on the remote while it is on screen, and leaves the key to whatever takes it. */
struct KeyWatch: UIViewRepresentable {
    let onDown: (IdleCycle.Key) -> Void
    let onUp: () -> Void

    func makeUIView(context: Context) -> Watcher { Watcher() }

    func updateUIView(_ view: Watcher, context: Context) {
        (view.recognizer.onDown, view.recognizer.onUp) = (onDown, onUp)
    }

    final class Watcher: UIView {
        fileprivate let recognizer = Recognizer()

        override init(frame: CGRect) {
            super.init(frame: frame)
            isUserInteractionEnabled = false
        }

        required init?(coder: NSCoder) { nil }

        override func willMove(toWindow window: UIWindow?) {
            // on the window, as a key goes to the view in focus, which is never this one
            recognizer.view?.removeGestureRecognizer(recognizer)
            window?.addGestureRecognizer(recognizer)
        }
    }

    /** Sees keys and never recognises anything, so it takes none. */
    fileprivate final class Recognizer: UIGestureRecognizer {
        var onDown: (IdleCycle.Key) -> Void = { _ in }
        var onUp: () -> Void = {}

        init() {
            super.init(target: nil, action: nil)
            // not Menu, which leaves the app or the screen
            allowedPressTypes = [UIPress.PressType.upArrow, .downArrow, .leftArrow, .rightArrow, .select, .playPause].map { NSNumber(value: $0.rawValue) }
            allowedTouchTypes = []
            cancelsTouchesInView = false
            delaysTouchesEnded = false
        }

        override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent) {
            for press in presses { onDown(press.type == .select ? .select : .other) }
        }

        override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent) { up() }
        override func pressesCancelled(_ presses: Set<UIPress>, with event: UIPressesEvent) { up() }

        private func up() {
            onUp()
            state = .failed
        }
    }
}
