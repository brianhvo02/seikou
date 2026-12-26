// SPDX-License-Identifier: LGPL-3.0-or-later
import Foundation
import XCTest

/** One access unit of the file `tools/interlaced-units.ts` writes, which `INTERLACED_UNITS` names. */
struct InterlacedUnit {
    let data: [UInt8]
    let us: Double
    let key: Bool

    /** Every unit of the file, in decode order. The test is skipped without one. */
    static func all() throws -> [InterlacedUnit] {
        guard let path = ProcessInfo.processInfo.environment["INTERLACED_UNITS"] else {
            throw XCTSkip("INTERLACED_UNITS names no file (tvos/tools/interlaced-units.ts writes one)")
        }
        let bytes = [UInt8](try Data(contentsOf: URL(fileURLWithPath: path)))
        var out: [InterlacedUnit] = [], at = 0
        while at + 13 <= bytes.count {
            let length = bytes[at..<at + 4].reduce(0) { $0 << 8 | Int($1) }
            let us = Double(bitPattern: bytes[at + 4..<at + 12].reduce(UInt64(0)) { $0 << 8 | UInt64($1) })
            let from = at + 13
            guard from + length <= bytes.count else { break }
            out.append(InterlacedUnit(data: Array(bytes[from..<from + length]), us: us, key: bytes[at + 12] == 1))
            at = from + length
        }
        return out
    }
}
