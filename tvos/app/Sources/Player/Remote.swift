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

/**
 * The picture with the disc's planes over it, filling the screen. It has the focus, so that the remote's buttons come here,
 * until something the viewer can use lies over it.
 */
final class PlayerSurface: UIView {
    var takesFocus: () -> Bool = { true }

    override var canBecomeFocused: Bool { takesFocus() }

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
class ThumbRecognizer: UIPanGestureRecognizer {
    private let reader: RemoteReader
    /** A finger is down. */
    private(set) var touching = false

    init(reader: RemoteReader) {
        self.reader = reader
        super.init(target: nil, action: nil)
        addTarget(self, action: #selector(moved))
        allowedTouchTypes = [NSNumber(value: UITouch.TouchType.indirect.rawValue)]
        allowedPressTypes = []
        cancelsTouchesInView = false
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        landed()
        super.touchesBegan(touches, with: event)
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesEnded(touches, with: event)
        lifted()
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesCancelled(touches, with: event)
        lifted()
    }

    // the system may end a gesture without the end of its touch, which would keep the focus where it is for good
    override func reset() {
        super.reset()
        if touching { lifted() }
    }

    /** A finger came down. */
    func landed() {
        touching = true
        reader.touched()
    }

    /** It left the surface, or the system took it away. */
    func lifted() {
        touching = false
        reader.lifted()
    }

    /** The movement counts against the window, so that a swipe goes as far on the timeline as on the picture. */
    @objc func moved() {
        guard let window = view?.window, state == .began || state == .changed else { return }
        reader.moved(translation(in: window), speed: abs(velocity(in: window).x), across: window.bounds.width)
    }
}

/** Holds the picture and hands on what the remote does. */
final class PlayerController: UIViewController {
    /** Reads the keys and the touches that come to the picture, and those of the bar's timeline. */
    let reader: RemoteReader
    /** Something over the picture has the focus. */
    var covered = false {
        didSet {
            // it is asked for, as what had it may only be fading out
            if oldValue, !covered, isViewLoaded { UIFocusSystem.focusSystem(for: view)?.requestFocusUpdate(to: view) }
        }
    }

    init(reader: RemoteReader) {
        self.reader = reader
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { nil }

    override func loadView() {
        let surface = PlayerSurface()
        surface.takesFocus = { [weak self] in self.map { !$0.covered || $0.reader.keepsFocus } ?? false }
        view = surface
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
     * what comes up over the picture takes the focus only once `reader.keepsFocus` is false.
     */
    override func shouldUpdateFocus(in context: UIFocusUpdateContext) -> Bool {
        !keepsFocus(from: context.previouslyFocusedItem) && super.shouldUpdateFocus(in: context)
    }

    /** Whether the focus may not leave `item` now. */
    func keepsFocus(from item: (any UIFocusItem)?) -> Bool { reader.keepsFocus && item === view }

    /**
     * A key goes to the reader as it goes down and as it comes up; Menu is Back once, as it goes down. Menu is taken here
     * as well and not by a SwiftUI exit command, which would take the arrows away from this view. What the script has no
     * use for stays the system's.
     */
    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        for press in presses {
            if press.type == .menu { reader.menuPressed() }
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
        for press in presses {
            if press.type == .menu { reader.menuReleased() }
            Remote.key(for: press.type).map(reader.released)
        }
        let left = systems(presses)
        if !left.isEmpty { super.pressesEnded(left, with: event) }
    }

    override func pressesCancelled(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        for press in presses {
            if press.type == .menu { reader.menuReleased() }
            Remote.key(for: press.type).map(reader.cancelled)
        }
        let left = systems(presses)
        if !left.isEmpty { super.pressesCancelled(left, with: event) }
    }

    private func systems(_ presses: Set<UIPress>) -> Set<UIPress> { presses.filter { !Remote.takes($0.type) } }
}

/**
 * A place of the player's bar that takes Left, Right, Select and Play/Pause itself, with their press and release: the
 * timeline and the line of the chapter. Up, Down and Menu stay the system's. It draws nothing; the bar draws under it.
 */
final class BarPad: UIView {
    /** What is done with a key that is this place's. */
    struct Keys {
        let pressed: (ActionKey) -> Void
        let released: (ActionKey) -> Void
        let cancelled: (ActionKey) -> Void
    }

    private let reader: RemoteReader
    private let thumb: ThumbRecognizer?
    private var down: Set<ActionKey> = []
    var keys = Keys(pressed: { _ in }, released: { _ in }, cancelled: { _ in })
    /** Whether the focus may come here at all. */
    var open = true
    /** What VoiceOver's swipe up (true) or down does. */
    var adjust: (Bool) -> Void = { _ in }

    /** With `swipes` a finger's movement here is the reader's too. */
    init(reader: RemoteReader, swipes: Bool) {
        self.reader = reader
        thumb = swipes ? ThumbRecognizer(reader: reader) : nil
        super.init(frame: .zero)
        thumb.map(addGestureRecognizer)
        isAccessibilityElement = true
        accessibilityTraits = .adjustable
    }

    required init?(coder: NSCoder) { nil }

    // a bar that fades out takes no focus any more
    override var canBecomeFocused: Bool { open && reader.bar != nil && (isFocused || !reader.keepsFocus) }

    override func shouldUpdateFocus(in context: UIFocusUpdateContext) -> Bool {
        !(reader.keepsFocus && context.previouslyFocusedItem === self) && super.shouldUpdateFocus(in: context)
    }

    // a menu of the disc takes the bar away in the middle of a press, whose end then never comes
    override func willMove(toWindow next: UIWindow?) {
        super.willMove(toWindow: next)
        guard next == nil, !down.isEmpty || thumb?.touching == true else { return }
        down = []
        reader.letGo()
    }

    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let left = take(presses) { key in
            down.insert(key)
            keys.pressed(key)
        }
        if !left.isEmpty { super.pressesBegan(left, with: event) }
    }

    override func pressesChanged(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let left = take(presses) { _ in }
        if !left.isEmpty { super.pressesChanged(left, with: event) }
    }

    override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let left = take(presses) { if down.remove($0) != nil { keys.released($0) } }
        if !left.isEmpty { super.pressesEnded(left, with: event) }
    }

    override func pressesCancelled(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let left = take(presses) { if down.remove($0) != nil { keys.cancelled($0) } }
        if !left.isEmpty { super.pressesCancelled(left, with: event) }
    }

    /** Hands this place's keys of `presses` to `each`, and answers with the rest. */
    private func take(_ presses: Set<UIPress>, _ each: (ActionKey) -> Void) -> Set<UIPress> {
        presses.filter { press in
            guard let key = Remote.key(for: press.type), key != .up, key != .down else { return true }
            each(key)
            return false
        }
    }

    override func accessibilityIncrement() { adjust(true) }
    override func accessibilityDecrement() { adjust(false) }
}
