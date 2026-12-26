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
        #if DEBUG
        if let shown = Launch.shownState {
            // the script never runs, so there is no NAS to ask for pictures either
            _host = StateObject(wrappedValue: ScriptHost(state: shown))
            art = ArtCache(fetcher: DrawnPosters(), directory: FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString))
            return
        }
        #endif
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
                .onAppear(perform: start)
        }
        .onChange(of: phase) { _, now in host.setActive(now == .active) }
    }

    private func start() {
        #if DEBUG
        if Launch.shownState != nil {
            Launch.follow(host)
            return FrameWatch.shared.report(calls: { host.callsWaiting })
        }
        if !Launch.testing { host.start(invite: Launch.invite) }
        #else
        host.start()
        #endif
    }
}

#if DEBUG
/** What the app was launched with: for tests of the app, so only a debug build looks. */
enum Launch {
    /** `--nas <API address> --code <pairing code>`: pairs before the first screen, for a test of the app. */
    static var invite: ScriptHost.Invite? {
        guard let nas = value("--nas"), let code = value("--code") else { return nil }
        return ScriptHost.Invite(nas: nas, code: code)
    }

    /** Whether the app only holds the unit tests, which bring their own of everything. */
    static let testing = ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil

    static func value(_ name: String) -> String? {
        let arguments = ProcessInfo.processInfo.arguments
        guard let at = arguments.firstIndex(of: name), at + 1 < arguments.count else { return nil }
        return arguments[at + 1]
    }
}
#endif

/** The screen the script has put up. */
struct RootView: View {
    @EnvironmentObject private var host: ScriptHost
    @Environment(\.artCache) private var art

    private func send(_ action: Action) {
        #if DEBUG
        Launch.note(action)
        #endif
        host.send(action)
    }

    var body: some View {
        shown
            // however a pairing ended, this screen comes next: the pictures of its library go with it
            .onChange(of: host.state.screen == "pair", initial: true) { _, pairing in
                if pairing, let art { Task { await art.clear() } }
            }
    }

    @ViewBuilder private var shown: some View {
        switch host.state {
        case let .starting(message):
            StartingView(message: message)
        case let .pair(busy, error):
            PairView(busy: busy, error: error, send: host.send, group: host.groupedCode)
        case .library:
            if let state = LibraryState(host.state) { LibraryView(state: state, inFront: true, send: send) }
        case .title:
            if let state = TitleState(host.state) { TitleView(state: state, send: send).id(state.lead.titleId) }
        case .preflight:
            if let state = SheetState(host.state) { PreflightSheet(state: state, send: send) }
        case .playing:
            if let state = PlayingState(host.state) { PlayerView(state: state, send: send) }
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
