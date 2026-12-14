// SPDX-License-Identifier: LGPL-3.0-or-later
// Java's java.util.zip.Inflater over the system's zlib: the script's own inflate ran about a second of a menu's PNG
// images on the television without a JIT. Each stream is a z_stream kept by number, as the JDK's native keeps one.
import Foundation

final class Inflaters {
    static let shared = Inflaters()
    private var streams: [Int: UnsafeMutablePointer<z_stream>] = [:]
    private var next = 1

    func create(nowrap: Bool) -> Int {
        let s = UnsafeMutablePointer<z_stream>.allocate(capacity: 1)
        s.initialize(to: z_stream())
        guard inflateInit2_(s, nowrap ? -MAX_WBITS : MAX_WBITS, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size)) == Z_OK else { s.deallocate(); return 0 }
        let id = next; next += 1
        streams[id] = s
        return id
    }

    /**
     * Inflates from `input` into `output`: [written, consumed, flags (1 finished, 2 needs a dictionary), adler] or,
     * for corrupt data, [-1, 0, 0, 0] with zlib's message in `lastError`.
     */
    func inflate(_ id: Int, _ input: UnsafeMutablePointer<UInt8>?, _ inLen: Int, _ output: UnsafeMutablePointer<UInt8>, _ outLen: Int) -> [Int] {
        guard let s = streams[id] else { return [-1, 0, 0, 0] }
        s.pointee.next_in = input; s.pointee.avail_in = uInt(inLen)
        s.pointee.next_out = output; s.pointee.avail_out = uInt(outLen)
        let r = zlib.inflate(s, Z_PARTIAL_FLUSH)
        let written = outLen - Int(s.pointee.avail_out), consumed = inLen - Int(s.pointee.avail_in)
        s.pointee.next_in = nil; s.pointee.next_out = nil
        switch r {
        case Z_STREAM_END: return [written, consumed, 1, Int(s.pointee.adler)]
        case Z_NEED_DICT: return [written, consumed, 2, Int(s.pointee.adler)]
        case Z_OK, Z_BUF_ERROR: return [written, consumed, 0, Int(s.pointee.adler)]
        default:
            lastError = s.pointee.msg.map { String(cString: $0) } ?? "invalid data"
            return [-1, 0, 0, 0]
        }
    }
    private(set) var lastError = ""

    func adler(_ id: Int) -> Int { streams[id].map { Int($0.pointee.adler) } ?? 1 }
    func reset(_ id: Int) { if let s = streams[id] { inflateReset(s) } }
    func end(_ id: Int) { if let s = streams.removeValue(forKey: id) { inflateEnd(s); s.deallocate() } }
}
