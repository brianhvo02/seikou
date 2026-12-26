// SPDX-License-Identifier: LGPL-3.0-or-later
import SwiftUI

/** The app before the script's first screen, or saying (`message`) that there will be none. Menu leaves the app. */
struct StartingView: View {
    let message: String?

    var body: some View {
        ZStack(alignment: .topLeading) {
            Backdrop()
            Wordmark()
                .padding(.leading, Theme.margin)
                .padding(.top, 54)
            Group {
                if let message {
                    Text(verbatim: message)
                        .font(Theme.font(Theme.title, weight: 600))
                        .foregroundStyle(Theme.ice)
                        .frame(maxWidth: 1000, alignment: .leading)
                } else {
                    ProgressView()
                }
            }
            .padding(.leading, Theme.margin)
            .padding(.top, 240)
        }
        .frame(width: LibraryLayout.screen.width, height: LibraryLayout.screen.height, alignment: .topLeading)
        .ignoresSafeArea()
    }
}
