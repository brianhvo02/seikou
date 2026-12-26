// SPDX-License-Identifier: LGPL-3.0-or-later
import Observation
import SwiftUI

/** What `ViewState.library` holds. */
struct LibraryState {
    let who: String
    let message: String?
    let continuing: [Card]
    let titles: [Card]
    let letters: [LibraryLetter]
    let leads: [String: Lead]
    let idle: [String]
    let focus: String?

    init?(_ state: ViewState) {
        guard case let .library(who, message, continuing, titles, letters, leads, idle, focus) = state else { return nil }
        (self.who, self.message, self.continuing, self.titles) = (who, message, continuing, titles)
        (self.letters, self.leads, self.idle, self.focus) = (letters, leads, idle, focus)
    }

    /** The card to focus first: the one the script names, else the first there is. */
    var firstFocus: String? {
        if let focus, has(focus) { return focus }
        return top
    }

    /** The first card of all. */
    var top: String? { (continuing.first ?? titles.first)?.id }

    func has(_ id: String) -> Bool {
        continuing.contains { $0.id == id } || titles.contains { $0.id == id }
    }

    /** The letter the title at `index` is under. */
    func letter(at index: Int) -> String? {
        letters.last { $0.first <= index }?.letter
    }
}

extension LibraryLetter {
    /** Which title is its first; every number of a state is decoded as a Double. */
    var first: Int { Int(index) }
}

/** Everything of the library that can be in focus. */
enum LibraryPlace: Hashable {
    case tab(LibraryTab)
    case card(String)
    case letter(String)
    case retry
    case unpair
}

/** Where the viewer is in the library. Kept apart from the view, so that a move redraws only what shows it. */
@MainActor
@Observable
final class LibraryPosition {
    enum Area { case continuing, titles, letters }

    /** The card the top describes: the one in focus, or the last that was. */
    private(set) var card: String?
    private(set) var area = Area.continuing
    /** Which of the titles that is; nil in Continue watching. */
    private(set) var index: Int?
    /**
     * While the focus is out of the rows (a letter, a tab, a button at the top), the one card it can come back to. It
     * comes back to where it was then, or to a letter's title, whatever else is nearer.
     */
    private(set) var way: String?
    /** Counts what moved the focus, also where it comes back to the same card. */
    private(set) var moves = 0
    /** The card of Continue watching its row is to bring on screen, numbered so that one can be asked for again. */
    private(set) var sought: Sought?

    struct Sought: Equatable {
        let card: String
        let number: Int
    }

    enum Row: Equatable {
        case continuing
        case titles(Int)

        func isBeside(_ other: Row) -> Bool {
            switch (self, other) {
            case (.continuing, .continuing): true
            case let (.titles(a), .titles(b)): abs(a - b) <= 1
            // the way up goes over the first row
            case let (.titles(a), .continuing), let (.continuing, .titles(a)): a == 0
            }
        }
    }

    /** The row the focus is in. */
    var row: Row { index.map { .titles($0 / LibraryLayout.columns) } ?? .continuing }

    func move(to card: String, _ area: Area, index: Int? = nil) {
        if self.card != card { self.card = card }
        if self.area != area { self.area = area }
        if self.index != index { self.index = index }
        let way = area == .letters ? card : nil
        if self.way != way { self.way = way }
        moves += 1
    }

    func seek(_ card: String) {
        sought = Sought(card: card, number: (sought?.number ?? 0) + 1)
    }

    /** The card the focus was to come back to cannot have it: any will do. */
    func free() {
        way = nil
    }

    /** At the card to focus first. */
    func start(in state: LibraryState) {
        guard let id = state.firstFocus else { return }
        let index = state.titles.firstIndex { $0.id == id }
        move(to: id, index == nil ? .continuing : .titles, index: index)
    }

    /** The focus has gone to the top of the screen. */
    func leave() {
        if area == .letters { area = .titles }
        way = card
        moves += 1
    }
}

