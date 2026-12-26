// SPDX-License-Identifier: LGPL-3.0-or-later
import SwiftUI

/** The Settings tab: who this Apple TV is paired as, and the way to end that. */
struct SettingsView<Focus: Hashable>: View {
    let who: String
    let unpair: () -> Void
    let focus: FocusState<Focus?>.Binding
    let place: Focus

    @State private var asking = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if !who.isEmpty {
                Text("Paired as").font(Theme.font(Theme.body)).foregroundStyle(Theme.mist)
                Text(verbatim: who).font(Theme.font(Theme.title, weight: 600)).foregroundStyle(Theme.ice).japanese(ifIn: who).padding(.top, 6)
            }
            Button("Unpair") { asking = true }
                .buttonStyle(LightButtonStyle())
                .focused(focus, equals: place)
                .padding(.top, 40)
            if let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String {
                Text("Version \(version)").font(Theme.font(Theme.body)).foregroundStyle(Theme.mist).padding(.top, 72)
            }
        }
        .alert("Unpair this Apple TV?", isPresented: $asking) {
            Button("Unpair", role: .destructive, action: unpair)
            Button("Cancel", role: .cancel) {}
        }
    }
}
