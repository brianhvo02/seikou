// SPDX-License-Identifier: LGPL-3.0-or-later
import SwiftUI

/** A few choices in one frame, the shown one lit. Select chooses; moving over them does not. */
struct Segments<Id: Hashable, Focus: Hashable>: View {
    struct Item {
        let id: Id
        let label: String
        let shown: Bool
    }

    let items: [Item]
    let axis: Axis
    let focus: FocusState<Focus?>.Binding
    let place: (Id) -> Focus
    let choose: (Id) -> Void

    private static var cornerRadius: CGFloat { 12 }

    var body: some View {
        let layout = axis == .horizontal ? AnyLayout(HStackLayout(spacing: 0)) : AnyLayout(VStackLayout(alignment: .leading, spacing: 0))
        layout {
            ForEach(items, id: \.id) { item in
                Button { choose(item.id) } label: {
                    Text(verbatim: item.label)
                        .japanese(ifIn: item.label)
                        .lineLimit(1)
                        .frame(maxWidth: axis == .vertical ? .infinity : nil, alignment: .leading)
                }
                .buttonStyle(Style(shown: item.shown))
                .focused(focus, equals: place(item.id))
                .accessibilityAddTraits(item.shown ? .isSelected : [])
            }
        }
        .fixedSize(horizontal: axis == .horizontal, vertical: true)
        // behind the choices, so that it does not cross the one in focus
        .background { RoundedRectangle(cornerRadius: Self.cornerRadius).strokeBorder(Theme.rim, lineWidth: 2) }
    }

    private struct Style: ButtonStyle {
        let shown: Bool

        func makeBody(configuration: Configuration) -> some View {
            Face(label: configuration.label, shown: shown)
        }
    }

    private struct Face: View {
        let label: ButtonStyleConfiguration.Label
        let shown: Bool
        @Environment(\.isFocused) private var focused

        var body: some View {
            label
                .font(Theme.font(28, weight: shown ? 600 : 400))
                .foregroundStyle(focused ? Theme.onLaser : shown ? Theme.ice : Theme.mist)
                .padding(.horizontal, 24)
                .padding(.vertical, 10)
                .background(focused ? Theme.ice : shown ? Theme.deep2 : .clear, in: RoundedRectangle(cornerRadius: Segments.cornerRadius))
                .modifier(FocusLight(focused: focused, cornerRadius: Segments.cornerRadius, lift: 1.03))
        }
    }
}
