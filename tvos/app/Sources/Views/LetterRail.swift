// SPDX-License-Identifier: LGPL-3.0-or-later
import SwiftUI

/**
 * The letters titles start with, down the right edge; moving to one goes to its first title. Coming in from the grid
 * lands on the letter of the title that was in focus, as only that one can be moved to from outside.
 */
struct LetterRail<Focus: Hashable>: View {
    let letters: [LibraryLetter]
    /** The letter the title in focus is under. */
    let current: String?
    /** Whether one of the letters is in focus. */
    let entered: Bool
    let height: CGFloat
    let focus: FocusState<Focus?>.Binding
    let place: (String) -> Focus
    let onFocus: (LibraryLetter) -> Void
    /** What select does on a letter. */
    let select: (LibraryLetter) -> Void

    static var width: CGFloat { 40 }

    var body: some View {
        VStack(spacing: 0) {
            ForEach(letters, id: \.letter) { letter in
                Button(letter.letter) { select(letter) }
                    .buttonStyle(LetterStyle(current: letter.letter == current, height: min(40, height / CGFloat(max(letters.count, 1)))) { onFocus(letter) })
                    .focused(focus, equals: place(letter.letter))
                    .disabled(!entered && letter.letter != current)
                    // the light round it lies over the letters beside it
                    .zIndex(entered && letter.letter == current ? 1 : 0)
            }
        }
        .frame(width: Self.width, height: height)
        .focusSection()
    }
}

private struct LetterStyle: ButtonStyle {
    let current: Bool
    let height: CGFloat
    let onFocus: () -> Void

    func makeBody(configuration: Configuration) -> some View {
        Face(label: configuration.label, current: current, height: height, onFocus: onFocus)
    }

    private struct Face: View {
        let label: ButtonStyleConfiguration.Label
        let current: Bool
        let height: CGFloat
        let onFocus: () -> Void
        @Environment(\.isFocused) private var focused

        var body: some View {
            label
                .font(Theme.font(min(Theme.body, height * 0.8), weight: focused || current ? 700 : 400))
                .foregroundStyle(focused ? Theme.onLaser : current ? Theme.laserStrong : Theme.mist)
                .frame(width: LetterRail<String>.width, height: height)
                .background {
                    if focused {
                        Color.clear
                            .frame(width: 48, height: height)
                            .background(Theme.ice, in: RoundedRectangle(cornerRadius: 10))
                            .modifier(FocusLight(focused: true, cornerRadius: 10))
                    }
                }
                .onChange(of: focused) { _, now in if now { onFocus() } }
        }
    }
}
