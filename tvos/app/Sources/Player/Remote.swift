// SPDX-License-Identifier: LGPL-3.0-or-later
// The Siri Remote while something plays: every button goes to the script, which decides what it does then.
import UIKit

/** What the remote's buttons are to the script. */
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

/**
 * Follows a finger on the remote's touch surface for a reader. The touch itself is told as well as its movement: one that
 * began before a click is no swipe after it.
 */
final class ThumbRecognizer: UIPanGestureRecognizer {
    private let reader: RemoteReader

    init(reader: RemoteReader) {
        self.reader = reader
        super.init(target: nil, action: nil)
        addTarget(self, action: #selector(moved))
        allowedTouchTypes = [NSNumber(value: UITouch.TouchType.indirect.rawValue)]
        allowedPressTypes = []
        cancelsTouchesInView = false
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        reader.touched()
        super.touchesBegan(touches, with: event)
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesEnded(touches, with: event)
        reader.lifted()
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesCancelled(touches, with: event)
        reader.lifted()
    }

    @objc private func moved() {
        guard let view, state == .began || state == .changed else { return }
        reader.moved(translation(in: view), speed: abs(velocity(in: view).x), across: view.bounds.width)
    }
}

/** Holds the picture and hands on what the remote does. */
final class PlayerController: UIViewController {
    var send: (Action) -> Void = { _ in }
    /** Reads the keys and the touches that come to the picture. */
    private(set) lazy var reader = RemoteReader { [weak self] in self?.send($0) }

    override func loadView() {
        view = PlayerSurface()
        view.backgroundColor = .black
        view.accessibilityIdentifier = "player"
        view.addGestureRecognizer(ThumbRecognizer(reader: reader))
        NotificationCenter.default.addObserver(self, selector: #selector(leaving), name: UIApplication.willResignActiveNotification, object: nil)
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        reader.letGo()
    }

    @objc private func leaving() {
        reader.letGo()
    }

    override var preferredFocusEnvironments: [any UIFocusEnvironment] { [view] }

    /**
     * A thumb that slips while a key is down moves no focus: the system may cancel a press whose view loses it, and a scan
     * would end as the bar it brings up appears. The system does not ask here before a move the app itself asks for, so
     * what comes up over the picture takes the focus only once `reader.pressing` is false.
     */
    override func shouldUpdateFocus(in context: UIFocusUpdateContext) -> Bool {
        !keepsFocus(from: context.previouslyFocusedItem) && super.shouldUpdateFocus(in: context)
    }

    /** Whether the focus may not leave `item` now. */
    func keepsFocus(from item: (any UIFocusItem)?) -> Bool { reader.pressing && item === view }

    /**
     * A key goes to the reader as it goes down and as it comes up; Menu is Back once, as it goes down. Menu is taken here
     * as well and not by a SwiftUI exit command, which would take the arrows away from this view. What the script has no
     * use for stays the system's.
     */
    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        for press in presses {
            if press.type == .menu { send(.back) }
            if let key = Remote.key(for: press.type) { reader.pressed(key) }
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
        for press in presses { Remote.key(for: press.type).map(reader.released) }
        let left = systems(presses)
        if !left.isEmpty { super.pressesEnded(left, with: event) }
    }

    override func pressesCancelled(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        for press in presses { Remote.key(for: press.type).map(reader.cancelled) }
        let left = systems(presses)
        if !left.isEmpty { super.pressesCancelled(left, with: event) }
    }

    private func systems(_ presses: Set<UIPress>) -> Set<UIPress> { presses.filter { !Remote.takes($0.type) } }
}
