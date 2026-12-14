// SPDX-License-Identifier: LGPL-3.0-or-later
// Undoing a PNG row's filter (the five filter types of the PNG specification, section 9), for the class library's
// PNGImageDecoder.filterRow, which at the start of some BD-J discs was nearly half of Java's work. Original code for
// Seikou, written from the specification: a missing previous row counts as zeros, as the specification says.

enum Png {
    /// Undoes filter `type` on `row[0..<width]` in place, `bpp` bytes per complete pixel; false for an unknown type.
    static func unfilter(_ row: UnsafeMutablePointer<UInt8>, _ prev: UnsafePointer<UInt8>?, _ type: Int, _ width: Int, _ bpp: Int) -> Bool {
        switch type {
        case 0:
            return true
        case 1: // Sub
            if bpp < width { for x in bpp..<width { row[x] &+= row[x - bpp] } }
        case 2: // Up
            guard let p = prev else { return true }
            for x in 0..<width { row[x] &+= p[x] }
        case 3: // Average
            for x in 0..<width {
                let a = x >= bpp ? Int(row[x - bpp]) : 0
                let b = prev.map { Int($0[x]) } ?? 0
                row[x] &+= UInt8((a + b) >> 1)
            }
        case 4: // Paeth
            for x in 0..<width {
                let a = x >= bpp ? Int(row[x - bpp]) : 0
                let b = prev.map { Int($0[x]) } ?? 0
                let c = x >= bpp ? prev.map { Int($0[x - bpp]) } ?? 0 : 0
                let p = a + b - c
                let pa = abs(p - a), pb = abs(p - b), pc = abs(p - c)
                row[x] &+= UInt8(pa <= pb && pa <= pc ? a : pb <= pc ? b : c)
            }
        default:
            return false
        }
        return true
    }
}
