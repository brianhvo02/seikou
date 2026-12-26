// SPDX-License-Identifier: LGPL-3.0-or-later
import SwiftUI

/** What `ViewState.title` holds. */
struct TitleState {
    let lead: Lead
    let main: TitleMain?
    let second: TitleSecond?
    let notPlayable: String?
    let seasons: [TitleSeason]
    let related: [TitleRelated]
    let tabs: [SeasonTab]
    let tab: SeasonTab
    let episodes: [EpisodeRow]
    let discs: [DiscRow]
    let editions: [TitleEdition]
    let focus: String?
    let message: String?

    init?(_ state: ViewState) {
        guard case let .title(lead, main, second, notPlayable, seasons, related, tabs, tab, episodes, discs, editions, focus, message) = state else { return nil }
        (self.lead, self.main, self.second, self.notPlayable, self.seasons) = (lead, main, second, notPlayable, seasons)
        (self.related, self.tabs, self.tab, self.episodes, self.discs) = (related, tabs, tab, episodes, discs)
        (self.editions, self.focus, self.message) = (editions, focus, message)
    }

    /** The keys of the list in view. */
    var rows: [String] { tab == .episodes ? episodes.map(\.key) : discs.map(\.key) }

    /** Nothing of the title has come yet. */
    var isBlank: Bool { lead.name.isEmpty && main == nil && seasons.isEmpty && rows.isEmpty }

    /** Everything that can be in focus; where that is nothing, the words themselves, so that Menu is this screen's. */
    var places: Set<TitlePlace> {
        var places = Set(rows.map(TitlePlace.row))
        if main != nil { places.insert(.main) }
        if second != nil { places.insert(.second) }
        places.formUnion(seasons.map { .season($0.id) })
        if showsTabs { places.formUnion(tabs.map { .tab($0) }) }
        places.formUnion(editions.map { .edition($0.key) })
        places.formUnion(related.map { .related($0.id) })
        if message != nil { places.insert(.retry) }
        return places.isEmpty ? [.words] : places
    }

    /** Anything on the right: the seasons, the tabs or the list. */
    var hasRight: Bool { !seasons.isEmpty || showsTabs || !rows.isEmpty }

    /** What up from the left column leads to: the tab in view, or with no tabs the season. */
    var above: TitlePlace? {
        showsTabs ? .tab(tab) : seasons.first(where: \.shown).map { .season($0.id) }
    }

    var hasButtons: Bool { notPlayable == nil && (main != nil || second != nil) }

    /** What coming into the left column from the right at its top leads to: what stands nearest. */
    var leftFirst: TitlePlace? {
        if hasButtons { return second == nil ? .main : .second }
        return editions.first(where: \.shown).map { .edition($0.key) } ?? related.first.map { .related($0.id) }
    }

    /** One tab is no choice. */
    var showsTabs: Bool { tabs.count > 1 }

    /** What the script has in focus, where it is in view: a row of the list or a related title. */
    var named: TitlePlace? {
        guard let focus else { return nil }
        return [.row(focus), .related(focus)].first(where: places.contains)
    }

    /** What to focus first: what the script names, else the main button, else the first thing there is. */
    var start: TitlePlace {
        let order: [TitlePlace?] = [named, .main, .second, rows.first.map { .row($0) }, .retry, related.first.map { .related($0.id) }, seasons.first.map { .season($0.id) }]
        return order.compactMap { $0 }.first(where: places.contains) ?? .words
    }

    /** What of a state may move the focus. */
    struct Follow: Equatable {
        let named: TitlePlace?
        let start: TitlePlace
        let season: String?
        let tab: SeasonTab
        let places: Set<TitlePlace>

        /**
         * Where the focus goes when this comes after `old`, with `last` the last thing in focus; nil where it stays.
         * Another season or tab brings a named row into its list; a related title was there all along, and takes the
         * focus only as it is named.
         */
        func place(after old: Follow, last: TitlePlace?) -> TitlePlace? {
            if let named, named != old.named { return named }
            if case .row = named, (old.season, old.tab) != (season, tab) { return named }
            return last.map(places.contains) ?? false ? nil : start
        }
    }

    var follow: Follow {
        Follow(named: named, start: start, season: seasons.first(where: \.shown)?.id, tab: tab, places: places)
    }
}

