// SPDX-License-Identifier: LGPL-3.0-or-later
import SwiftUI

/** Everything of the panel that can be in focus. */
enum PanelPlace: Hashable {
    case tab(PanelTab)
    /** A row of the tab that is shown, by its key. */
    case row(String)
}

extension PlayerPanelTab {
    var rows: [PanelRow] { groups.flatMap(\.rows) }

    /** The row the focus comes to first: the one in use, or the first that can be had; nil where none can. */
    var landing: String? {
        let had = rows.filter(\.available)
        return (had.first(where: \.shown) ?? had.first)?.key
    }
}

/**
 * The lists over what plays, chapters, sound, subtitles and quality, in the upper half of the screen so that the disc's
 * subtitles stay in sight. A tab is shown by moving to it, with Left and Right also from its rows. Only choosing a row
 * sends something. A row that can't be had is passed over and says why.
 */
struct PlayerPanelView: View {
    let panel: PlayerPanel
    let send: (Action) -> Void
    /** Nothing lies over it and no press is under way elsewhere, so that it can have the focus. */
    let open: Bool
    /** Has VoiceOver say something that does not come into focus. */
    let announce: (String) -> Void
    /** Told of each place that comes into focus. */
    let onFocus: (PanelPlace?) -> Void

    /** From the top of the screen to what stands beside the tabs. */
    static let waitTop: CGFloat = 32

    private static let rowHeight: CGFloat = 54
    private static let headingHeight: CGFloat = 46
    private static let gap: CGFloat = 4
    /** The most of a list that shows: six rows and a part of the next, which tells that there are more. */
    private static let tallest: CGFloat = 6.25 * (rowHeight + gap)
    /** The room above and below a list, where rows fade as they scroll out. */
    private static let fade: CGFloat = 16

    @FocusState private var focus: PanelPlace?
    @State private var shown: PanelTab
    /** The focus is among the rows, or is on its way there. */
    @State private var inList: Bool
    /** What was last in focus: it has the focus again once nothing lies over the panel. */
    @State private var last: PanelPlace?
    /** Where the focus is being put; where the system has it on the way counts for nothing. */
    @State private var aim: PanelPlace?
    @State private var placing: Task<Void, Never>?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    init(
        panel: PlayerPanel, send: @escaping (Action) -> Void, open: Bool = true,
        announce: @escaping (String) -> Void = { AccessibilityNotification.Announcement($0).post() }, onFocus: @escaping (PanelPlace?) -> Void = { _ in }
    ) {
        (self.panel, self.send, self.open, self.announce, self.onFocus) = (panel, send, open, announce, onFocus)
        _shown = State(initialValue: panel.tab)
        _inList = State(initialValue: panel.inList)
    }

    private var tab: PlayerPanelTab? { panel.tabs.first { $0.tab == shown } }

    /** What the focus can go to. */
    private var places: Set<PanelPlace> {
        Set(panel.tabs.map { .tab($0.tab) } + (tab?.rows.filter(\.available).map { .row($0.key) } ?? []))
    }

