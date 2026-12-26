// SPDX-License-Identifier: LGPL-3.0-or-later
import SwiftUI

/** One episode in a season's list. A watched one steps back; one left part of the way through shows how far. */
struct EpisodeRowView: View {
    let row: EpisodeRow
    let send: (Action) -> Void

    var body: some View {
        Button { send(row.action) } label: { Face(row: row) }
            .buttonStyle(RowStyle())
            .accessibilityLabel(spoken([row.number, row.name, row.length, row.seen ? "Watched" : nil, row.note]))
            .accessibilityValue(row.percent.map { "\(Int($0))% watched" } ?? "")
    }

    private struct Face: View {
        let row: EpisodeRow
        @Environment(\.isFocused) private var focused

        var body: some View {
            HStack(alignment: .firstTextBaseline, spacing: 22) {
                Text(verbatim: row.number)
                    .font(Theme.font(Theme.body).monospacedDigit())
                    .foregroundStyle(Theme.mist)
                    .lineLimit(1)
                    .fixedSize()
                    .frame(minWidth: 48, alignment: .trailing)
                // only the name steps back: the rest is quiet already and has to stay readable. In focus all is in full
                RowWords(name: row.name, note: row.note, percent: row.percent)
                    .opacity(row.seen && !focused ? 0.7 : 1)
                if row.seen {
                    Image(systemName: "checkmark").font(.system(size: 24, weight: .semibold)).foregroundStyle(Theme.mist)
                }
                Text(verbatim: row.length).font(Theme.font(26).monospacedDigit()).foregroundStyle(Theme.mist).fixedSize()
            }
        }
    }
}

/** What a row is called, why it can't be played, and how far into it the viewer is. */
struct RowWords: View {
    let name: String
    let note: String?
    var percent: Double? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(verbatim: name)
                .font(Theme.font(Theme.body, weight: 500))
                .foregroundStyle(note == nil ? Theme.ice : Theme.mist)
                .japanese(ifIn: name)
                .lineLimit(2)
            if let note {
                Text(verbatim: note).font(Theme.font(26)).foregroundStyle(Theme.amber).padding(.top, 4)
            }
            if let percent {
                ProgressBar(percent: percent).padding(.top, 14).padding(.bottom, 4)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/** A row of a list, or a card of words: in focus it is lit from behind and takes the light. */
struct RowStyle: ButtonStyle {
    /** What it stands on when it is not in focus. */
    var fill = Color.clear
    var lift: CGFloat = 1.02

    func makeBody(configuration: Configuration) -> some View {
        Face(label: configuration.label, fill: fill, lift: lift)
    }

    private struct Face: View {
        let label: ButtonStyleConfiguration.Label
        let fill: Color
        let lift: CGFloat
        @Environment(\.isFocused) private var focused

        var body: some View {
            label
                .padding(.horizontal, 26)
                .padding(.vertical, 20)
                .background(focused ? Theme.deep2 : fill, in: RoundedRectangle(cornerRadius: 14))
                .modifier(FocusLight(focused: focused, cornerRadius: 14, lift: lift))
        }
    }
}