/** Everything of a title's screen that can be in focus. */
enum TitlePlace: Hashable {
    case main, second
    case edition(String)
    case related(String)
    case season(String)
    case tab(SeasonTab)
    case row(String)
    case retry
    case words
    /**
     * Never in focus for longer than it takes to pass it on: a line above the topmost thing on the left, which the focus
     * engine comes to where nothing else is in that direction. The seasons and tabs are beside it, and through a long
     * list they are many rows away.
     */
    case passage
}

/** The measures of a title's screen, in the points of a 1920×1080 screen. */
enum TitleLayout {
    static let top: CGFloat = 110
    /** Where the columns start below a message. */
    static let topUnderMessage: CGFloat = 160
    static let left: CGFloat = 760
    static let rightAt: CGFloat = 960
    static let right: CGFloat = 1920 - rightAt - Theme.margin
    /** What scrolls goes on this far beyond its column, so that the light of what is in focus is not cut off. */
    static let spill = Theme.margin
    /** The same above and below, where the light reaches further. */
    static let spillDown: CGFloat = 140
    /** Above what has something to focus over it, which the focus engine does not find under what scrolls. */
    static let spillUp: CGFloat = 40
    /** The height over which a row that is scrolled away fades out below the tabs. */
    static let fadeTop: CGFloat = 44
}

/**
 * A series or a film: what it is and its buttons on the left; on the right the seasons, and the one in view as episodes
 * or discs. Moving about is this view's own and tells the script nothing; only choosing something sends an action, and
 * Menu sends `back`. Give it the title's id as its identity, so that a related title starts afresh.
 */
struct TitleView: View {
    let state: TitleState
    let send: (Action) -> Void
    /** Told of each thing that comes into focus. */
    var onFocus: (TitlePlace?) -> Void = { _ in }

