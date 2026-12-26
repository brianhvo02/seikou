// SPDX-License-Identifier: LGPL-3.0-or-later
import SwiftUI

/**
 * Pairing with a NAS: the code is typed with the system's keyboard (which a nearby iPhone can type into as well), shown
 * grouped as the site groups it (`group`, the script's answer) and sent; the script judges it and says what was wrong.
 */
struct PairView: View {
    let busy: Bool
    let error: String?
    let send: (Action) -> Void
    var group: (String) async -> String = { $0 }

    private enum Field { case code, pair }

    @State private var code = ""
    @FocusState private var focus: Field?

    var body: some View {
        ZStack(alignment: .topLeading) {
            Backdrop()
            Wordmark()
                .padding(.leading, Theme.margin)
                .padding(.top, 54)
            VStack(alignment: .leading, spacing: 0) {
                Text("Pair with a NAS")
                    .font(Theme.font(Theme.display, weight: 700))
                    .tracking(-1.9)
                    .foregroundStyle(Theme.ice)
                Text("Pairing code")
                    .font(Theme.font(Theme.body))
                    .foregroundStyle(Theme.mist)
                    .padding(.top, 54)
                TextField("XXXX-XXXX-XXXX", text: $code, prompt: Text(verbatim: "XXXX-XXXX-XXXX").foregroundStyle(Theme.placeholder))
                    .font(Theme.font(Theme.heading, weight: 600))
                    .keyboardType(.asciiCapable)
                    .textInputAutocapitalization(.characters)
                    .autocorrectionDisabled()
                    .focused($focus, equals: .code)
                    .onSubmit(pair)
                    .onChange(of: code) { _, typed in
                        Task {
                            let grouped = await group(typed)
                            // an answer about what the field no longer holds is dropped
                            if code == typed, grouped != typed { code = grouped }
                        }
                    }
                    .disabled(busy)
                    .frame(width: 760)
                    // the system draws its own field, a capsule; the light goes round it as round anything else
                    .modifier(FocusLight(focused: focus == .code, cornerRadius: 38))
                    .padding(.top, 20)
                Button(busy ? "Pairing…" : "Pair", action: pair)
                    .buttonStyle(LightButtonStyle())
                    .focused($focus, equals: .pair)
                    .disabled(busy || code.isEmpty)
                    .padding(.top, 48)
                if let error {
                    Text(verbatim: error)
                        .font(Theme.font(Theme.body))
                        .foregroundStyle(Theme.ice)
                        .padding(.horizontal, 30)
                        .padding(.vertical, 20)
                        .background(Theme.errorBg, in: RoundedRectangle(cornerRadius: 14))
                        .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(Theme.errorRim, lineWidth: 2))
                        .frame(maxWidth: 900, alignment: .leading)
                        .padding(.top, 48)
                }
            }
            .padding(.leading, Theme.margin)
            .padding(.top, 240)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .ignoresSafeArea()
        .defaultFocus($focus, .code)
    }

    /** What asking to pair sends, or nil when there is nothing to send now. */
    static func action(code: String, busy: Bool) -> Action? {
        busy || code.isEmpty ? nil : .pair(code: code)
    }

    private func pair() {
        if let action = Self.action(code: code, busy: busy) { send(action) }
    }
}
