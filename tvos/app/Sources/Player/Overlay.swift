// SPDX-License-Identifier: LGPL-3.0-or-later
// The engine's subtitle and menu planes over the video, each a layer whose picture is replaced when the engine hands on
// a changed rectangle.
import UIKit

/**
 The script's tables for an Ultra HD disc's colours over HDR video: a channel's code value to cd/m², BT.2020 to BT.709 in
 linear light, what the brightest channel's light (times `steps`, rounded) multiplies all three by, and the sRGB code of
 light in 0 to 1 times the last index. What the tables mean, and when they apply, is the script's to say.
 */
struct OverlayColours {
    let nits: [Float], matrix: [Float], scale: [Float], steps: Float, encode: [UInt8]

    init?(nits: [Float], matrix: [Float], scale: [Float], steps: Float, encode: [UInt8]) {
        guard nits.count == 256, matrix.count == 9, scale.count > 1, encode.count > 1, steps > 0 else { return nil }
        self.nits = nits; self.matrix = matrix; self.scale = scale; self.steps = steps; self.encode = encode
    }

    /** One pixel's red, green and blue, converted. */
    @inline(__always) func convert(_ r: UInt8, _ g: UInt8, _ b: UInt8) -> (UInt8, UInt8, UInt8) {
        let lr = nits[Int(r)], lg = nits[Int(g)], lb = nits[Int(b)]
        let cr = max(0, matrix[0] * lr + matrix[1] * lg + matrix[2] * lb)
        let cg = max(0, matrix[3] * lr + matrix[4] * lg + matrix[5] * lb)
        let cb = max(0, matrix[6] * lr + matrix[7] * lg + matrix[8] * lb)
        let k = scale[min(scale.count - 1, Int((max(cr, cg, cb) * steps).rounded()))]
        let last = Float(encode.count - 1)
        func out(_ v: Float) -> UInt8 { encode[v >= 1 ? encode.count - 1 : Int((v * last).rounded())] }
        return (out(cr * k), out(cg * k), out(cb * k))
    }
}

final class Overlay {
    /** How the pixels handed over are read: nil as they are. Set and read on the script's thread only. */
    static var colours: OverlayColours?
    static let planes = [Overlay(), Overlay(), Overlay()] // subtitles, then the menu above them, then BD-J's plane
    let layer = CALayer()
    private var pixels = [UInt8]()
    private var width = 0, height = 0
    private(set) var updates = 0

    init() { layer.contentsGravity = .resize; layer.actions = ["contents": NSNull()] }

