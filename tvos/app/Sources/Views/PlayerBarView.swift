// SPDX-License-Identifier: LGPL-3.0-or-later
import SwiftUI

/** Everything of the bar that can be in focus. */
enum BarPlace: Hashable {
    case timeline
    case chapter
    /** A button, by its key. */
    case button(String)
}

extension PlayerBar {
    /** What of it the focus can go to: nothing that is masked, but always the timeline, where Select plays and pauses. */
    var places: Set<BarPlace> {
        var places = Set(buttons.filter(\.available).map { BarPlace.button($0.key) })
        places.insert(.timeline)
        if let chapter, chapter.usable { places.insert(.chapter) }
        return places
    }
}

extension PlayerBarChapter {
    /** The disc lets the viewer skip at least one way. */
    var usable: Bool { back || forward }
}

/**
 * The bar over what plays: what it is, its chapter, the timeline and the buttons, at the bottom of the screen on a fade
 * that keeps the words readable over any picture. It draws what the script says and decides nothing.
 */
struct PlayerBarView: View {
    let bar: PlayerBar
    let paused: Bool
    let reader: RemoteReader
    let focus: FocusState<BarPlace?>.Binding
    /** Nothing lies over it, so that it can have the focus. */
    let inFront: Bool
    let send: (Action) -> Void