/** The measures of the library, in the points of a 1920×1080 screen. */
enum LibraryLayout {
    static let screen = CGSize(width: 1920, height: 1080)
    /** The top of the screen describes a title down to here; the rows are below. */
    static let lead: CGFloat = 640
    static let columns = 7
    /** The rows go on, unseen, this far above `lead`: what a heading has above it. */
    static let veil: CGFloat = 24
    static let heading: CGFloat = 40
    /** A heading with the room above and below it. */
    static let headingBlock = veil + heading + 20
    static let columnGap: CGFloat = 18
    static let gridRight = Theme.margin + CGFloat(columns) * (Theme.cardSize.width + columnGap) - columnGap
    static let rowGap: CGFloat = 40
    static let rowPitch = Theme.cardSize.height + rowGap
    /** What the rows show at once. */
    static let viewport = screen.height - lead + veil
    /** How far the rows go on below the screen: a row can be moved to only once it is there. */
    static let below = rowPitch
    /** Where a row of titles stands in the viewport: the row above it is just out of sight. */
    static let rowTop = veil + rowGap
    static let continuingBlock = headingBlock + Theme.cardSize.height + 20
    static let railTop: CGFloat = 150
    static let railHeight: CGFloat = 890
}

/**
 * The library: the top describes the poster in focus; below are Continue watching and every title. Moving about is
 * this view's own and tells the script nothing; only choosing something sends an action.
 */
struct LibraryView: View {
    let state: LibraryState
    /** False while another screen lies over this one. */
    let inFront: Bool
    let send: (Action) -> Void

    @State private var tab = LibraryTab.library
    @State private var position: LibraryPosition
    @State private var cycle: IdleCycle
    /** Counts the calls back to the top. */
    @State private var toTop = 0
    @FocusState private var focus: LibraryPlace?
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    @Environment(\.scenePhase) private var phase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    init(state: LibraryState, inFront: Bool, cycle: IdleCycle? = nil, position: LibraryPosition? = nil, send: @escaping (Action) -> Void) {
        self.state = state
        self.inFront = inFront
        self.send = send
        _cycle = State(initialValue: cycle ?? IdleCycle())
        let position = position ?? LibraryPosition()
        // from the first frame on, so that nothing fades in or scrolls to where the viewer was
        if position.card == nil { position.start(in: state) }
        _position = State(initialValue: position)
    }

    private var isEmpty: Bool { state.continuing.isEmpty && state.titles.isEmpty }
    private var cycleRuns: Bool { IdleCycle.runs(inFront: inFront, tab: tab, active: phase == .active, reduceMotion: reduceMotion, voiceOver: voiceOver) }

    var body: some View {
        ZStack(alignment: .topLeading) {
            Backdrop()
            // kept while another tab is shown, so that it is as it was on the way back
            library.opacity(tab == .library ? 1 : 0).disabled(tab != .library)
            if tab == .settings {
                SettingsView(who: state.who, unpair: { send(.unpair) }, focus: $focus, place: .unpair)
                    .padding(.leading, Theme.margin)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .focusSection()
                    .padding(.top, 200)
            }
            HStack(alignment: .top) {
                TabBar(shown: $tab, focus: $focus, place: { .tab($0) }, onFocus: position.leave) { tab in
                    // the title on show can be opened from here too
                    if tab == .library, let title = cycle.showing { send(.openTitle(id: title)) }
                }
                Spacer(minLength: 60)
                if let message = state.message, !isEmpty || tab == .settings {
                    NoticeBar(text: message, retry: { send(.retry) }, focus: $focus, place: .retry, onFocus: position.leave)
                        .offset(y: -14)
                }
            }
            .padding(.top, 54)
            .padding(.horizontal, Theme.margin)
            .focusSection()
        }
        // the whole screen, whatever the television leaves at its edges: a screen is always this many points
        .frame(width: LibraryLayout.screen.width, height: LibraryLayout.screen.height, alignment: .topLeading)
        .ignoresSafeArea()
        .modifier(MenuToTop(position: position, top: tab == .library ? state.top : nil, inFront: inFront) { toTop += 1 })
        .background { KeyWatch(onDown: cycle.pressed, onUp: cycle.released) }
        .onAppear { cycle.take(state.idle) }
        .onChange(of: state.idle) { _, ids in cycle.take(ids) }
        .onChange(of: cycleRuns, initial: true) { _, runs in cycle.run(runs) }
    }

