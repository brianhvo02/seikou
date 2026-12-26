// SPDX-License-Identifier: LGPL-3.0-or-later
import SwiftUI

@main
struct SeikouApp: App {
    @StateObject private var host: ScriptHost
    @Environment(\.scenePhase) private var phase
    private let art: ArtCache

    init() {
        // before any script engine exists: it takes much of the address space the system grants
        NativeLoop.reserve()
        let host = ScriptHost()
        _host = StateObject(wrappedValue: host)
        art = ArtCache(fetcher: NasArtFetcher(host: host))
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(host)
                .environment(\.artCache, art)
                .preferredColorScheme(.dark)
                .onAppear { if !Launch.testing { host.start(invite: Launch.invite) } }
        }
        .onChange(of: phase) { _, now in host.setActive(now == .active) }
    }
}

/** What the app was launched with. */
enum Launch {
    /** `--nas <API address> --code <pairing code>`: pairs before the first screen, for a test of the app. */
    static var invite: ScriptHost.Invite? {
        guard let nas = value("--nas"), let code = value("--code") else { return nil }
        return ScriptHost.Invite(nas: nas, code: code)
    }

    /** Whether the app only holds the unit tests, which bring their own of everything. */
    static let testing = ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil

    private static func value(_ name: String) -> String? {
        let arguments = ProcessInfo.processInfo.arguments
        guard let at = arguments.firstIndex(of: name), at + 1 < arguments.count else { return nil }
        return arguments[at + 1]
    }
}

/** The screen the script has put up. */
struct RootView: View {
    @EnvironmentObject private var host: ScriptHost

    var body: some View {
        switch host.state {
        case let .pair(busy, error):
            PairView(busy: busy, error: error, send: host.send)
        default:
            // the screens not drawn yet are only named
            Text(host.state.screen).font(.largeTitle)
        }
    }
}

extension ViewState {
    /** The screen's name, as the script has it. */
    var screen: String {
        switch self {
        case .starting: "starting"
        case .pair: "pair"
        case .library: "library"
        case .title: "title"
        case .preflight: "preflight"
        case .playing: "playing"
        }
    }
}