    private struct Follow: Equatable {
        let open: Bool
        let places: Set<PanelPlace>
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            tabs
            list.padding(.top, 14)
        }
        .padding(.top, 48)
        .padding(.bottom, 10)
        .padding(.horizontal, Theme.margin)
        .frame(width: LibraryLayout.screen.width, alignment: .leading)
        .background(Theme.glassStrong)
        .overlay(alignment: .bottom) { Theme.rim.frame(height: 2) }
        .playPauseKey(send)
        .onExitCommand(perform: open ? { send(.back) } : nil)
        .onAppear { if inList { say(shown) } }
        .onChange(of: Follow(open: open, places: places), initial: true) { settle() }
        .onChange(of: panel.tab) { _, tab in show(tab, inList: panel.inList) }
        .onChange(of: focus) { _, now in
            onFocus(now)
            moved(to: now)
        }
        .onDisappear { placing?.cancel() }
    }

    // MARK: the focus

    private func moved(to now: PanelPlace?) {
        if let aim {
            guard now == aim else { return }
            self.aim = nil
        }
        guard let now else { return settle() }
        last = now
        switch now {
        case let .tab(tab): (shown, inList) = (tab, false)
        case .row: inList = true
        }
    }

    /** Shows a tab, with the focus in its list or on the tab itself. */
    private func show(_ tab: PanelTab, inList: Bool) {
        (shown, self.inList, last) = (tab, inList, nil)
        if inList { say(tab) }
        settle(anew: true)
    }

    /** When the focus is on nothing that can have it, or `anew`, puts it back where it was, or else where the tab opens. */
    private func settle(anew: Bool = false) {
        placing?.cancel()
        aim = nil
        guard open, anew || !(focus.map(places.contains) ?? false) else { return }
        let start = inList ? tab?.landing.map(PanelPlace.row) : nil
        let place = last.flatMap { places.contains($0) ? $0 : nil } ?? start ?? .tab(shown)
        aim = place
        placing = Task {
            // what a new state brings can have the focus only once it is on screen
            for _ in 0..<20 {
                focus = place
                try? await Task.sleep(for: .milliseconds(50))
                if Task.isCancelled { return }
                if focus == place { break }
            }
            aim = nil
            if let focus { moved(to: focus) }
        }
    }

    /** Left and Right among the rows go to the tab beside this one, and stay among the rows. */
    private func turn(_ direction: MoveCommandDirection) {
        guard open, let at = panel.tabs.firstIndex(where: { $0.tab == shown }) else { return }
        let next = direction == .right ? at + 1 : direction == .left ? at - 1 : at
        if next != at, panel.tabs.indices.contains(next) { show(panel.tabs[next].tab, inList: true) }
    }

    /** Which tab it is, where the focus goes to its rows; one without any has the focus itself. */
    private func say(_ tab: PanelTab) {
        guard let tab = panel.tabs.first(where: { $0.tab == tab }), tab.landing != nil else { return }
        announce(tab.label)
    }

    // MARK: the tabs

    private var tabs: some View {
        HStack(alignment: .firstTextBaseline, spacing: 46) {
            ForEach(panel.tabs, id: \.tab) { tab in
                Button(tab.label) { if tab.landing != nil { show(tab.tab, inList: true) } }
                    .buttonStyle(TabStyle(shown: tab.tab == shown))
                    .focused($focus, equals: .tab(tab.tab))
                    // coming up from the rows lands on the tab they are of
                    .disabled(!open || (inList && tab.tab != shown))
                    .accessibilityAddTraits(tab.tab == shown ? .isSelected : [])
                    .accessibilityHint(why(tab))
            }
        }
        .frame(height: 44)
        .frame(maxWidth: .infinity, alignment: .leading)
        .focusSection()
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.isTabBar)
    }

    /** What VoiceOver says of a tab whose rows the focus can't come to. */
    private func why(_ tab: PlayerPanelTab) -> String {
        tab.landing == nil ? tab.empty ?? tab.rows.first?.detail ?? "" : ""
    }

    // MARK: the rows

    /** As tall as the longest list, so that the panel keeps its size from tab to tab. */
    private var listHeight: CGFloat {
        let heights = panel.tabs.map { tab in
            CGFloat(tab.rows.count) * (Self.rowHeight + Self.gap) + CGFloat(tab.groups.filter { $0.heading != nil }.count) * (Self.headingHeight + Self.gap) - Self.gap
        }
        return min(Self.tallest, max(Self.rowHeight, heights.max() ?? 0)) + 2 * Self.fade
    }

    private var list: some View {
        let landing = tab?.landing
        return ScrollViewReader { scroll in
            ScrollView(.vertical) {
                // not a lazy stack: a row out of sight has to exist for the focus to be given to it or move on to it
                VStack(alignment: .leading, spacing: Self.gap) {
                    if let empty = tab?.empty {
                        Text(verbatim: empty)
                            .font(Theme.font(Theme.body))
                            .foregroundStyle(Theme.mist)
                            .frame(height: Self.rowHeight)
                    }
                    ForEach(Array((tab?.groups ?? []).enumerated()), id: \.offset) { _, group in
                        if let heading = group.heading {
                            Text(verbatim: heading)
                                .font(Theme.font(26))
                                .foregroundStyle(Theme.mist)
                                .frame(height: Self.headingHeight, alignment: .bottom)
                                .accessibilityAddTraits(.isHeader)
                        }
                        ForEach(group.rows, id: \.key) { row($0, landing: landing) }
                    }
                }
                .frame(width: 1300, alignment: .leading)
                // for the light round a row
                .padding(.horizontal, Theme.margin)
            }
            // insets and not padding: the focus engine keeps what is in focus inside them, clear of the fades
            .contentMargins(.vertical, Self.fade, for: .scrollContent)
            .scrollIndicators(.never)
            .frame(height: listHeight)
            .mask {
                VStack(spacing: 0) {
                    LinearGradient(colors: [.clear, .black], startPoint: .top, endPoint: .bottom).frame(height: Self.fade / 2)
                    Color.black
                    LinearGradient(colors: [.black, .clear], startPoint: .top, endPoint: .bottom).frame(height: Self.fade / 2)
                }
            }
            .padding(.horizontal, -Theme.margin)
            // each tab's list starts from its own row in use
            .id(shown)
            .onAppear { bringIn(scroll) }
            .onChange(of: shown) { bringIn(scroll) }
            .onChange(of: focus) { _, now in bringInBeyond(now, scroll) }
        }
        .focusSection()
        .onMoveCommand(perform: turn)
    }

    /** Scrolls to the row in use, whether or not the focus goes to it. */
    private func bringIn(_ scroll: ScrollViewProxy) {
        guard let key = tab?.rows.first(where: \.shown)?.key else { return }
        scroll.scrollTo(key, anchor: .center)
    }

    /**
     * The list scrolls with the focus, which never comes to a row that can't be had. So the first and the last that can
     * bring those beyond them into sight, as many as fit beside the row in focus.
     */
    private func bringInBeyond(_ now: PanelPlace?, _ scroll: ScrollViewProxy) {
        guard case let .row(key) = now, let rows = tab?.rows, let at = rows.firstIndex(where: { $0.key == key }) else { return }
        let fit = Int(Self.tallest / (Self.rowHeight + Self.gap)) - 1
        let slide = PlayerControls.slide(reduceMotion: reduceMotion)
        if at < rows.count - 1, at == rows.lastIndex(where: \.available) {
            withAnimation(slide) { scroll.scrollTo(rows[min(rows.count - 1, at + fit)].key, anchor: .bottom) }
        } else if at > 0, at == rows.firstIndex(where: \.available) {
            withAnimation(slide) { scroll.scrollTo(rows[max(0, at - fit)].key, anchor: .top) }
        }
    }

    /** `landing` is the row the focus comes to from the tab. */
    private func row(_ row: PanelRow, landing: String?) -> some View {
        Button { send(row.action) } label: { PanelRowLabel(row: row) }
            .buttonStyle(PanelRowStyle())
            .frame(height: Self.rowHeight)
            .focused($focus, equals: .row(row.key))
            // coming down from the tabs lands on the row in use
            .disabled(!open || !row.available || !(inList || row.key == landing))
            .accessibilityLabel(spoken([row.label, row.detail]))
            .accessibilityAddTraits(row.shown ? .isSelected : [])
            .id(row.key)
    }
}

