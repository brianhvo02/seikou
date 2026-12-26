// SPDX-License-Identifier: LGPL-3.0-or-later
import SwiftUI

/** What `ViewState.preflight` holds. */
struct SheetState {
    let under: ViewState
    let heading: String
    let sub: String
    let choices: [PreflightChoice]
    let focus: String?
    let quality: [PreflightQuality]
    let status: PreflightStatus
    let busy: String?
    let message: String?

    init?(_ state: ViewState) {
        guard case let .preflight(under, heading, sub, choices, focus, quality, status, busy, message) = state else { return nil }
        (self.under, self.heading, self.sub, self.choices) = (under, heading, sub, choices)
        (self.focus, self.quality, self.status, self.busy, self.message) = (focus, quality, status, busy, message)
    }

    /** Everything that can be in focus: with nothing to choose, the way back. */
    var places: Set<SheetPlace> {
        let choices: [SheetPlace] = choices.isEmpty ? [.back] : choices.map { .choice($0.key) }
        return Set(choices + quality.filter(\.available).map { .level($0.level) })
    }

    /** What to focus first: the choice the script names, else the first there is. */
    var start: SheetPlace {
        if let focus, choices.contains(where: { $0.key == focus }) { return .choice(focus) }
        return choices.first.map { .choice($0.key) } ?? .back
    }
}

/** Everything of the sheet that can be in focus. */
enum SheetPlace: Hashable {
    case choice(String)
    case level(String)
    case back
}

/**
 * Before something plays: where to start and at what quality, over the screen it was chosen on, dimmed and blurred.
 * Only choosing something sends an action, and Menu sends `back`.
 */
struct PreflightSheet: View {
    let state: SheetState
    let send: (Action) -> Void
    /** Told of each thing that comes into focus. */
    var onFocus: (SheetPlace?) -> Void = { _ in }

    @FocusState private var focus: SheetPlace?
    /** What was last in focus. */
    @State private var last: SheetPlace?
    @State private var placing: Task<Void, Never>?
    @State private var there = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    /** What of a state may move the focus. */
    private struct Follow: Equatable {
        let start: SheetPlace
        let places: Set<SheetPlace>
    }

    var body: some View {
        ZStack {
            // the blurred picture is thin at its edges
            Theme.nightDeep
            Group {
                if let title = TitleState(state.under) {
                    TitleView(state: title, send: { _ in })
                } else if let library = LibraryState(state.under) {
                    LibraryView(state: library, inFront: false) { _ in }
                } else {
                    Backdrop()
                }
            }
            .disabled(true)
            .accessibilityHidden(true)
            // as one picture: each piece blurred by itself keeps its edges
            .compositingGroup()
            .blur(radius: 14)
            Theme.nightDeep.opacity(there ? 0.82 : 0)
            sheet.opacity(there ? 1 : 0)
        }
        // the whole screen, whatever the television leaves at its edges: a screen is always this many points
        .frame(width: LibraryLayout.screen.width, height: LibraryLayout.screen.height)
        .ignoresSafeArea()
        .onAppear {
            withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) { there = true }
            place(state.start)
        }
        .onChange(of: Follow(start: state.start, places: state.places)) { old, new in
            if old.start != new.start || (last.map { !new.places.contains($0) } ?? true) { place(new.start) }
        }
        .onChange(of: focus) { _, now in
            onFocus(now)
            if let now { last = now }
        }
        .onExitCommand { send(.back) }
        .onDisappear { placing?.cancel() }
    }

    private func place(_ place: SheetPlace) {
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

    private var sheet: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(verbatim: state.heading)
                .font(Theme.font(Theme.title, weight: 700))
                .foregroundStyle(Theme.ice)
                .japanese(ifIn: state.heading)
                .lineLimit(2)
                .accessibilityAddTraits(.isHeader)
            // beside the words, so that nothing moves when a wait begins or ends
            HStack(spacing: 40) {
                Text(verbatim: state.sub)
                    .font(Theme.font(27))
                    .foregroundStyle(Theme.mist)
                    .japanese(ifIn: state.sub)
                    .lineLimit(2)
                Spacer(minLength: 0)
                if let busy = state.busy { BusyLine(text: busy).fixedSize() }
            }
            .frame(minHeight: 40)
            .padding(.top, 6)
            if let message = state.message {
                Text(verbatim: message)
                    .font(Theme.font(Theme.body, weight: 600))
                    .foregroundStyle(Theme.amber)
                    .padding(.top, 28)
            }
            VStack(alignment: .leading, spacing: 14) {
                if state.choices.isEmpty {
                    Button("Back") { send(.back) }
                        .buttonStyle(LightButtonStyle())
                        .focused($focus, equals: .back)
                }
                ForEach(state.choices, id: \.key) { choice in
                    Button { send(choice.action) } label: { ChoiceLabel(choice: choice) }
                        .buttonStyle(ChoiceStyle())
                        .focused($focus, equals: .choice(choice.key))
                        .accessibilityLabel(spoken([choice.label, choice.detail]))
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .focusSection()
            .padding(.top, 36)
            .opacity(state.status == .opening ? 0.55 : 1)
            if !state.quality.isEmpty { quality.padding(.top, 40).opacity(state.status == .opening ? 0.55 : 1) }
        }
        .padding(.top, 54)
        .padding(.horizontal, 60)
        .padding(.bottom, 50)
        .frame(width: 1160, alignment: .leading)
        .background(Theme.deep, in: RoundedRectangle(cornerRadius: 26))
        .overlay { RoundedRectangle(cornerRadius: 26).strokeBorder(Theme.rim, lineWidth: 2) }
    }

    private var quality: some View {
        HStack(alignment: .top, spacing: 0) {
            Text("Quality")
                .font(Theme.font(26))
                .foregroundStyle(Theme.mist)
                .padding(.vertical, 11)
                .frame(width: 200, alignment: .leading)
                .accessibilityAddTraits(.isHeader)
            VStack(spacing: 4) {
                ForEach(state.quality, id: \.level) { row in
                    Button { send(.level(level: row.level)) } label: { QualityLabel(row: row) }
                        .buttonStyle(QualityStyle(shown: row.shown))
                        .focused($focus, equals: .level(row.level))
                        .disabled(!row.available)
                        .accessibilityLabel(spoken([row.label, row.detail]))
                        .accessibilityAddTraits(row.shown ? .isSelected : [])
                }
            }
            .focusSection()
        }
    }
}