    @ViewBuilder
    private var library: some View {
        if isEmpty {
            Group {
                if let message = state.message {
                    MessageView(text: message, retry: { send(.retry) }, focus: $focus, place: .retry)
                } else {
                    // nothing has come yet
                    ProgressView()
                }
            }
            .padding(.leading, Theme.margin)
            .frame(maxWidth: .infinity, alignment: .leading)
            .focusSection()
            .padding(.top, 240)
        } else {
            LibraryLead(leads: state.leads, first: state.firstFocus, position: position, cycle: cycle)
            ScrollViewReader { scroll in
                ZStack(alignment: .topLeading) {
                    rows
                    rail(scroll)
                    PositionFollower(leads: state.leads, position: position, onMove: cycle.moved) {
                        follow($0, $1, scroll)
                    } onGone: {
                        place(state.firstFocus, scroll)
                    }
                }
                .onAppear { place(state.firstFocus, scroll) }
                .onChange(of: toTop) { place(state.top, scroll, always: true) }
            }
        }
    }

    private var rows: some View {
        ScrollView(.vertical) {
            VStack(alignment: .leading, spacing: 0) {
                if !state.continuing.isEmpty {
                    heading("Continue watching").id(Self.continuingHeading)
                    ContinueRow(cards: state.continuing, position: position, focus: $focus, choose: choose)
                        .padding(.bottom, 20)
                }
                if !state.titles.isEmpty {
                    heading("All titles").id(Self.titlesHeading)
                    TitleGrid(cards: state.titles, position: position, focus: $focus, choose: choose)
                }
            }
            // the last row too can stand where the others do
            .padding(.bottom, LibraryLayout.viewport + LibraryLayout.below - LibraryLayout.rowTop - LibraryLayout.rowPitch)
        }
        .scrollIndicators(.never)
        .scrollTargetBehavior(RowSnap(titlesAt: state.continuing.isEmpty ? 0 : LibraryLayout.continuingBlock))
        .frame(width: LibraryLayout.screen.width, height: LibraryLayout.viewport + LibraryLayout.below)
        .mask {
            VStack(spacing: 0) {
                Color.clear.frame(height: LibraryLayout.veil)
                LinearGradient(colors: [.clear, .black], startPoint: .top, endPoint: .bottom).frame(height: 10)
                Color.black
            }
        }
        // The section is what is left of the rail, over the rail's whole height, so that every letter has the rows on
        // its left; the rows themselves go on under the rail and below the screen.
        .padding(.top, LibraryLayout.lead - LibraryLayout.veil - LibraryLayout.railTop)
        .frame(width: LibraryLayout.gridRight, height: LibraryLayout.screen.height - LibraryLayout.railTop, alignment: .topLeading)
        .focusSection()
        .padding(.top, LibraryLayout.railTop)
    }

    private static let continuingHeading = "continuing heading"
    private static let titlesHeading = "titles heading"

    private func heading(_ text: String) -> some View {
        Text(text)
            .font(Theme.font(30, weight: 600))
            .foregroundStyle(Theme.ice)
            .frame(height: LibraryLayout.heading)
            .padding(.top, LibraryLayout.veil)
            .padding(.bottom, 20)
            .padding(.leading, Theme.margin)
            .accessibilityAddTraits(.isHeader)
    }

    private func rail(_ scroll: ScrollViewProxy) -> some View {
        LibraryRail(state: state, position: position, focus: $focus) { letter in
            guard state.titles.indices.contains(letter.first) else { return }
            // coming in at the letter one is under moves nothing
            if let index = position.index, let card = position.card, state.letter(at: index) == letter.letter {
                position.move(to: card, .letters, index: index)
            } else {
                position.move(to: state.titles[letter.first].id, .letters, index: letter.first)
            }
        } select: { letter in
            guard state.titles.indices.contains(letter.first) else { return }
            if let title = cycle.showing { return send(.openTitle(id: title)) }
            place(state.titles[letter.first].id, scroll)
        }
        .padding(.top, LibraryLayout.railTop)
        .frame(maxWidth: .infinity, alignment: .topTrailing)
        .padding(.trailing, 60)
    }

    private func choose(_ card: Card) {
        send(cycle.choice(card.action))
    }

    /** Brings `row` to the top of the rows: smoothly from the one beside it, at once from further away. */
    private func follow(_ old: LibraryPosition.Row, _ row: LibraryPosition.Row, _ scroll: ScrollViewProxy) {
        withAnimation(reduceMotion || !row.isBeside(old) ? nil : .easeOut(duration: 0.3)) {
            switch row {
            case .continuing: scroll.scrollTo(Self.continuingHeading, anchor: .top)
            case let .titles(row): bring(row * LibraryLayout.columns, scroll)
            }
        }
    }

