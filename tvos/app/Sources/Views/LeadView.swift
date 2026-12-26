// SPDX-License-Identifier: LGPL-3.0-or-later
import SwiftUI

/** What a screen says of one title: its names, what it is, and where it was left. */
struct LeadWords: View {
    let lead: Lead
    /** In the narrower column of the title's own screen. */
    var inColumn = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(verbatim: lead.name)
                .font(Theme.font(inColumn ? Theme.display : 84, weight: 700))
                .tracking(-2.1)
                .foregroundStyle(Theme.ice)
                .lineLimit(2)
                .minimumScaleFactor(0.6)
                .japanese(ifIn: lead.name)
            if let nameJa = lead.nameJa {
                Text(verbatim: nameJa)
                    .font(Theme.font(Theme.heading))
                    .foregroundStyle(Theme.mist)
                    .japanese()
                    .lineLimit(1)
                    .padding(.top, 10)
            }
            if !lead.facts.isEmpty || !lead.badges.isEmpty {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 22) { facts; badges }
                    VStack(alignment: .leading, spacing: 14) {
                        HStack(spacing: 22) { facts }
                        HStack(spacing: 14) { badges }
                    }
                }
                .font(Theme.font(Theme.body))
                .foregroundStyle(Theme.mist)
                .padding(.top, 24)
            }
            if let left = lead.left {
                Text(verbatim: left.line)
                    .font(Theme.font(Theme.body, weight: 500))
                    .foregroundStyle(Theme.ice)
                    .lineLimit(inColumn ? 2 : 1)
                    .padding(.top, 28)
                if let percent = left.percent {
                    ProgressBar(percent: percent).frame(width: 420).padding(.top, 16)
                }
            }
        }
        .frame(maxWidth: inColumn ? .infinity : 1000, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    private var facts: some View {
        ForEach(lead.facts, id: \.self) { fact in
            Text(verbatim: fact).lineLimit(1)
        }
    }

    private var badges: some View {
        ForEach(lead.badges, id: \.self) { badge in
            Text(verbatim: badge)
                .font(Theme.font(24, weight: 600))
                .foregroundStyle(Theme.ice)
                .padding(.horizontal, 12)
                .padding(.vertical, 3)
                .background(Theme.badgeBg, in: RoundedRectangle(cornerRadius: 6))
                .fixedSize()
        }
    }
}

/** How far into something, as a line. */
struct ProgressBar: View {
    let percent: Double

    var body: some View {
        Capsule()
            .fill(Theme.track)
            .overlay(alignment: .leading) {
                GeometryReader { box in
                    Rectangle().fill(Theme.laser).frame(width: box.size.width * min(max(percent, 0), 100) / 100)
                }
            }
            .clipShape(Capsule())
            .frame(height: 6)
            .accessibilityHidden(true)
    }
}

/**
 * A title's poster as the light behind its words: the picture itself on the right, its colours over the rest, both
 * running out into the night below and to the left. The picture before stays until the next is there.
 */
struct LeadArt: View {
    let art: Art?
    /** How long a picture takes to give way to the next; nil for at once. */
    let fade: Double?
    /** The picture likely to be shown next, fetched ahead. */
    var next: Art? = nil
    /** Without the picture itself: for a screen with words where it would be. */
    var coloursOnly = false

    @Environment(\.artCache) private var cache
    @State private var shown: Shown?

    private struct Shown {
        let id: String
        let image: UIImage
        /** The picture in a few pixels, which drawn large is its colours alone. */
        let colours: UIImage?
    }

    var body: some View {
        ZStack {
            if let shown {
                picture(shown).id(shown.id).transition(.opacity)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityHidden(true)
        .task(id: art?.id) { await load() }
        .task(id: next?.id) { if let next { _ = await cache?.image(next.id, large: true) } }
    }

    private func load() async {
        guard let art, let cache else { return show(nil) }
        guard art.id != shown?.id else { return }
        if cache.held(art.id, large: true) == nil {
            // not for a poster that is only passed on the way to another
            try? await Task.sleep(for: .milliseconds(200))
            if Task.isCancelled { return }
        }
        let held = cache.held(art.id, large: true)
        let image = if let held { held } else { await cache.image(art.id, large: true) }
        if Task.isCancelled { return }
        let next = image.map { Shown(id: art.id, image: $0, colours: $0.preparingThumbnail(of: CGSize(width: 6, height: 9))) }
        // a screen that comes up with its picture in memory comes up with it
        if shown == nil, held != nil { shown = next } else { show(next) }
    }

    private func show(_ next: Shown?) {
        withAnimation(fade.map { .easeInOut(duration: $0) }) { shown = next }
    }

    private func picture(_ shown: Shown) -> some View {
        Color.clear
            .overlay {
                if let colours = shown.colours {
                    Image(uiImage: colours).resizable().interpolation(.high).opacity(0.5)
                }
            }
            .overlay(alignment: .topTrailing) {
                if !coloursOnly { poster(shown) }
            }
            .clipped()
            .mask {
                LinearGradient(stops: [.init(color: .black, location: 0.45), .init(color: .clear, location: 1)], startPoint: .top, endPoint: .bottom)
            }
            .overlay {
                LinearGradient(stops: [.init(color: Theme.night, location: 0.1), .init(color: Theme.night.opacity(0), location: 0.7)], startPoint: .leading, endPoint: .trailing)
                    .mask { LinearGradient(colors: [.black, .black, .clear], startPoint: .top, endPoint: .bottom) }
            }
    }

    private func poster(_ shown: Shown) -> some View {
        Color.clear
            .frame(width: 860)
            .overlay(alignment: .top) {
                // a poster's subject is above its middle, and its title below
                Image(uiImage: shown.image).resizable().scaledToFill().frame(width: 860).offset(y: -90)
            }
            .clipped()
            .mask {
                LinearGradient(stops: [.init(color: .clear, location: 0), .init(color: .black.opacity(0.85), location: 0.55)], startPoint: .leading, endPoint: .trailing)
            }
    }
}
