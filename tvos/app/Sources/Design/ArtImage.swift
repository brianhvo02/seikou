// SPDX-License-Identifier: LGPL-3.0-or-later
import SwiftUI

/**
 * A picture of a state, filling whatever frame it is given. While it is not there (none, on its way, or not to be had)
 * the name stands in its place. It is asked for again each time the view comes on screen.
 */
struct ArtImage: View {
    let art: Art?
    let name: String
    var nameJa: String? = nil
    var large = false

    @Environment(\.artCache) private var cache
    @State private var fetched: (id: String, image: UIImage)?

    var body: some View {
        Theme.deep
            .overlay {
                if let image {
                    Image(uiImage: image).resizable().scaledToFill()
                } else {
                    placeholder
                }
            }
            .clipped()
            // a lazy grid keeps the state of the cards that left the screen: the picture is the cache's to keep
            .onDisappear { fetched = nil }
            .task(id: art?.id) {
                guard let art, let cache, let image = await cache.image(art.id, large: large) else { return }
                fetched = (art.id, image)
            }
    }

    private var image: UIImage? {
        guard let art else { return nil }
        if let fetched, fetched.id == art.id { return fetched.image }
        return cache?.held(art.id, large: large)
    }

    private var placeholder: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(verbatim: name).font(Theme.font(Theme.body, weight: 600)).foregroundStyle(Theme.ice).japanese(ifIn: name)
            if let nameJa {
                Text(verbatim: nameJa).font(Theme.font(Theme.body)).foregroundStyle(Theme.mist).japanese()
            }
        }
        .padding(18)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomLeading)
    }
}

/** A poster in a row or the grid. */
struct PosterCard: View {
    let art: Art?
    let name: String
    let nameJa: String?

    var body: some View {
        ArtImage(art: art, name: name, nameJa: nameJa)
            .frame(width: Theme.cardSize.width, height: Theme.cardSize.height)
            .clipShape(RoundedRectangle(cornerRadius: Theme.cardRadius))
            .accessibilityElement()
            .accessibilityLabel(name)
    }
}