    /** Scrolls so that the title at `index` stands where the row in focus does. */
    private func bring(_ index: Int, _ scroll: ScrollViewProxy) {
        if index < LibraryLayout.columns {
            scroll.scrollTo(Self.titlesHeading, anchor: .top)
        } else {
            // `RowSnap` has a say in this too, and leaves the row above out of sight
            scroll.scrollTo(state.titles[index].id, anchor: .top)
        }
    }

    /**
     * Gives the card `id` the focus, wherever it is in the rows. A viewer who is at the top of the screen stays there,
     * unless `always`.
     */
    private func place(_ id: String?, _ scroll: ScrollViewProxy, always: Bool = false) {
        guard let id else { return }
        let away = position.way != nil && position.area != .letters
        if let index = state.titles.firstIndex(where: { $0.id == id }) {
            position.move(to: id, .titles, index: index)
            bring(index, scroll)
        } else {
            position.move(to: id, .continuing)
            position.seek(id)
        }
        let stays = !always && (away || tab != .library)
        if stays { position.leave() }
        Task {
            // a scroll to rows that did not exist yet went by a guess of where they would be
            try? await Task.sleep(for: .milliseconds(50))
            if position.card == id, let index = position.index { bring(index, scroll) }
            if stays { return }
            // a card far down exists only once it has been scrolled to
            for _ in 0..<20 {
                focus = .card(id)
                try? await Task.sleep(for: .milliseconds(50))
                if focus == .card(id) { return }
            }
            if position.way == id { position.free() }
        }
    }
}

/** The top of the library: the title on show, or the one in focus. */
private struct LibraryLead: View {
    let leads: [String: Lead]
    /** What is described before anything has been in focus. */
    let first: String?
    let position: LibraryPosition
    let cycle: IdleCycle
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let id = cycle.showing ?? position.card.flatMap { leads[$0] == nil ? nil : $0 } ?? first
        let lead = id.flatMap { leads[$0] }
        let stepping = cycle.showing != nil && !reduceMotion
        ZStack(alignment: .topLeading) {
            LeadArt(art: lead?.art, fade: reduceMotion ? nil : stepping ? IdleCycle.fade : 0.3, next: cycle.upNext.flatMap { leads[$0]?.art })
                .frame(height: LibraryLayout.lead)
            ZStack(alignment: .topLeading) {
                if let id, let lead {
                    LeadWords(lead: lead)
                        .accessibilityIdentifier("lead")
                        .id(id)
                        .transition(.opacity)
                }
            }
            .animation(stepping ? .easeInOut(duration: IdleCycle.fade) : nil, value: id)
            .padding(.leading, Theme.margin)
            .padding(.top, 164)
        }
    }
}

/** Says when the focus has come to another row, or its card is gone. Apart, so that no move redraws the rows. */
private struct PositionFollower: View {
    let leads: [String: Lead]
    let position: LibraryPosition
    let onMove: () -> Void
    let onRow: (LibraryPosition.Row, LibraryPosition.Row) -> Void
    let onGone: () -> Void

    var body: some View {
        Color.clear
            .frame(width: 0, height: 0)
            .onChange(of: position.moves) { onMove() }
            .onChange(of: position.row) { old, row in onRow(old, row) }
            .onChange(of: position.card.map { leads[$0] == nil } ?? false) { _, gone in if gone { onGone() } }
    }
}

/**
 * Menu goes back to the first card, and from there leaves the app as the system has it. Apart, so that no move redraws
 * the screen.
 */
struct MenuToTop: ViewModifier {
    let position: LibraryPosition
    /** The first card; nil where Menu is the system's. */
    let top: String?
    /** Under another screen Menu is that screen's. */
    let inFront: Bool
    let go: () -> Void

    func body(content: Content) -> some View {
        content.onExitCommand(perform: takes(position.card) ? go : nil)
    }

    /** Whether Menu goes to the first card while `card` is the one described. */
    func takes(_ card: String?) -> Bool { inFront && top != nil && card != top }
}

private struct ContinueRow: View {
    let cards: [Card]
    let position: LibraryPosition
    let focus: FocusState<LibraryPlace?>.Binding
    let choose: (Card) -> Void