    @FocusState private var focus: TitlePlace?
    /** What was last in focus. */
    @State private var last: TitlePlace?
    /** The row of the list that was last in focus, for the way back into it. */
    @State private var lastRow: TitlePlace?
    @State private var placing: Task<Void, Never>?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        ScrollViewReader { scroll in
            ZStack(alignment: .topLeading) {
                Backdrop()
                LeadArt(art: state.lead.art, fade: reduceMotion ? nil : 0.3, coloursOnly: state.hasRight)
                    .overlay { shade }
                if state.isBlank { blank } else { columns }
            }
            // the whole screen, whatever the television leaves at its edges: a screen is always this many points
            .frame(width: LibraryLayout.screen.width, height: LibraryLayout.screen.height, alignment: .topLeading)
            .ignoresSafeArea()
            .onAppear { place(state.start, scroll) }
            .onChange(of: state.follow) { old, new in
                if (old.season, old.tab) != (new.season, new.tab) { lastRow = nil }
                if let next = new.place(after: old, last: last) { place(next, scroll) }
            }
        }
        .onChange(of: focus) { old, now in
            if now == .passage { return focus = through }
            onFocus(now)
            if let now { last = now }
            // coming into a row of choices from outside it lands on the one that is shown, not on the nearest
            if let now, let shown = shown(beside: now), shown != now, old.flatMap(shown(beside:)) != shown { focus = shown }
            // and into the list on the row that was left, not on the nearest
            if case .row = now {
                if let lastRow, lastRow != now, state.places.contains(lastRow), !isRow(old) { focus = lastRow } else { lastRow = now }
            }
        }
        .onExitCommand { send(.back) }
        .onDisappear { placing?.cancel() }
    }

    /** Of the seasons, tabs or editions `place` is one of, the one shown. */
    private func shown(beside place: TitlePlace) -> TitlePlace? {
        switch place {
        case .season: state.seasons.first(where: \.shown).map { .season($0.id) }
        case .tab: .tab(state.tab)
        case .edition: state.editions.first(where: \.shown).map { .edition($0.key) }
        default: nil
        }
    }

    private func isRow(_ place: TitlePlace?) -> Bool {
        if case .row = place { true } else { false }
    }

    private func isLeft(_ place: TitlePlace?) -> Bool {
        switch place {
        case .main, .second, .edition, .related: true
        default: false
        }
    }

    /** Where the passage leads: from the left column to the seasons and tabs, from elsewhere into the left column if anything is there. */
    private var through: TitlePlace? {
        isLeft(last) ? state.above : state.leftFirst ?? state.above
    }

    /** Gives `place` the focus, first bringing a row into the part of the list that shows. */
    private func place(_ place: TitlePlace, _ scroll: ScrollViewProxy) {
        if case .row = place {
            lastRow = place
            scroll.scrollTo(place, anchor: .center)
        }
        placing?.cancel()
        placing = Task {
            // what a new state brings can have the focus only once it is on screen
            for _ in 0..<20 {
                focus = place
                try? await Task.sleep(for: .milliseconds(50))
                if Task.isCancelled || focus == place { return }
            }
        }
    }

    /** What is on the right is read against the poster's colours alone, and those dark; with nothing there the poster is seen. */
    private var shade: some View {
        LinearGradient(stops: [.init(color: Theme.night, location: 0), .init(color: Theme.night.opacity(0.86), location: 0.46), .init(color: Theme.night.opacity(0.6), location: 1)], startPoint: .leading, endPoint: .trailing)
            .opacity(state.hasRight ? 1 : 0)
    }

    /** Before the title has come, or where it could not. */
    private var blank: some View {
        Group {
            if let message = state.message {
                MessageView(text: message, retry: { send(.retry) }, focus: $focus, place: .retry)
            } else {
                ProgressView().focusable().focused($focus, equals: .words)
            }
        }
        .padding(.leading, Theme.margin)
        .padding(.top, 240)
    }

    private var columns: some View {
        let top = state.message == nil ? TitleLayout.top : TitleLayout.topUnderMessage
        return ZStack(alignment: .topLeading) {
            left.padding(.leading, Theme.margin).padding(.top, top)
            right.padding(.leading, TitleLayout.rightAt).padding(.top, top)
            if let message = state.message {
                NoticeBar(text: message, retry: { send(.retry) }, focus: $focus, place: .retry, onFocus: {})
                    .frame(maxWidth: .infinity, alignment: .trailing)
                    .padding(.horizontal, Theme.margin)
                    .focusSection()
                    .padding(.top, 50)
            }
        }
    }

    // MARK: the left column

    private var left: some View {
        VStack(alignment: .leading, spacing: 0) {
            LeadWords(lead: state.lead, inColumn: true)
                .focusable(state.places == [.words])
                .focused($focus, equals: .words)
            if state.above != nil {
                Color.clear
                    .frame(height: 1)
                    .focusable()
                    .focused($focus, equals: .passage)
                    .accessibilityHidden(true)
                    // it takes no room
                    .padding(.bottom, -1)
            }
            if let notPlayable = state.notPlayable {
                Text(verbatim: notPlayable)
                    .font(Theme.font(Theme.body, weight: 600))
                    .foregroundStyle(Theme.amber)
                    .padding(.top, 40)
            } else if state.hasButtons {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 24) { buttons }
                    VStack(alignment: .leading, spacing: 20) { buttons }
                }
                .padding(.top, 40)
            }
            if !state.editions.isEmpty {
                Text("Edition")
                    .font(Theme.font(26))
                    .foregroundStyle(Theme.mist)
                    .padding(.top, 40)
                    .accessibilityAddTraits(.isHeader)
                Segments(items: state.editions.map { .init(id: $0.key, label: $0.label, shown: $0.shown) }, axis: .vertical, focus: $focus, place: { .edition($0) }) {
                    send(.edition(key: $0))
                }
                .padding(.top, 12)
            }
            if !state.related.isEmpty { related.padding(.top, 56) }
        }
        .frame(width: TitleLayout.left, alignment: .leading)
        .frame(maxHeight: .infinity, alignment: .topLeading)
        .padding(.bottom, 60)
        .focusSection()
    }

    @ViewBuilder
    private var buttons: some View {
        if let main = state.main {
            Button(main.label) { send(main.action) }
                .buttonStyle(LightButtonStyle(primary: true))
                .focused($focus, equals: .main)
                .fixedSize()
        }
        if let second = state.second {
            Button(second.label) { send(second.action) }
                .buttonStyle(LightButtonStyle())
                .focused($focus, equals: .second)
                .fixedSize()
        }
    }

    private var related: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 24) {
                ForEach(state.related, id: \.id) { title in
                    Button { send(title.action) } label: { RelatedCard(title: title) }
                        .buttonStyle(RowStyle(fill: Theme.deep, lift: 1.05))
                        .focused($focus, equals: .related(title.id))
                        .accessibilityLabel(spoken([title.name, title.what]))
                }
            }
            .padding(.horizontal, TitleLayout.spill)
            .padding(.top, TitleLayout.spillUp)
            .padding(.bottom, TitleLayout.spillDown)
        }
        .scrollIndicators(.never)
        .padding(.horizontal, -TitleLayout.spill)
        .padding(.top, -TitleLayout.spillUp)
        .padding(.bottom, -TitleLayout.spillDown)
        .focusSection()
    }

    // MARK: the right column

    private var right: some View {
        VStack(alignment: .leading, spacing: 0) {
            if !state.seasons.isEmpty {
                SeasonBar(seasons: state.seasons, focus: $focus) { send(.season(id: $0)) }
                    .padding(.bottom, 32)
            }
            if state.showsTabs {
                Segments(items: state.tabs.map { .init(id: $0, label: $0.name, shown: $0 == state.tab) }, axis: .horizontal, focus: $focus, place: { .tab($0) }) {
                    send(.tab(tab: $0))
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .focusSection()
            }
            if !state.rows.isEmpty { list }
        }
        .frame(width: TitleLayout.right, alignment: .topLeading)
        .frame(maxHeight: .infinity, alignment: .topLeading)
        .focusSection()
    }

    private var list: some View {
        ScrollView(.vertical) {
            // not a lazy stack: a row out of sight has to exist for the focus to be given to it or move on to it
            VStack(spacing: 6) {
                if state.tab == .episodes {
                    ForEach(state.episodes, id: \.key) { row in
                        EpisodeRowView(row: row, send: send).focused($focus, equals: .row(row.key)).id(TitlePlace.row(row.key))
                    }
                } else {
                    ForEach(state.discs, id: \.key) { row in
                        DiscRowView(row: row, send: send).focused($focus, equals: .row(row.key)).id(TitlePlace.row(row.key))
                    }
                }
            }
            .padding(.horizontal, TitleLayout.spill)
        }
        // insets and not padding: the focus engine keeps what is in focus inside them, clear of the fades
        .contentMargins(.top, TitleLayout.fadeTop, for: .scrollContent)
        .contentMargins(.bottom, 70, for: .scrollContent)
        .scrollIndicators(.never)
        .mask {
            VStack(spacing: 0) {
                // nothing right under the tabs, then in slowly
                LinearGradient(stops: [.init(color: .clear, location: 0.3), .init(color: .black, location: 1)], startPoint: .top, endPoint: .bottom)
                    .frame(height: TitleLayout.fadeTop)
                Color.black
                LinearGradient(colors: [.black, .clear], startPoint: .top, endPoint: .bottom).frame(height: 70)
            }
        }
        .padding(.horizontal, -TitleLayout.spill)
        // another season or tab starts at its top
        .id([state.seasons.first(where: \.shown)?.id, state.tab.rawValue])
        .focusSection()
    }
}

