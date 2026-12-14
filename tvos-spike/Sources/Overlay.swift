// SPDX-License-Identifier: LGPL-3.0-or-later
// A throwaway step: the engine's subtitle and menu planes over the video (each a layer whose picture is replaced when
// the engine hands on a changed rectangle), and the remote's buttons queued for the engine.
import SwiftUI
import UIKit

final class Overlay {
    static let planes = [Overlay(), Overlay(), Overlay()] // subtitles, then the menu above them, then BD-J's plane
    let layer = CALayer()
    private var pixels = [UInt8]()
    private var width = 0, height = 0
    private(set) var updates = 0

    init() { layer.contentsGravity = .resize; layer.actions = ["contents": NSNull()] }

    /** A changed rectangle of the plane as the engine keeps it (Y, Cr, Cb, T a pixel, limited range), made RGBA here. */
    /** A changed rectangle of BD-J's plane, already RGBA (straight alpha); the plane is `planeW`×`planeH` of a 1920×1080 picture. */
    func updateRgba(_ src: UnsafePointer<UInt8>, x: Int, y: Int, w: Int, h: Int, planeW: Int, planeH: Int) {
        if width != 1920 || height != 1080 { width = 1920; height = 1080; pixels = [UInt8](repeating: 0, count: 1920 * 1080 * 4) }
        guard x >= 0, y >= 0, w > 0, h > 0, x + w <= width, y + h <= height else { return }
        pixels.withUnsafeMutableBytes { dst in
            let d = dst.bindMemory(to: UInt8.self).baseAddress!
            for row in 0..<h { memcpy(d + ((y + row) * width + x) * 4, src + row * w * 4, w * 4) }
        }
        updates += 1
        guard let provider = CGDataProvider(data: Data(pixels) as CFData),
              let image = CGImage(width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: width * 4, space: CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.last.rawValue), provider: provider, decode: nil, shouldInterpolate: true, intent: .defaultIntent) else { return }
        // a plane smaller than the screen fills it, as the compositor fits it
        let crop = CGRect(x: 0, y: 0, width: Double(planeW) / 1920, height: Double(planeH) / 1080)
        DispatchQueue.main.async { self.layer.contentsRect = crop; self.layer.contents = image }
    }

    /** A changed rectangle straight from BD-J's plane buffer (a 64-byte header, then 1920×1080 little-endian ARGB words). */
    func updateArgb(_ plane: UnsafeRawPointer, x: Int, y: Int, w: Int, h: Int, planeW: Int, planeH: Int) {
        if width != 1920 || height != 1080 { width = 1920; height = 1080; pixels = [UInt8](repeating: 0, count: 1920 * 1080 * 4) }
        guard x >= 0, y >= 0, w > 0, h > 0, x + w <= width, y + h <= height else { return }
        let src = plane.advanced(by: 64)
        pixels.withUnsafeMutableBytes { dst in
            let d = dst.baseAddress!
            for row in 0..<h { let at = ((y + row) * 1920 + x) * 4; memcpy(d + at, src + at, w * 4) }
        }
        updates += 1
        // the words' bytes are B, G, R, A in memory: 32-bit little-endian with alpha first, not premultiplied
        guard let provider = CGDataProvider(data: Data(pixels) as CFData),
              let image = CGImage(width: 1920, height: 1080, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: 1920 * 4, space: CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.first.rawValue | CGBitmapInfo.byteOrder32Little.rawValue), provider: provider, decode: nil, shouldInterpolate: true, intent: .defaultIntent) else { return }
        let crop = CGRect(x: 0, y: 0, width: Double(planeW) / 1920, height: Double(planeH) / 1080)
        DispatchQueue.main.async { self.layer.contentsRect = crop; self.layer.contents = image }
    }

    func hide() { DispatchQueue.main.async { self.layer.contents = nil } }

    func update(_ src: UnsafePointer<UInt8>, x: Int, y: Int, w: Int, h: Int, planeW: Int, planeH: Int, bt601: Bool) {
        if planeW != width || planeH != height { width = planeW; height = planeH; pixels = [UInt8](repeating: 0, count: planeW * planeH * 4) }
        guard x >= 0, y >= 0, w > 0, h > 0, x + w <= width, y + h <= height else { return }
        let ky = 255.0 / 219.0
        let (krv, kgu, kgv, kbu) = bt601 ? (1.596, 0.392, 0.813, 2.017) : (1.793, 0.213, 0.533, 2.112)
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
                    }
                    o[0] = r; o[1] = g; o[2] = b; o[3] = a
                    s += 4; o += 4
                }
            }
        }
        updates += 1
        guard let provider = CGDataProvider(data: Data(pixels) as CFData),
              let image = CGImage(width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: width * 4, space: CGColorSpace(name: CGColorSpace.itur_709) ?? CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.last.rawValue), provider: provider, decode: nil, shouldInterpolate: true, intent: .defaultIntent) else { return }
        DispatchQueue.main.async { self.layer.contents = image }
    }
}

/** The remote's presses, in order, for the script to take each frame. */
final class Keys {
    static let shared = Keys()
    private let lock = NSLock()
    private var queue: [String] = []
    /** Whether a disc menu is showing (set by the script). */
    var menuUp = false
    /** Whether the menu showing is the pop-up menu the viewer opened over the film: back closes that one; any other time back ends the disc. */
    var popupUp = false
    func push(_ k: String) { lock.lock(); queue.append(k); lock.unlock() }
    func take() -> String { lock.lock(); defer { queue.removeAll(); lock.unlock() }; return queue.joined(separator: ",") }
}