    var body: some View {
        ScrollViewReader { scroll in
            ScrollView(.horizontal) {
                LazyHStack(spacing: 30) {
                    ForEach(cards, id: \.id) { card in
                        CardButton(card: card, position: position) { choose(card) } onFocus: { position.move(to: card.id, .continuing) }
                            .focused(focus, equals: .card(card.id))
                    }
                }
                .padding(.horizontal, Theme.margin)
            }
            .scrollIndicators(.hidden)
            .scrollClipDisabled()
            // a card further along exists, and can have the focus, only once it has been scrolled to
            .onChange(of: position.sought, initial: true) { _, sought in
                if let sought { scroll.scrollTo(sought.card, anchor: .center) }
            }
        }
        .frame(height: Theme.cardSize.height)
        .focusSection()
    }
}

private struct TitleGrid: View {
    let cards: [Card]
    let position: LibraryPosition
    let focus: FocusState<LibraryPlace?>.Binding
    let choose: (Card) -> Void

    var body: some View {
        LazyVGrid(
            columns: Array(repeating: GridItem(.fixed(Theme.cardSize.width), spacing: LibraryLayout.columnGap), count: LibraryLayout.columns),
            alignment: .leading,
            // the gap is part of each card: a grid with spacing places the rows a gap too low after a long jump
            spacing: 0
        ) {
            ForEach(Array(cards.enumerated()), id: \.element.id) { index, card in
                CardButton(card: card, position: position) { choose(card) } onFocus: { position.move(to: card.id, .titles, index: index) }
                    .focused(focus, equals: .card(card.id))
                    .padding(.bottom, LibraryLayout.rowGap)
            }
        }
        .padding(.leading, Theme.margin)
        .frame(width: LibraryLayout.screen.width, alignment: .leading)
    }
}

/** A poster that can be chosen. */
private struct CardButton: View {
    let card: Card
    let position: LibraryPosition
    let choose: () -> Void
    let onFocus: () -> Void

    var body: some View {
        Button(action: choose) {
            PosterCard(art: card.poster, name: card.name, nameJa: card.nameJa)
        }
        .buttonStyle(CardStyle(onFocus: onFocus))
        .disabled(position.way.map { $0 != card.id } ?? false)
        .accessibilityLabel(card.name)
    }
}

private struct CardStyle: ButtonStyle {
    let onFocus: () -> Void

    func makeBody(configuration: Configuration) -> some View {
        Face(label: configuration.label, onFocus: onFocus)
    }

    private struct Face: View {
        let label: ButtonStyleConfiguration.Label
        let onFocus: () -> Void
        @Environment(\.isFocused) private var focused

        var body: some View {
            label
                .modifier(FocusLight(focused: focused))
                .onChange(of: focused) { _, now in if now { onFocus() } }
        }
    }
}

/** The letter rail, there while the focus is among the titles or in it. */
private struct LibraryRail: View {
    let state: LibraryState
    let position: LibraryPosition
    let focus: FocusState<LibraryPlace?>.Binding
    let onFocus: (LibraryLetter) -> Void
    let select: (LibraryLetter) -> Void

    var body: some View {
        let there = position.area != .continuing
        LetterRail(
            letters: state.letters,
            current: position.index.flatMap(state.letter),
            entered: position.area == .letters,
            height: LibraryLayout.railHeight,
            focus: focus,
            place: { .letter($0) },
            onFocus: onFocus,
            select: select
        )
        .opacity(there ? 1 : 0)
        .disabled(!there)
        .animation(.easeOut(duration: 0.2), value: there)
    }
}

/** Brings the rows to rest with a heading, or a row of titles, at the top. */
struct RowSnap: ScrollTargetBehavior {
    /** Where the heading of the titles is. */
    let titlesAt: CGFloat

    func updateTarget(_ target: inout ScrollTarget, context: TargetContext) {
        target.rect.origin.y = rest(near: target.rect.origin.y)
    }

    /** The place to rest nearest to `y`. */
    func rest(near y: CGFloat) -> CGFloat {
        let second = titlesAt + LibraryLayout.headingBlock + LibraryLayout.rowPitch - LibraryLayout.rowTop
        let row = max(0, ((y - second) / LibraryLayout.rowPitch).rounded())
        return [0, titlesAt, second + row * LibraryLayout.rowPitch].min { abs($0 - y) < abs($1 - y) }!
    }
}