    /** Why something is masked, in the words the script has for it. A television shows it nowhere, so VoiceOver says it. */
    static let masked = "The disc doesn't allow this here"

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            words
            if let chapter = bar.chapter { chapterLine(chapter).padding(.top, 14) }
            timeline.padding(.top, 58)
            buttons.padding(.top, 26)
        }
        .padding(.horizontal, Theme.margin)
        .padding(.bottom, 60)
        .frame(width: LibraryLayout.screen.width, alignment: .leading)
        .background {
            LinearGradient(
                stops: [
                    .init(color: Theme.nightDeep.opacity(0), location: 0), .init(color: Theme.nightDeep.opacity(0.8), location: 0.32),
                    .init(color: Theme.nightDeep.opacity(0.94), location: 1),
                ],
                startPoint: .top, endPoint: .bottom
            )
            .padding(.top, -190)
        }
        .onExitCommand(perform: inFront ? { reader.back() } : nil)
    }

    private var words: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: bar.title)
                .font(Theme.font(Theme.title, weight: 700))
                .foregroundStyle(Theme.ice)
                .japanese(ifIn: bar.title)
            if let line = bar.line {
                Text(verbatim: line)
                    .font(Theme.font(Theme.body))
                    .foregroundStyle(Theme.ice)
                    .japanese(ifIn: line)
            }
        }
        .lineLimit(1)
        .accessibilityElement(children: .combine)
    }

    // MARK: the chapter

    private func chapterLine(_ chapter: PlayerBarChapter) -> some View {
        let focused = focus.wrappedValue == .chapter
        return HStack(spacing: 18) {
            Image(systemName: "chevron.left").opacity(chapter.back ? 1 : 0.35)
            Text(verbatim: chapter.name).japanese(ifIn: chapter.name).lineLimit(1)
            Image(systemName: "chevron.right").opacity(chapter.forward ? 1 : 0.35)
        }
        .font(Theme.font(Theme.body, weight: 600))
        .imageScale(.small)
        .foregroundStyle(focused ? Theme.onLaser : Theme.ice)
        .opacity(chapter.usable ? 1 : 0.45)
        .padding(.horizontal, 20)
        .padding(.vertical, 8)
        .background(focused ? Theme.ice : Theme.ice.opacity(0.08), in: RoundedRectangle(cornerRadius: 12))
        .modifier(FocusLight(focused: focused, cornerRadius: 12, lift: 1.03))
        .accessibilityHidden(true)
        .overlay {
            Pad(reader: reader, swipes: false, open: inFront && chapter.usable, label: chapter.name, value: nil, hint: chapter.usable ? nil : Self.masked, keys: chapterKeys) {
                send(.skipChapter(forward: $0))
            }
            .focused(focus, equals: .chapter)
        }
    }

    /** A chapter is skipped once for each press, and Play/Pause is what it is everywhere. */
    private var chapterKeys: BarPad.Keys {
        BarPad.Keys(
            pressed: { key in
                switch key {
                case .left, .right: send(.skipChapter(forward: key == .right))
                case .select: send(.panel(tab: .chapters))
                case .playPause: send(.key(key: key, phase: .down))
                case .up, .down: break
                }
            },
            released: { if $0 == .playPause { send(.key(key: $0, phase: .up)) } },
            cancelled: { _ in }
        )
    }

    // MARK: the timeline

    private var timeline: some View {
        let focused = focus.wrappedValue == .timeline
        return HStack(spacing: 24) {
            // as wide as the fastest scan, so that the line starts at the same place while the film plays, is paused or scans
            scanSign(forward: true, rate: "×32").hidden().overlay(alignment: .trailing) { sign.fixedSize() }
            // as wide as the length, so that the line does not move as the time grows
            Text(verbatim: bar.length).hidden().overlay(alignment: .leading) { Text(verbatim: bar.time).fixedSize() }
            // as one picture, or what lies under the marker shows through it
            TimelineTrack(bar: bar, reader: reader).compositingGroup().opacity(bar.canSeek ? 1 : 0.45)
            Text(verbatim: bar.length).foregroundStyle(Theme.mist)
        }
        .font(Theme.font(Theme.body, weight: 600).monospacedDigit())
        .foregroundStyle(Theme.ice)
        .lineLimit(1)
        .frame(height: 64)
        .padding(.horizontal, 24)
        .background(focused ? Theme.night : Theme.ice.opacity(0.08), in: RoundedRectangle(cornerRadius: 16))
        // as wide as the screen's content, it would reach into the margins if it grew
        .modifier(FocusLight(focused: focused, cornerRadius: 16, lift: 1))
        .accessibilityHidden(true)
        .overlay {
            Pad(reader: reader, swipes: true, open: inFront, label: "Timeline", value: spokenTime(bar, paused: paused), hint: bar.canSeek ? nil : Self.masked, keys: timelineKeys) {
                let key = $0 ? ActionKey.right : .left
                reader.pressed(key)
                reader.released(key)
            }
            .focused(focus, equals: .timeline)
        }
    }

    private var timelineKeys: BarPad.Keys { BarPad.Keys(pressed: reader.pressed, released: reader.released, cancelled: reader.cancelled) }

    /** What the film does when it does not play on as usual. */
    @ViewBuilder private var sign: some View {
        if let scan = bar.scan {
            scanSign(forward: scan.forward, rate: scan.rate).foregroundStyle(Theme.laserStrong)
        } else if paused {
            Image(systemName: "pause.fill")
        }
    }

    private func scanSign(forward: Bool, rate: String) -> some View {
        HStack(spacing: 10) {
            Image(systemName: forward ? "forward.fill" : "backward.fill")
            Text(verbatim: rate)
        }
    }

    // MARK: the buttons

    private var buttons: some View {
        HStack(spacing: 18) {
            ForEach(bar.buttons, id: \.key) { button in
                Button(button.label) { send(button.action) }
                    .buttonStyle(BarButtonStyle(dimmed: !button.available))
                    .focused(focus, equals: .button(button.key))
                    // out of reach also while a key is down, whose press would end if the focus came here
                    .disabled(!button.available || !inFront || reader.keepsFocus)
                    .accessibilityHint(button.available ? "" : Self.masked)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .focusSection()
        .playPauseKey(send)
    }

    /** `BarPad` in the bar. */
    private struct Pad: UIViewRepresentable {
        let reader: RemoteReader
        let swipes: Bool
        let open: Bool
        let label: String
        let value: String?
        let hint: String?
        let keys: BarPad.Keys
        let adjust: (Bool) -> Void

        func makeUIView(context: Context) -> BarPad { BarPad(reader: reader, swipes: swipes) }

        func updateUIView(_ pad: BarPad, context: Context) {
            (pad.open, pad.keys, pad.adjust) = (open, keys, adjust)
            (pad.accessibilityLabel, pad.accessibilityValue, pad.accessibilityHint) = (label, value, hint)
        }
    }
}

/** The film as a line: what has played, where its chapters start, and the marker with what it stands on. */
struct TimelineTrack: View {
    let bar: PlayerBar
    let reader: RemoteReader

    /** Where a time is along the line, from 0 to 1. A film whose length is not known yet is all at the start. */
    static func share(_ timeUs: Double, of durationUs: Double) -> Double {
        durationUs > 0 ? min(max(0, timeUs / durationUs), 1) : 0
    }

    /** The thumb's marker, else the script's, which follows it a little later; nil with no scrub. */
    static func marker(_ bar: PlayerBar, _ reader: RemoteReader) -> Double? {
        (reader.marker ?? bar.scrub?.timeUs).map { share($0, of: bar.durationUs) }
    }

    var body: some View {
        let marker = Self.marker(bar, reader)
        GeometryReader { box in
            let (width, middle) = (box.size.width, box.size.height / 2)
            let played = width * Self.share(bar.timeUs, of: bar.durationUs)
            ZStack(alignment: .leading) {
                Capsule().fill(Theme.track)
                Capsule().fill(Theme.laser).frame(width: max(played, 10))
            }
            .frame(height: 10)
            .position(x: width / 2, y: middle)
            ForEach(Array(bar.chapterStarts.enumerated()), id: \.offset) { _, start in
                // the first starts where the line does
                if start > 0 {
                    Theme.mist.frame(width: 3, height: 22).position(x: width * Self.share(start, of: bar.durationUs), y: middle)
                }
            }
            if let marker {
                // where the film is meanwhile
                Theme.ice.frame(width: 5, height: 30).position(x: played, y: middle)
                Circle()
                    .fill(Theme.ice)
                    .strokeBorder(Theme.laserStrong, lineWidth: 5)
                    .frame(width: 34, height: 34)
                    .position(x: width * marker, y: middle)
            } else {
                Circle().fill(Theme.ice).frame(width: 24, height: 24).position(x: played, y: middle)
            }
        }
        .overlay {
            if let marker, let scrub = bar.scrub {
                Over(share: marker) {
                    HStack(spacing: 14) {
                        Text(verbatim: scrub.time).foregroundStyle(Theme.ice)
                        if let chapter = scrub.chapter {
                            Text(verbatim: chapter).foregroundStyle(Theme.mist).japanese(ifIn: chapter)
                        }
                    }
                    .lineLimit(1)
                }
            }
        }
    }

    /** Puts words above a place of the line, and at its ends no further out than the line goes. */
    private struct Over: Layout {
        let share: Double

        func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
            proposal.replacingUnspecifiedDimensions()
        }

        func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
            for words in subviews {
                let size = words.sizeThatFits(ProposedViewSize(width: bounds.width, height: nil))
                let left = min(max(0, bounds.width * share - size.width / 2), max(0, bounds.width - size.width))
                words.place(at: CGPoint(x: bounds.minX + left, y: bounds.minY - 12), anchor: .bottomLeading, proposal: ProposedViewSize(size))
            }
        }
    }
}

