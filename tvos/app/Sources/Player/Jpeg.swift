// SPDX-License-Identifier: LGPL-3.0-or-later
// The JPEG files a disc's Java loads as images, decoded by the system: a browser's own decoder does it on the site, and
// JavaScriptCore has none.
import Foundation
import ImageIO
import JavaScriptCore
import UniformTypeIdentifiers

enum Jpeg {
    /** `rgba` holds the pixels in sRGB, four bytes each, rows from the top with nothing between them; alpha is 255. */
    struct Picture {
        let width: Int
        let height: Int
        let rgba: Data
    }

    /** The most pixels Java is given of a picture (`MAX_PIXELS` in packages/bdj/src/jvm/natives/jpeg.ts). */
    private static let maxPixels = 4096 * 4096

    /**
     * The picture in `file`, or nil when it is no JPEG, cannot be decoded or is too large. It is turned as the file's
     * EXIF orientation says, as createImageBitmap turns it on the site.
     */
    static func decode(_ file: Data) -> Picture? {
        guard let source = CGImageSourceCreateWithData(file as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
              CGImageSourceGetType(source) as String? == UTType.jpeg.identifier,
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let w = properties[kCGImagePropertyPixelWidth] as? Int, let h = properties[kCGImagePropertyPixelHeight] as? Int,
              w > 0, h > 0, w <= maxPixels / h,
              // decoded here and not as it is drawn, where a failure would go unseen
              let image = CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary),
              let space = CGColorSpace(name: CGColorSpace.sRGB) else { return nil }
        let orientation = properties[kCGImagePropertyOrientation] as? Int ?? 1
        let (width, height) = (5...8).contains(orientation) ? (h, w) : (w, h)
        var rgba = Data(count: width * height * 4)
        let drawn = rgba.withUnsafeMutableBytes { pixels -> Bool in
            guard let ctx = CGContext(data: pixels.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4, space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return false }
            ctx.setBlendMode(.copy)
            ctx.interpolationQuality = .none
            ctx.concatenate(turn(orientation, CGFloat(w), CGFloat(h)))
            ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
            return true
        }
        return drawn ? Picture(width: width, height: height, rgba: rgba) : nil
    }

    /** What puts a stored picture of `w` by `h` the way round EXIF's `orientation` says, in CoreGraphics' rows from the bottom. */
    private static func turn(_ orientation: Int, _ w: CGFloat, _ h: CGFloat) -> CGAffineTransform {
        switch orientation {
        case 2: return CGAffineTransform(a: -1, b: 0, c: 0, d: 1, tx: w, ty: 0)
        case 3: return CGAffineTransform(a: -1, b: 0, c: 0, d: -1, tx: w, ty: h)
        case 4: return CGAffineTransform(a: 1, b: 0, c: 0, d: -1, tx: 0, ty: h)
        case 5: return CGAffineTransform(a: 0, b: -1, c: -1, d: 0, tx: h, ty: w)
        case 6: return CGAffineTransform(a: 0, b: -1, c: 1, d: 0, tx: 0, ty: w)
        case 7: return CGAffineTransform(a: 0, b: 1, c: 1, d: 0, tx: 0, ty: 0)
        case 8: return CGAffineTransform(a: 0, b: 1, c: -1, d: 0, tx: h, ty: 0)
        default: return .identity
        }
    }

    /** `jpegDecode(bytes)`: the picture as [width, height, pixels], the pixels a Uint8Array over the app's memory; null when there is none. */
    static func install(_ ctx: JSContext) {
        let decode: @convention(block) (JSValue) -> Any = { file in
            guard let b = typedArrayBytes(file), let p = Jpeg.decode(Data(b)), let pixels = uint8Array(p.rgba, in: JSContext.current()!) else { return NSNull() }
            return [p.width, p.height, pixels]
        }
        ctx.setObject(decode, forKeyedSubscript: "jpegDecode" as NSString)
    }
}
