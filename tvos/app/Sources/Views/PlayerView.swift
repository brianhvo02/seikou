// SPDX-License-Identifier: LGPL-3.0-or-later
import SwiftUI
import UIKit

/** What `ViewState.playing` holds. */
struct PlayingState {
    let paused: Bool
    let menuUp: Bool
    let busy: String?
    let message: String?
    let bar: PlayerBar?
    let panel: PlayerPanel?
    let ask: PlayerAsk?

    init?(_ state: ViewState) {
        guard case let .playing(paused, menuUp, busy, message, bar, panel, ask) = state else { return nil }
        (self.paused, self.menuUp, self.busy, self.message) = (paused, menuUp, busy, message)
        (self.bar, self.panel, self.ask) = (bar, panel, ask)
    }

    /** The bar is up with nothing over it, so that the keys are its own. */
    var barInFront: Bool { bar != nil && panel == nil && ask == nil }
}

/**
 * What plays: the picture and the disc's own planes, and over them only what the state says. Every button of the remote
 * is the script's (Player/Remote.swift). The picture has the focus, and the bar while it is up.
 */
struct PlayerView: View {
    let state: PlayingState
    let send: (Action) -> Void
    /** Told of each place of the bar that comes into focus. */
    let onFocus: (BarPlace?) -> Void
    /** One for the picture and the timeline, as a press or a swipe may begin on the one and be shown on the other. */
    @State private var reader: RemoteReader
    @FocusState private var focus: BarPlace?

    init(state: PlayingState, send: @escaping (Action) -> Void, onFocus: @escaping (BarPlace?) -> Void = { _ in }) {
        (self.state, self.send, self.onFocus) = (state, send, onFocus)
        _reader = State(initialValue: RemoteReader(send: send))
    }

    var body: some View {
        ZStack {
            Color.black
            // it stays the same view whatever comes up over it: a press under way would end with it
            Screen(state: state, reader: reader)
            PlayerControls(state: state, reader: reader, focus: $focus, send: send)
        }
        .frame(width: LibraryLayout.screen.width, height: LibraryLayout.screen.height)
        .ignoresSafeArea()
        .onChange(of: focus) { _, now in onFocus(now) }
        // the system sees no player here, and would start its screen saver over the film
        .onChange(of: state.paused, initial: true) { _, paused in UIApplication.shared.isIdleTimerDisabled = !paused }
        .onDisappear { UIApplication.shared.isIdleTimerDisabled = false }
    }

    private struct Screen: UIViewControllerRepresentable {
        let state: PlayingState
        let reader: RemoteReader

        func makeUIViewController(context: Context) -> PlayerController { PlayerController(reader: reader) }
        func updateUIViewController(_ controller: PlayerController, context: Context) {
            (reader.menuUp, reader.bar) = (state.menuUp, state.bar)
            controller.covered = state.barInFront
        }
    }
}

/** What lies over the picture: the words, and the bar with the focus among its places. */
struct PlayerControls: View {
    let state: PlayingState
    let reader: RemoteReader
    let focus: FocusState<BarPlace?>.Binding
    let send: (Action) -> Void
    /** Has VoiceOver say something that does not come into focus. */
    let announce: (String) -> Void

    @State private var hiding: HideTimer
    @State private var placing: Task<Void, Never>?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver

    init(state: PlayingState, reader: RemoteReader, focus: FocusState<BarPlace?>.Binding, send: @escaping (Action) -> Void, announce: @escaping (String) -> Void = { AccessibilityNotification.Announcement($0).post() }) {
        (self.state, self.reader, self.focus, self.send, self.announce) = (state, reader, focus, send, announce)
        _hiding = State(initialValue: HideTimer(send: send))
    }

    /** What decides where the focus may be. */
    private struct Follow: Equatable {
        /** The places the focus can go to; none while the bar is not the viewer's. */
        let places: Set<BarPlace>
        /** Whatever has the focus keeps it. */
        let kept: Bool
    }

    /** How what comes up over the picture moves there; with Reduce Motion it is there at once. */
    static func slide(reduceMotion: Bool) -> Animation? { reduceMotion ? nil : .easeOut(duration: 0.25) }

