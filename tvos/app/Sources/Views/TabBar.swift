// SPDX-License-Identifier: LGPL-3.0-or-later
import SwiftUI

/** The app's top-level places. */
enum LibraryTab: String, CaseIterable, Hashable {
    case library = "Library"
    case settings = "Settings"
}

/**
 * The name and the tabs along the top. A tab is chosen by moving to it, as on every Apple TV screen. Coming up from
 * below always lands on the tab that is shown: the others can be moved to only from there.
 */
struct TabBar<Focus: Hashable>: View {
    @Binding var shown: LibraryTab
    let focus: FocusState<Focus?>.Binding
    let place: (LibraryTab) -> Focus
    let onFocus: () -> Void
    /** What select does on a tab. */
    let select: (LibraryTab) -> Void

    @State private var inFocus: LibraryTab?

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 46) {
            Wordmark().padding(.trailing, 30)
            ForEach(LibraryTab.allCases, id: \.self) { tab in
                Button(tab.rawValue) { select(tab) }
                    .buttonStyle(TabStyle(shown: tab == shown) { focused in
                        if focused {
                            inFocus = tab
                            shown = tab
                            onFocus()
                        } else if inFocus == tab {
                            inFocus = nil
                        }
                    })
                    .focused(focus, equals: place(tab))
                    .disabled(inFocus == nil && tab != shown)
                    .accessibilityAddTraits(tab == shown ? .isSelected : [])
            }
        }
    }
}

/** A word with a line under it while it is shown, as the tabs and a series' seasons are. */
struct TabStyle: ButtonStyle {
    let shown: Bool
    var onFocus: (Bool) -> Void = { _ in }

    func makeBody(configuration: Configuration) -> some View {
        Face(label: configuration.label, shown: shown, onFocus: onFocus)
    }

    private struct Face: View {
        let label: ButtonStyleConfiguration.Label
        let shown: Bool
        let onFocus: (Bool) -> Void
        @Environment(\.isFocused) private var focused

        var body: some View {
            label
                .font(Theme.font(30, weight: shown ? 600 : 400))
                .foregroundStyle(focused ? Theme.onLaser : shown ? Theme.ice : Theme.mist)
                .overlay(alignment: .bottom) {
                    if shown, !focused { Theme.laser.frame(height: 3).offset(y: 11) }
                }
                .background {
                    // round the word without moving it
                    Color.clear
                        .background(focused ? Theme.ice : .clear, in: RoundedRectangle(cornerRadius: 12))
                        .modifier(FocusLight(focused: focused, cornerRadius: 12))
                        .padding(.horizontal, -20)
                        .padding(.vertical, -9)
                }
                .onChange(of: focused) { _, now in onFocus(now) }
        }
    }
}