private struct PanelRowLabel: View {
    let row: PanelRow
    @Environment(\.isFocused) private var focused

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 16) {
            // only the name is dim: why it can't be had has to be readable
            HStack(alignment: .firstTextBaseline, spacing: 16) {
                Image(systemName: "checkmark").font(.system(size: 22, weight: .bold)).opacity(row.shown ? 1 : 0)
                Text(verbatim: row.label).font(Theme.font(28, weight: row.shown ? 600 : 400)).japanese(ifIn: row.label)
            }
            .opacity(row.available ? 1 : 0.45)
            Spacer(minLength: 24)
            if let detail = row.detail {
                Text(verbatim: detail)
                    .font(Theme.font(25).monospacedDigit())
                    .foregroundStyle(focused ? Theme.rim : Theme.mist)
                    .fixedSize()
            }
        }
        .lineLimit(1)
    }
}

private struct PanelRowStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View { Face(label: configuration.label) }

    private struct Face: View {
        let label: ButtonStyleConfiguration.Label
        @Environment(\.isFocused) private var focused

        var body: some View {
            label
                .foregroundStyle(focused ? Theme.onLaser : Theme.ice)
                .padding(.horizontal, 20)
                .frame(maxHeight: .infinity)
                .background(focused ? Theme.ice : .clear, in: RoundedRectangle(cornerRadius: 12))
                // so wide that its words would move sideways if it grew
                .modifier(FocusLight(focused: focused, cornerRadius: 12, lift: 1))
        }
    }
}
