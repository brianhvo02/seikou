// SPDX-License-Identifier: LGPL-3.0-or-later
// The spike's own view of the picture, with what the remote does over it.
import SwiftUI
import UIKit

final class VideoUIView: UIView {
    override var canBecomeFocused: Bool { true }

    private var swipes = false
    override func didMoveToWindow() {
        super.didMoveToWindow()
        guard !swipes, window != nil else { return }
        swipes = true
        // a swipe on the remote's touch surface, or on the phone's remote, is a move like an arrow press
        for (dir, key) in [(UISwipeGestureRecognizer.Direction.up, "up"), (.down, "down"), (.left, "left"), (.right, "right")] {
            let g = UISwipeGestureRecognizer(target: self, action: #selector(swiped(_:)))
            g.direction = dir
            g.name = key
            addGestureRecognizer(g)
        }
    }
    @objc private func swiped(_ g: UISwipeGestureRecognizer) {
        guard let k = g.name else { return }
        if SyncPanel.shared.open { if k == "left" { SyncPanel.shared.step(-1) } else if k == "right" { SyncPanel.shared.step(1) }; return }
        Keys.shared.push(k)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        VideoOut.shared.place(in: self)
    }

    private var playPauseDown = 0.0
    override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        var rest = Set<UIPress>()
        for p in presses {
            if p.type == .playPause {
                // a short press plays or pauses; held for a moment it opens the audio sync bar
                if CACurrentMediaTime() - playPauseDown >= 0.6 { SyncPanel.shared.toggle() } else if !SyncPanel.shared.open { Keys.shared.push("playpause") } else { SyncPanel.shared.close() }
            } else { rest.insert(p) }
        }
        if !rest.isEmpty { super.pressesEnded(rest, with: event) }
    }
    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        var rest = Set<UIPress>()
        if SyncPanel.shared.open {
            // while the audio sync bar is up, left and right move it and every other button closes it
            for p in presses {
                switch p.type {
                case .leftArrow: SyncPanel.shared.step(-1)
                case .rightArrow: SyncPanel.shared.step(1)
                case .playPause: playPauseDown = CACurrentMediaTime()
                case .upArrow, .downArrow: break
                default: SyncPanel.shared.close()
                }
            }
            return
        }
        for p in presses {
            switch p.type {
            case .upArrow: Keys.shared.push("up")
            case .downArrow: Keys.shared.push("down")
            case .leftArrow: Keys.shared.push("left")
            case .rightArrow: Keys.shared.push("right")
            case .select: Keys.shared.push("ok")
            case .playPause: playPauseDown = CACurrentMediaTime()
            // back closes the pop-up menu the viewer opened; at any other time it ends the disc (handled here, not by a
            // SwiftUI exit command, which took the arrows away from this view)
            case .menu: if Keys.shared.popupUp { Keys.shared.push("back") } else { Front.shared.push("close") }
            default: rest.insert(p)
            }
        }
        if !rest.isEmpty { super.pressesBegan(rest, with: event) }
    }
}

struct VideoView: UIViewRepresentable {
    func makeUIView(context: Context) -> VideoUIView { let v = VideoUIView(); v.backgroundColor = .black; return v }
    func updateUIView(_ uiView: VideoUIView, context: Context) {}
}

/** The audio sync bar: a correction for a route whose delay the system under-reports (some Bluetooth headphones). */
final class SyncPanel: ObservableObject {
    static let shared = SyncPanel()
    @Published private(set) var open = false
    @Published private(set) var ms = AudioOut.shared.offsetMs
    private var hide: DispatchWorkItem?
    func toggle() { open ? close() : show() }
    func close() { hide?.cancel(); open = false }
    func step(_ by: Int) { AudioOut.shared.offsetMs += by * 20; ms = AudioOut.shared.offsetMs; show() }
    private func show() {
        open = true
        hide?.cancel()
        let h = DispatchWorkItem { [weak self] in self?.open = false }
        hide = h
        DispatchQueue.main.asyncAfter(deadline: .now() + 6, execute: h)
    }
}

/** The remote's presses, in order, for the script to take each frame. */
final class Keys {
    static let shared = Keys()
    private let lock = NSLock()
    private var queue: [String] = []
    /** Whether a disc menu is showing (set by the script). */
    var menuUp = false
    /** Whether the menu showing is the pop-up menu the viewer opened over the film: back closes that one; any other time back ends the disc. */
    var popupUp = false
    func push(_ k: String) { lock.lock(); queue.append(k); lock.unlock() }
    func take() -> String { lock.lock(); defer { queue.removeAll(); lock.unlock() }; return queue.joined(separator: ",") }
}
