// SPDX-License-Identifier: LGPL-3.0-or-later
import SwiftUI

/** One disc in a list. One that can't be opened can still have the focus, for its note to be read. */
struct DiscRowView: View {
    let row: DiscRow
    let send: (Action) -> Void

    var body: some View {
        Button { if let action = row.action { send(action) } } label: {
            HStack(alignment: .firstTextBaseline, spacing: 22) {
                RowWords(name: row.label, note: row.note)
                if let holds = row.holds {
                    Text(verbatim: holds).font(Theme.font(26)).foregroundStyle(Theme.mist).fixedSize()
                }
            }
        }
        .buttonStyle(RowStyle())
        .accessibilityLabel(spoken([row.label, row.holds, row.note]))
    }
}
