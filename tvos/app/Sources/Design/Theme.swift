// SPDX-License-Identifier: LGPL-3.0-or-later
import CoreText
import SwiftUI

/**
 * The site's look on a television. The colours are the dark values of src/ui/tokens.css under their own names (the app
 * is always dark), and js/theme.test.ts holds the two together: keep each on one line, as written here.
 */
enum Theme {
    static let night = Color(hex: 0x0a1330)
    static let nightDeep = Color(hex: 0x070e26)
    static let deep = Color(hex: 0x101c46)
    static let deep2 = Color(hex: 0x18265a)
    static let rim = Color(hex: 0x24356f)
    static let rimStrong = Color(hex: 0x3a4f96)
    static let ice = Color(hex: 0xedf1ff)
    static let mist = Color(hex: 0x9eaad6)
    static let laser = Color(hex: 0x5b8cff)
    static let laserStrong = Color(hex: 0x7ba3ff)
    static let onLaser = Color(hex: 0x06102e)
    static let violet = Color(hex: 0x9b7bff)
    static let cyan = Color(hex: 0x5ee0ff)
    static let amber = Color(hex: 0xffc861)
    static let red = Color(hex: 0xff8f8f)
    static let green = Color(hex: 0x6fdc9a)
    static let veil = Color(hex: 0x0a1330, opacity: 0.94)
    static let hover = Color(hex: 0x1f2f6b)
    static let placeholder = Color(hex: 0x6f7cab)
    static let errorBg = Color(hex: 0x3a1530)
    static let errorRim = Color(hex: 0x7a2a4a)
    static let selected = Color(hex: 0x172a6e)
    static let noticeBg = Color(hex: 0x12225c)
    static let heroGlow = Color(hex: 0x14245e)
    static let hairline = Color(hex: 0xedf1ff, opacity: 0.06)
    static let hairlineStrong = Color(hex: 0xedf1ff, opacity: 0.2)
    static let track = Color(hex: 0xedf1ff, opacity: 0.16)
    static let glass = Color(hex: 0x070e26, opacity: 0.6)
    static let glassStrong = Color(hex: 0x070e26, opacity: 0.8)
    static let posterFg = Color(hex: 0x7584bd)
    static let badgeBg = Color(hex: 0x5b8cff, opacity: 0.3)
    static let markGood = Color(hex: 0x6fdc9a, opacity: 0.18)
    static let markWarn = Color(hex: 0xffc861, opacity: 0.22)
    static let markBad = Color(hex: 0xff8f8f, opacity: 0.2)
    static let controlRim = Color(hex: 0x24356f)

    /** Type sizes, in the points of a 1920×1080 screen. */
    static let body: CGFloat = 29
    static let heading: CGFloat = 34
    static let title: CGFloat = 46
    static let display: CGFloat = 78

    /** The distance of a screen's content from its left edge. */
    static let margin: CGFloat = 90
    static let cardRadius: CGFloat = 12
    static let cardSize = CGSize(width: 230, height: 345)

    /** Instrument Sans at `size`, at a weight of 400 to 700; Japanese falls to the system's face. */
    static func uiFont(_ size: CGFloat, weight: CGFloat = 400) -> UIFont {
        // the weight axis, 'wght'
        let variation = UIFontDescriptor.AttributeName(rawValue: kCTFontVariationAttribute as String)
        let descriptor = UIFontDescriptor(fontAttributes: [.name: "InstrumentSans-Regular", variation: [0x7767_6874: weight]])
        return UIFont(descriptor: descriptor, size: size)
    }

    static func font(_ size: CGFloat, weight: CGFloat = 400) -> Font {
        Font(uiFont(size, weight: weight))
    }
}

extension Color {
    init(hex: UInt32, opacity: Double = 1) {
        self.init(.sRGB, red: Double(hex >> 16 & 0xff) / 255, green: Double(hex >> 8 & 0xff) / 255, blue: Double(hex & 0xff) / 255, opacity: opacity)
    }
}

/** Whether a name has kana or CJK ideographs: the site's rule (src/ui/name-lang.ts). */
func isJapanese(_ name: String) -> Bool {
    name.unicodeScalars.contains { scalar in
        switch scalar.value {
        case 0x3040...0x30ff, 0x3400...0x4dbf, 0x4e00...0x9fff, 0xf900...0xfaff, 0xff66...0xff9f: true
        default: false
        }
    }
}

extension View {
    /** A name that may be Japanese (`isJapanese`), for wherever a title's or anyone's name is drawn. */
    func japanese(ifIn name: String) -> some View {
        typesettingLanguage(.init(languageCode: .japanese), isEnabled: isJapanese(name))
    }

    /** A name that is Japanese: its Han characters take their Japanese forms. */
    func japanese() -> some View {
        typesettingLanguage(.init(languageCode: .japanese))
    }
}

/** What every screen stands on: the site's navy, lit from the top left. */
struct Backdrop: View {
    var body: some View {
        ZStack {
            Theme.night
            EllipticalGradient(stops: [.init(color: Theme.heroGlow, location: 0), .init(color: Theme.heroGlow.opacity(0), location: 0.6)])
                .frame(width: 2800, height: 1400)
                .position(x: 384, y: -108)
        }
        .ignoresSafeArea()
    }
}

/** The name, where it stands at the top of a screen. */
struct Wordmark: View {
    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(verbatim: "Seikō").font(Theme.font(Theme.heading, weight: 700)).foregroundStyle(Theme.ice)
            Text(verbatim: "青光").font(Theme.font(Theme.body)).foregroundStyle(Theme.mist).japanese()
        }
    }
}
