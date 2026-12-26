// SPDX-License-Identifier: LGPL-3.0-or-later
import SwiftUI

/** The question before what plays is stopped, over everything else, with its first choice in focus. What Back answers is the script's to say. */
struct PlayerAskView: View {
    let ask: PlayerAsk
    /** The film stands still under it, which Play/Pause changes here too. */
    let paused: Bool
    let send: (Action) -> Void
    /** No press is under way elsewhere, so that it can have the focus. */
    let open: Bool
    /** Has VoiceOver say something that does not come into focus. */
    let announce: (String) -> Void
    /** Told of each choice that comes into focus, by its key. */
    let onFocus: (String?) -> Void

    @FocusState private var focus: String?
    @State private var placing: Task<Void, Never>?

    init(
        ask: PlayerAsk, paused: Bool = false, send: @escaping (Action) -> Void, open: Bool = true,
        announce: @escaping (String) -> Void = { AccessibilityNotification.Announcement($0).post() }, onFocus: @escaping (String?) -> Void = { _ in }
    ) {
        (self.ask, self.paused, self.send, self.open, self.announce, self.onFocus) = (ask, paused, send, open, announce, onFocus)
    }

    var body: some View {
        ZStack {
            Theme.nightDeep.opacity(0.6)
            card
        }
        .frame(width: LibraryLayout.screen.width, height: LibraryLayout.screen.height)
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.isModal)
        .playPauseKey(send)
        .onExitCommand(perform: open ? { send(.back) } : nil)
        // the choice in focus says itself, and nothing else would tell of the other
        .onAppear { announce(spoken([ask.heading, ask.line] + ask.choices.map(\.label))) }
        .onChange(of: open, initial: true) { settle() }
        .onChange(of: focus) { _, now in
            onFocus(now)
            if now == nil { settle() }
        }
        .onDisappear { placing?.cancel() }
    }

    private var card: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 24) {
                Text(verbatim: ask.heading)
                    .font(Theme.font(Theme.title, weight: 700))
                    .foregroundStyle(Theme.ice)
                    .lineLimit(1)
                    .accessibilityAddTraits(.isHeader)
                Spacer(minLength: 0)
                if paused { PauseSign(size: 30) }
            }
            if let line = ask.line {
                Text(verbatim: line)
                    .font(Theme.font(Theme.body))
                    .foregroundStyle(Theme.mist)
                    .japanese(ifIn: line)
                    .lineLimit(2)
                    .padding(.top, 6)
            }
            HStack(spacing: 22) {
                ForEach(ask.choices, id: \.key) { choice in
                    Button(choice.label) { send(choice.action) }
                        .buttonStyle(BarButtonStyle(dimmed: false))
                        .focused($focus, equals: choice.key)
                        .disabled(!open)
                }
            }
            .padding(.top, 38)
        }
        .padding(.horizontal, 60)
        .padding(.vertical, 50)
        .frame(width: 760, alignment: .leading)
        .background(Theme.glassStrong, in: RoundedRectangle(cornerRadius: 26))
        .overlay { RoundedRectangle(cornerRadius: 26).strokeBorder(Theme.rim, lineWidth: 2) }
    }

    private func settle() {
        placing?.cancel()
        guard open, focus == nil, let first = ask.choices.first?.key else { return }
        placing = Task {
            // it can have the focus only once it is on screen
            for _ in 0..<20 {
                focus = first
                try? await Task.sleep(for: .milliseconds(50))
                if Task.isCancelled || focus == first { return }
            }
        }
    }
}