extension View {
    /** Has Play/Pause on anything in here be the key it is over the film. */
    func playPauseKey(_ send: @escaping (Action) -> Void) -> some View {
        onPlayPauseCommand {
            send(.key(key: .playPause, phase: .down))
            send(.key(key: .playPause, phase: .up))
        }
    }
}

/** A button of the bar, and of the question over it. It is dim only when the disc masks it, and not while it is out of the focus's reach for a moment. */
struct BarButtonStyle: ButtonStyle {
    let dimmed: Bool

    func makeBody(configuration: Configuration) -> some View { Face(label: configuration.label, dimmed: dimmed) }

    private struct Face: View {
        let label: ButtonStyleConfiguration.Label
        let dimmed: Bool
        @Environment(\.isFocused) private var focused

        var body: some View {
            label
                .font(Theme.font(Theme.body, weight: 600))
                .foregroundStyle(focused ? Theme.onLaser : Theme.ice)
                .lineLimit(1)
                .padding(.horizontal, 32)
                .padding(.vertical, 15)
                .background(focused ? Theme.ice : Theme.ice.opacity(0.12), in: RoundedRectangle(cornerRadius: LightButtonStyle.cornerRadius))
                .opacity(dimmed ? 0.45 : 1)
                .modifier(FocusLight(focused: focused, cornerRadius: LightButtonStyle.cornerRadius, lift: 1.03))
        }
    }
}

/** Sends `hideControls` once 5 s have passed with no key, touch or move of the focus, while the bar may hide. */
@MainActor
final class HideTimer {
    static let wait = 5.0

    private let clock: CycleClock
    private let send: (Action) -> Void
    private var on = false
    private var cancel: (() -> Void)?

    init(clock: CycleClock = RealClock(), send: @escaping (Action) -> Void) {
        (self.clock, self.send) = (clock, send)
    }

    /** `mayHide` is the script's word. With VoiceOver nothing hides: its listener has no other way to know what is there. */
    func update(mayHide: Bool, voiceOver: Bool) {
        let now = mayHide && !voiceOver
        guard now != on else { return }
        on = now
        touched()
    }

    /** The viewer did something: the wait starts again. */
    func touched() {
        cancel?()
        cancel = on ? clock.after(Self.wait) { [weak self] in self?.send(.hideControls) } : nil
    }

    func stop() {
        on = false
        touched()
    }
}

/**
 * The timeline as VoiceOver says it: "12 minutes 41 seconds of 24 minutes, Chapter 4". With a marker up it is the marker's
 * time and chapter. What the film does when it does not play on as usual comes first: "Paused", "Scanning back, ×4".
 */
func spokenTime(_ bar: PlayerBar, paused: Bool = false) -> String {
    let (at, chapter) = bar.scrub.map { ($0.timeUs, $0.chapter) } ?? (bar.timeUs, bar.chapter?.name)
    let words = "\(spoken(at, seconds: true)) of \(spoken(bar.durationUs, seconds: false))"
    let doing = bar.scan.map { "Scanning \($0.forward ? "forward" : "back"), \($0.rate)" } ?? (paused ? "Paused" : nil)
    return [doing, words, chapter].compactMap { $0 }.joined(separator: ", ")
}

/** A time in words. Without `seconds` they are said only of what is shorter than a minute. */
private func spoken(_ timeUs: Double, seconds: Bool) -> String {
    let whole = Int(max(0, timeUs) / 1e6)
    var parts = [(whole / 3600, "hour"), (whole / 60 % 60, "minute")]
    if seconds || whole < 60 { parts.append((whole % 60, "second")) }
    let said = parts.filter { $0.0 > 0 }.map { "\($0.0) \($0.1)\($0.0 == 1 ? "" : "s")" }
    return said.isEmpty ? "0 seconds" : said.joined(separator: " ")
}
