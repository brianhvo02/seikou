// SPDX-License-Identifier: LGPL-3.0-or-later
// Whether the system grants a stretch of address space that faults on access, with a readable start: what a native
// interpreter needs after its block of memory so that no 32-bit offset from the block's start can reach anything else.
import Darwin
import Foundation

func reserveProbe(_ say: (String) -> Void) {
    let mib = 1 << 20, gib = 1 << 30
    say("available memory \(os_proc_available_memory() / mib) MB, physical \(ProcessInfo.processInfo.physicalMemory / UInt64(mib)) MB")
    for size in [4 * gib + 65536, 8 * gib + 65536, 16 * gib, 36 * gib, 64 * gib] {
        let label = String(format: "%.1f GiB", Double(size) / Double(gib))
        guard let p = mmap(nil, size, PROT_NONE, MAP_PRIVATE | MAP_ANON, -1, 0), p != MAP_FAILED else {
            say("reserve \(label): refused, errno \(errno) \(String(cString: strerror(errno)))")
            continue
        }
        // the block: readable and writable at the start, grown in steps as a heap would be
        var opened = 0
        var note = ""
        for step in [32 * mib, 128 * mib, 256 * mib] {
            if mprotect(p, step, PROT_READ | PROT_WRITE) != 0 { note = ", opening \(step / mib) MB failed errno \(errno)"; break }
            opened = step
        }
        if opened > 0 {
            let bytes = p.assumingMemoryBound(to: UInt8.self)
            bytes[0] = 1
            bytes[opened - 1] = 2
            note += bytes[0] + bytes[opened - 1] == 3 ? ", first and last byte written" : ", write lost"
        }
        say("reserve \(label): granted, \(opened / mib) MB opened\(note)")
        munmap(p, size)
    }
    say("reserve done")
}
