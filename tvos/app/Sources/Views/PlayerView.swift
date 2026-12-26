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
}

/**
 * What plays: the picture and the disc's own planes, and over them only what the state says. Every button of the remote
 * is the script's (Player/Remote.swift); nothing drawn here can have the focus.
 */
struct PlayerView: View {
    let state: PlayingState
    let send: (Action) -> Void

    var body: some View {
        ZStack {
            Color.black
            Screen(state: state, send: send)
            PlayerWords(state: state).allowsHitTesting(false)
        }
        .frame(width: LibraryLayout.screen.width, height: LibraryLayout.screen.height)
        .ignoresSafeArea()
        // the system sees no player here, and would start its screen saver over the film
        .onChange(of: state.paused, initial: true) { _, paused in UIApplication.shared.isIdleTimerDisabled = !paused }
        .onDisappear { UIApplication.shared.isIdleTimerDisabled = false }
    }

    private struct Screen: UIViewControllerRepresentable {
        let state: PlayingState
        let send: (Action) -> Void

        func makeUIViewController(context: Context) -> PlayerController { PlayerController() }
        func updateUIViewController(_ controller: PlayerController, context: Context) {
            controller.send = send
            (controller.reader.menuUp, controller.reader.bar) = (state.menuUp, state.bar)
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
            }
            if state.paused {
                // out of the way of a menu, whose buttons may be anywhere
                Image(systemName: "pause.fill")
                    .font(.system(size: state.menuUp ? 40 : 90))
                    .foregroundStyle(Theme.ice.opacity(0.9))
                    .shadow(color: .black.opacity(0.6), radius: 12)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: state.menuUp ? .topTrailing : .center)
                    .padding(state.menuUp ? 60 : 0)
                    .accessibilityLabel("Paused")
            }
            if let message = state.message {
                Text(verbatim: message)
                    .font(Theme.font(Theme.body, weight: 600))
                    .foregroundStyle(Theme.ice)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 38)
                    .padding(.vertical, 20)
                    .background(Theme.glassStrong, in: RoundedRectangle(cornerRadius: 14))
                    .frame(maxWidth: 1300)
                    .frame(maxHeight: .infinity, alignment: .bottom)
                    .padding(.bottom, 80)
            }
        }
        .frame(width: LibraryLayout.screen.width, height: LibraryLayout.screen.height)
    }
}