    private var follow: Follow { Follow(places: state.barInFront ? state.bar?.places ?? [] : [], kept: reader.keepsFocus) }
    private var mayHide: Bool { state.barInFront && state.bar?.mayHide == true }

    var body: some View {
        ZStack {
            PlayerWords(state: state).allowsHitTesting(false)
            VStack(spacing: 34) {
                Spacer(minLength: 0)
                if state.bar != nil, let message = state.message { PlayerNotice(text: message).zIndex(1) }
                if let bar = state.bar {
                    PlayerBarView(bar: bar, paused: state.paused, reader: reader, focus: focus, inFront: state.barInFront, send: send)
                        .background { KeyWatch(onDown: { _ in hiding.touched() }, onUp: hiding.touched, onTouch: hiding.touched) }
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }
            }
            .animation(Self.slide(reduceMotion: reduceMotion), value: state.bar != nil)
        }
        .frame(width: LibraryLayout.screen.width, height: LibraryLayout.screen.height)
        .onChange(of: follow, initial: true) { settle() }
        .onChange(of: focus.wrappedValue) { _, now in
            hiding.touched()
            if now == nil { settle() }
        }
        .onChange(of: state.bar != nil, initial: true) { _, up in
            // the places of the bar say themselves as they come into focus; what plays is said here, once
            if up, let bar = state.bar { announce([bar.title, bar.line ?? ""].filter { !$0.isEmpty }.joined(separator: ", ")) }
        }
        .onChange(of: state.busy, initial: true) { _, words in
            if let words { announce(words) }
        }
        .onChange(of: state.message, initial: true) { _, words in
            if let words { announce(words) }
        }
        .onChange(of: mayHide, initial: true) { hiding.update(mayHide: mayHide, voiceOver: voiceOver) }
        .onChange(of: voiceOver) { hiding.update(mayHide: mayHide, voiceOver: voiceOver) }
        .onDisappear {
            placing?.cancel()
            hiding.stop()
        }
    }

    /** Puts the focus on the timeline when it is on nothing that can have it. */
    private func settle() {
        let (places, kept) = (follow.places, follow.kept)
        placing?.cancel()
        guard !places.isEmpty, !kept, !(focus.wrappedValue.map(places.contains) ?? false) else { return }
        placing = Task {
            // what a new state brings can have the focus only once it is on screen
            for _ in 0..<20 {
                focus.wrappedValue = .timeline
                try? await Task.sleep(for: .milliseconds(50))
                if Task.isCancelled || focus.wrappedValue == .timeline { return }
            }
        }
    }
}

/** What is said over the picture. */
struct PlayerWords: View {
    let state: PlayingState

    var body: some View {
        ZStack {
            if let busy = state.busy {
                BusyLine(text: busy)
                    .padding(.horizontal, 34)
                    .padding(.vertical, 20)
                    .background(Theme.glass, in: Capsule())
                    // clear of a notice, which stands right above the bar
                    .offset(y: state.bar == nil ? 0 : -120)
            }
            // with the bar up it says so itself
            if state.paused, state.bar == nil {
                // out of the way of a menu, whose buttons may be anywhere
                Image(systemName: "pause.fill")
                    .font(.system(size: state.menuUp ? 40 : 90))
                    .foregroundStyle(Theme.ice.opacity(0.9))
                    .shadow(color: .black.opacity(0.6), radius: 12)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: state.menuUp ? .topTrailing : .center)
                    .padding(state.menuUp ? 60 : 0)
                    .accessibilityLabel("Paused")
            }
            if state.bar == nil, let message = state.message {
                PlayerNotice(text: message)
                    .frame(maxHeight: .infinity, alignment: .bottom)
                    .padding(.bottom, 80)
            }
        }
        .frame(width: LibraryLayout.screen.width, height: LibraryLayout.screen.height)
    }
}

/** What is told of once, over the picture. */
struct PlayerNotice: View {
    let text: String

    var body: some View {
        Text(verbatim: text)
            .font(Theme.font(Theme.body, weight: 600))
            .foregroundStyle(Theme.ice)
            .multilineTextAlignment(.center)
            .padding(.horizontal, 38)
            .padding(.vertical, 20)
            .background(Theme.glassStrong, in: RoundedRectangle(cornerRadius: 14))
            .frame(maxWidth: 1300)
    }
}