    /** A changed rectangle straight from BD-J's plane buffer (a 64-byte header, then 1920×1080 little-endian ARGB words). */
    @discardableResult
    func updateArgb(_ plane: UnsafeRawPointer, x: Int, y: Int, w: Int, h: Int, planeW: Int, planeH: Int, brightOver: Int = 0) -> (opaque: Int, bright: Int)? {
        if width != 1920 || height != 1080 { width = 1920; height = 1080; pixels = [UInt8](repeating: 0, count: 1920 * 1080 * 4) }
        guard x >= 0, y >= 0, w > 0, h > 0, x + w <= width, y + h <= height else { return nil }
        let src = plane.advanced(by: 64)
        // converted only when the script asks for the count that goes with it
        let colours = brightOver > 0 ? Overlay.colours : nil
        var opaque = 0, bright = 0
        let over = UInt8(clamping: brightOver)
        pixels.withUnsafeMutableBytes { dst in
            let d = dst.baseAddress!
            guard let colours else {
                for row in 0..<h { let at = ((y + row) * 1920 + x) * 4; memcpy(d + at, src + at, w * 4) }
                return
            }
            var lastWord: UInt32 = 0, r: UInt8 = 0, g: UInt8 = 0, b: UInt8 = 0
            for row in 0..<h {
                let at = ((y + row) * 1920 + x) * 4
                var s = (src + at).assumingMemoryBound(to: UInt8.self)
                var o = (d + at).assumingMemoryBound(to: UInt8.self)
                for _ in 0..<w {
                    // B, G, R, A; a wholly transparent pixel is left as it is
                    if s[3] == 0 { o[0] = s[0]; o[1] = s[1]; o[2] = s[2]; o[3] = 0 } else {
                        opaque += 1
                        if s[0] > over || s[1] > over || s[2] > over { bright += 1 }
                        let word = UInt32(s[0]) | UInt32(s[1]) << 8 | UInt32(s[2]) << 16 | 1 << 24
                        if word != lastWord { lastWord = word; (r, g, b) = colours.convert(s[2], s[1], s[0]) }
                        o[0] = b; o[1] = g; o[2] = r; o[3] = s[3]
                    }
                    s += 4; o += 4
                }
            }
        }
        updates += 1
        // the words' bytes are B, G, R, A in memory: 32-bit little-endian with alpha first, not premultiplied
        guard let provider = CGDataProvider(data: Data(pixels) as CFData),
              let image = CGImage(width: 1920, height: 1080, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: 1920 * 4, space: CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.first.rawValue | CGBitmapInfo.byteOrder32Little.rawValue), provider: provider, decode: nil, shouldInterpolate: true, intent: .defaultIntent) else { return nil }
        let crop = CGRect(x: 0, y: 0, width: Double(planeW) / 1920, height: Double(planeH) / 1080)
        DispatchQueue.main.async { self.layer.contentsRect = crop; self.layer.contents = image }
        return colours != nil ? (opaque, bright) : nil
    }

    func hide() { DispatchQueue.main.async { self.layer.contents = nil } }

    /** A changed rectangle of the plane as the engine keeps it (Y, Cr, Cb, T a pixel, limited range), made RGBA here. */
    func update(_ src: UnsafePointer<UInt8>, x: Int, y: Int, w: Int, h: Int, planeW: Int, planeH: Int, bt601: Bool) {
        if planeW != width || planeH != height { width = planeW; height = planeH; pixels = [UInt8](repeating: 0, count: planeW * planeH * 4) }
        guard x >= 0, y >= 0, w > 0, h > 0, x + w <= width, y + h <= height else { return }
        let ky = 255.0 / 219.0
        // a plane with a matrix of its own (a DVD's) is never an Ultra HD disc's; the others are BT.2020 while converted
        let colours = bt601 ? nil : Overlay.colours
        let (krv, kgu, kgv, kbu) = bt601 ? (1.596, 0.392, 0.813, 2.017) : colours != nil ? (1.6787, 0.1873, 0.6504, 2.1418) : (1.793, 0.213, 0.533, 2.112)
        func c8(_ v: Double) -> UInt8 { v < 0 ? 0 : v > 255 ? 255 : UInt8(v.rounded()) }
        pixels.withUnsafeMutableBytes { dst in
            let d = dst.bindMemory(to: UInt8.self).baseAddress!
            var lastWord: UInt32 = 0, r: UInt8 = 0, g: UInt8 = 0, b: UInt8 = 0, a: UInt8 = 0, first = true
            for row in 0..<h {
                var s = src + row * w * 4
                var o = d + ((y + row) * width + x) * 4
                for _ in 0..<w {
                    let word = UInt32(s[0]) | UInt32(s[1]) << 8 | UInt32(s[2]) << 16 | UInt32(s[3]) << 24
                    if first || word != lastWord {
                        first = false; lastWord = word
                        let yy = ky * (Double(s[0]) - 16), cr = Double(s[1]) - 128, cb = Double(s[2]) - 128
                        r = c8(yy + krv * cr); g = c8(yy - kgu * cb - kgv * cr); b = c8(yy + kbu * cb); a = s[3]
                        if let colours { (r, g, b) = colours.convert(r, g, b) }
                    }
                    o[0] = r; o[1] = g; o[2] = b; o[3] = a
                    s += 4; o += 4
                }
            }
        }
        updates += 1
        guard let provider = CGDataProvider(data: Data(pixels) as CFData),
              let image = CGImage(width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: width * 4, space: CGColorSpace(name: colours != nil ? CGColorSpace.sRGB : CGColorSpace.itur_709) ?? CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.last.rawValue), provider: provider, decode: nil, shouldInterpolate: true, intent: .defaultIntent) else { return }
        DispatchQueue.main.async { self.layer.contents = image }
    }
}
