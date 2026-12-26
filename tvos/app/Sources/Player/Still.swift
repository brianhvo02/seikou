// SPDX-License-Identifier: LGPL-3.0-or-later
// The still picture a disc's Java puts behind its menu. The script decides which one shows, where, and when it goes; here
// a file is decoded, its picture kept under a number, and one of them put on a layer under the video's.
import Foundation
import ImageIO
import QuartzCore
import UniformTypeIdentifiers

/** The part `rect` (0 to 1) of `screen`. */
func part(_ rect: CGRect, of screen: CGRect) -> CGRect {
    CGRect(x: screen.minX + rect.minX * screen.width, y: screen.minY + rect.minY * screen.height, width: rect.width * screen.width, height: rect.height * screen.height)
}

/** Layers change on the main thread: at once when this is it, else after what was asked of it before. */
func onMain(_ change: @escaping () -> Void) {
    if Thread.isMainThread { change() } else { DispatchQueue.main.async(execute: change) }
}

/** The still a disc's Java puts behind its menu: the pictures the script has had decoded, by number, and the layer one of them is shown on, under the video's. */
final class StillOut {
    static let shared = StillOut()
    let layer = CALayer()

    /** The files whose headers the engine reads a size from. */
    private static let types = [UTType.png, .jpeg, .gif].map(\.identifier)
    /** The most pixels of a picture, as for those Java loads itself (Jpeg.swift). */
    private static let maxPixels = 4096 * 4096

    private static let whole = CGRect(x: 0, y: 0, width: 1, height: 1)

    private let lock = NSLock()
    private var pictures: [Int: CGImage] = [:]
    private var last = 0
    // on the main thread only
    private var rect = StillOut.whole
    private var screen = CGRect.zero

    init() {
        // it may be made on the script's thread, which commits no changes of its own
        CATransaction.begin()
        layer.contentsGravity = .resize
        layer.actions = ["contents": NSNull()]
        CATransaction.commit()
    }

    /** How many pictures are kept. */
    var kept: Int { lock.withLock { pictures.count } }

    /**
     * Decodes a PNG, JPEG or GIF file and keeps its picture, turned as its EXIF orientation says; nil when it is none of
     * them, cannot be decoded or is over 4096×4096. On any thread.
     */
    func decode(_ file: Data) -> (id: Int, width: Int, height: Int)? {
        guard let source = CGImageSourceCreateWithData(file as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
              let type = CGImageSourceGetType(source) as String?, Self.types.contains(type),
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let w = properties[kCGImagePropertyPixelWidth] as? Int, let h = properties[kCGImagePropertyPixelHeight] as? Int,
              w > 0, h > 0, w <= Self.maxPixels / h,
              // a "thumbnail" as large as the picture is the whole of it, turned, and decoded here: a failure as it is
              // drawn would go unseen
              let turned = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                  kCGImageSourceCreateThumbnailFromImageAlways: true,
                  kCGImageSourceCreateThumbnailWithTransform: true,
                  kCGImageSourceShouldCacheImmediately: true,
                  kCGImageSourceThumbnailMaxPixelSize: max(w, h),
              ] as CFDictionary) else { return nil }
        // it squeezes a file whose dots an inch say that its pixels are not square, which the site shows as they are
        let squeezed = properties[kCGImagePropertyOrientation] as? Int ?? 1 == 1 && (turned.width != w || turned.height != h)
        guard let picture = squeezed ? CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary) : turned else { return nil }
        let id = lock.withLock {
            last += 1
            pictures[last] = picture
            return last
        }
        return (id, picture.width, picture.height)
    }

    /** Forgets the kept picture `id`. While it is shown the layer still has it. */
    func free(_ id: Int) { lock.withLock { pictures[id] = nil } }

    /** Shows the kept picture `id` in `rect` of the screen rectangle (0 to 1); nothing for an id not kept. */
    func show(_ id: Int, in rect: CGRect) {
        guard let picture = lock.withLock({ pictures[id] }) else { return }
        change { me in
            me.rect = rect
            me.layer.contents = picture
        }
    }

    /** Takes the picture off the layer. */
    func hide() { change { $0.layer.contents = nil } }

    /** Forgets every picture and hides the layer: a new script starts with nothing. */
    func reset() {
        lock.withLock { pictures = [:] }
        change { me in
            me.rect = Self.whole
            me.layer.contents = nil
        }
    }

    /** The 16:9 screen rectangle of the player's view. On the main thread, at each layout. */
    func place(in screen: CGRect) { change { $0.screen = screen } }

    /** Changes the layer, and puts it in its part of the screen, without an animation. */
    private func change(_ what: @escaping (StillOut) -> Void) {
        onMain { [self] in
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            what(self)
            layer.frame = part(rect, of: screen)
            CATransaction.commit()
        }
    }
}
