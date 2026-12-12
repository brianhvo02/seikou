// SPDX-License-Identifier: LGPL-3.0-or-later
// A throwaway step: the engine's subtitle and menu planes over the video (each a layer whose picture is replaced when
// the engine hands on a changed rectangle), and the remote's buttons queued for the engine.
import SwiftUI
import UIKit

final class Overlay {
    static let planes = [Overlay(), Overlay()] // subtitles, then the menu above them
    let layer = CALayer()
    private var pixels = [UInt8]()
    private var width = 0, height = 0
    private(set) var updates = 0

    init() { layer.contentsGravity = .resize; layer.actions = ["contents": NSNull()] }

    /** A changed rectangle of the plane, as RGBA with straight alpha. */
    func update(_ rgba: UnsafePointer<UInt8>, x: Int, y: Int, w: Int, h: Int, planeW: Int, planeH: Int) {
        if planeW != width || planeH != height { width = planeW; height = planeH; pixels = [UInt8](repeating: 0, count: planeW * planeH * 4) }
        guard x >= 0, y >= 0, w > 0, h > 0, x + w <= width, y + h <= height else { return }
        pixels.withUnsafeMutableBytes { dst in
            for row in 0..<h { memcpy(dst.baseAddress! + ((y + row) * width + x) * 4, rgba + row * w * 4, w * 4) }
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
    func push(_ k: String) { lock.lock(); queue.append(k); lock.unlock() }
    func take() -> String { lock.lock(); defer { queue.removeAll(); lock.unlock() }; return queue.joined(separator: ",") }
}