/** What is waited for, with the system's sign that something is going on. */
struct BusyLine: View {
    let text: String

    var body: some View {
        HStack(spacing: 18) {
            ProgressView().scaleEffect(0.6).frame(width: 36, height: 36)
            Text(verbatim: text).font(Theme.font(27)).foregroundStyle(Theme.mist)
        }
        .accessibilityElement(children: .combine)
    }
}

private struct ChoiceLabel: View {
    let choice: PreflightChoice
    @Environment(\.isFocused) private var focused

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 28) {
            Text(verbatim: choice.label).font(Theme.font(31, weight: 600)).lineLimit(1).fixedSize()
            Spacer(minLength: 0)
            if let detail = choice.detail {
                Text(verbatim: detail)
                    .font(Theme.font(25))
                    .foregroundStyle(focused ? Theme.rim : Theme.mist)
                    .japanese(ifIn: detail)
                    .lineLimit(2)
                    .multilineTextAlignment(.trailing)
            }
        }
    }
}

private struct ChoiceStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View { Face(label: configuration.label) }

    private struct Face: View {
        let label: ButtonStyleConfiguration.Label
        @Environment(\.isFocused) private var focused

        var body: some View {
            label
                .foregroundStyle(focused ? Theme.onLaser : Theme.ice)
                .padding(.horizontal, 30)
                .padding(.vertical, 22)
                .background(focused ? Theme.ice : Theme.ice.opacity(0.08), in: RoundedRectangle(cornerRadius: 16))
                .modifier(FocusLight(focused: focused, cornerRadius: 16, lift: 1.03))
        }
    }
}

private struct QualityLabel: View {
    let row: PreflightQuality
    @Environment(\.isFocused) private var focused

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 16) {
            Image(systemName: "checkmark").font(.system(size: 22, weight: .bold)).opacity(row.shown ? 1 : 0)
            Text(verbatim: row.label).font(Theme.font(28, weight: row.shown ? 600 : 400))
            Spacer(minLength: 24)
            Text(verbatim: row.detail).font(Theme.font(25)).foregroundStyle(focused ? Theme.rim : Theme.mist)
        }
        .lineLimit(1)
    }
}

private struct QualityStyle: ButtonStyle {
    let shown: Bool

    func makeBody(configuration: Configuration) -> some View { Face(label: configuration.label, shown: shown) }

    private struct Face: View {
        let label: ButtonStyleConfiguration.Label
        let shown: Bool
        @Environment(\.isFocused) private var focused
        @Environment(\.isEnabled) private var enabled

        var body: some View {
            label
                .foregroundStyle(focused ? Theme.onLaser : shown ? Theme.ice : Theme.mist)
                .padding(.horizontal, 20)
                .padding(.vertical, 9)
                .background(focused ? Theme.ice : .clear, in: RoundedRectangle(cornerRadius: 12))
                .opacity(enabled ? 1 : 0.6)
                .modifier(FocusLight(focused: focused, cornerRadius: 12, lift: 1.02))
        }
    }
}
