// SPDX-License-Identifier: LGPL-3.0-or-later
import SwiftUI

/** What a screen with nothing else to show says, and a button to try again. */
struct MessageView<Focus: Hashable>: View {
    let text: String
    let retry: () -> Void
    let focus: FocusState<Focus?>.Binding
    /** The button's place in `focus`. */
    let place: Focus

    var body: some View {
        VStack(alignment: .leading, spacing: 48) {
            Text(verbatim: text)
                .font(Theme.font(Theme.title, weight: 600))
                .foregroundStyle(Theme.ice)
                .frame(maxWidth: 1000, alignment: .leading)
            Button("Try again", action: retry)
                .buttonStyle(LightButtonStyle())
                .focused(focus, equals: place)
        }
    }
}

/** The same beside what a screen shows. */
struct NoticeBar<Focus: Hashable>: View {
    let text: String
    let retry: () -> Void
    let focus: FocusState<Focus?>.Binding
    let place: Focus
    let onFocus: () -> Void

    var body: some View {
        HStack(spacing: 28) {
            Text(verbatim: text)
                .font(Theme.font(Theme.body))
                .foregroundStyle(Theme.ice)
                .lineLimit(2)
                .multilineTextAlignment(.trailing)
            Button(action: retry) { Text("Try again").modifier(TellsFocus(onFocus: onFocus)) }
                .buttonStyle(LightButtonStyle())
                .focused(focus, equals: place)
                .fixedSize()
        }
    }
}

/** In a button's label: says when the button comes into focus. */
private struct TellsFocus: ViewModifier {
    let onFocus: () -> Void
    @Environment(\.isFocused) private var focused

    func body(content: Content) -> some View {
        content.onChange(of: focused) { _, now in if now { onFocus() } }
    }
}