extension SeasonTab {
    /** The site's word for it. */
    var name: String {
        switch self {
        case .episodes: "Episodes"
        case .discs: "Discs"
        }
    }
}

/** What is read out for something drawn in several pieces. */
func spoken(_ parts: [String?]) -> String {
    parts.compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: ", ")
}

/** The seasons, along the top of the right column; a long row of them scrolls. */
private struct SeasonBar: View {
    let seasons: [TitleSeason]
    let focus: FocusState<TitlePlace?>.Binding
    let choose: (String) -> Void

    var body: some View {
        ScrollViewReader { scroll in
            ScrollView(.horizontal) {
                HStack(spacing: 46) {
                    ForEach(seasons, id: \.id) { season in
                        Button(season.label) { choose(season.id) }
                            .buttonStyle(TabStyle(shown: season.shown))
                            .focused(focus, equals: .season(season.id))
                            .fixedSize()
                            .accessibilityAddTraits(season.shown ? .isSelected : [])
                            .id(season.id)
                    }
                }
                .padding(.horizontal, TitleLayout.spill)
                .padding(.vertical, TitleLayout.spillDown)
            }
            .scrollIndicators(.never)
            .padding(.horizontal, -TitleLayout.spill)
            .padding(.vertical, -TitleLayout.spillDown)
            .onAppear { if let shown = seasons.first(where: \.shown) { scroll.scrollTo(shown.id) } }
        }
        .focusSection()
    }
}

/** A title that belongs with the one shown. */
private struct RelatedCard: View {
    let title: TitleRelated

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: title.name)
                .font(Theme.font(Theme.body, weight: 600))
                .foregroundStyle(Theme.ice)
                .japanese(ifIn: title.name)
                .lineLimit(1)
            Text(verbatim: title.what).font(Theme.font(26)).foregroundStyle(Theme.mist)
        }
        .frame(minWidth: 180, maxWidth: 420, alignment: .leading)
    }
}
