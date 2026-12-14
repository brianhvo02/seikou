// The pixel loops of BD-J's drawing (js/bdj-pixels.ts and the graphics plane's copy), run here: without a JIT the
// script took most of a second over a menu's fade. They compute what libbluray's BDGraphicsBase does.
//
// Derived from libbluray, src/libbluray/bdj/java/java/awt/BDGraphicsBase.java.
// Copyright (C) 2012  libbluray
// Copyright (C) 2012-2019  Petri Hintukainen <phintuka@users.sourceforge.net>
// Modified for Seikou (2026).
//
// SPDX-License-Identifier: LGPL-2.1-or-later
import Foundation

enum Pixels {
    static let clear = 1, src = 2, srcOver = 3

    /** BDGraphicsBase.applyComposite: the alpha scaled by the extra alpha in float, truncated as Java's f2i. */
    @inline(__always) static func composite(_ rgb: UInt32, _ extra: Float) -> UInt32 {
        let a = Float(rgb >> 24) * extra
        let i: UInt32 = a.isNaN ? 0 : a >= 2147483647 ? 0x7fffffff : UInt32(bitPattern: Int32(a.rounded(.towardZero)))
        return (i << 24) | (rgb & 0x00ff_ffff)
    }

    /** BDGraphicsBase.alphaBlend (integer division of positive values, as Java's). */
    @inline(__always) static func blend(_ dest: UInt32, _ src: UInt32) -> UInt32 {
        var As = Int(src >> 24)
        if As == 0 { return dest }
        if As == 255 { return src }
        var Ad = Int(dest >> 24)
        if Ad == 0 { return src }
        var R = Int((src >> 16) & 255) * As * 255
        var G = Int((src >> 8) & 255) * As * 255
        var B = Int(src & 255) * As * 255
        Ad = Ad * (255 - As)
        As = As * 255 + Ad
        R = min(255, (R + Int((dest >> 16) & 255) * Ad) / As)
        G = min(255, (G + Int((dest >> 8) & 255) * Ad) / As)
        B = min(255, (B + Int(dest & 255) * Ad) / As)
        Ad = min(255, As / 255)
        return UInt32(Ad) << 24 | UInt32(R) << 16 | UInt32(G) << 8 | UInt32(B)
    }

    /** One colour along a span: rule 0 XORs `rgb` in, CLEAR clears, SRC fills, SRC_OVER blends. */
    static func spanColor(_ d: UnsafeMutablePointer<UInt32>, _ length: Int, _ rgb: UInt32, _ rule: Int) {
        switch rule {
        case 0: for i in 0..<length { d[i] ^= rgb }
        case clear: for i in 0..<length { d[i] = 0 }
        case src: for i in 0..<length { d[i] = rgb }
        case srcOver: for i in 0..<length { d[i] = blend(d[i], rgb) }
        default: break
        }
    }

    /** Pixels along a span, mirrored with `flip`: rule 0 XORs (with `xor`), else CLEAR, SRC or SRC_OVER after the extra alpha. */
    static func spanPixels(_ d: UnsafeMutablePointer<UInt32>, _ s: UnsafePointer<UInt32>, _ length: Int, _ rule: Int, _ extra: Float, _ flip: Bool, _ xor: UInt32) {
        for i in 0..<length {
            let o = flip ? length - 1 - i : i
            switch rule {
            case 0: d[o] ^= xor ^ s[i]
            case clear: d[o] = 0
            case src: d[o] = composite(s[i], extra)
            case srcOver: d[o] = blend(d[o], composite(s[i], extra))
            default: return
            }
        }
    }

    /**
     * The graphics plane's draw: rows y0...y1, columns x0...x1 of `argb` (rows `stride` apart, `count` words) into the
     * plane's pixels (1920 a row), stopping at a row past the end as the copy's exception does. Returns the change in
     * the count of pixels with non-zero alpha.
     */
    static func planeDraw(_ px: UnsafeMutablePointer<UInt32>, _ argb: UnsafePointer<UInt32>, _ count: Int, _ stride: Int, _ x0: Int, _ y0: Int, _ x1: Int, _ y1: Int) -> Int {
        let n = x1 - x0 + 1
        var opaque = 0
        for y in y0...y1 {
            let s = y * stride + x0
            if s < 0 || s + n > count { break }
            let src = argb + s, dst = px + y * 1920 + x0
            for i in 0..<n {
                let v = src[i], was = dst[i]
                if (v ^ was) >> 24 != 0 { opaque += (v >> 24 != 0 ? 1 : 0) - (was >> 24 != 0 ? 1 : 0) }
                dst[i] = v
            }
        }
        return opaque
    }
}
