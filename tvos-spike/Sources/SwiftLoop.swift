// SPDX-License-Identifier: LGPL-3.0-or-later
//
// A prototype, not the JVM: the interpreter's loop alone, in Swift, on the programs `interp-bench.ts micro` times in
// JavaScript, to learn what a Java instruction and a call would cost in a native interpreter before any of the heap
// is moved (docs/superpowers/specs/2026-12-14-bdj-interpreter-speed-design.md, section 6). It runs the same layout
// the TypeScript interpreter uses: a method's code as 32-bit words at the bytecode's pcs with quick forms for
// resolved references, one value array for every frame, a call's arguments becoming the callee's first locals.
//
//   swiftc -O -o /tmp/swift-loop main.swift && /tmp/swift-loop

import Foundation

struct Method {
    let code: UnsafeMutablePointer<Int32>
    let argSlots: Int
    let locals: Int
    let slots: Int
}

struct Frame {
    var method: Int
    var base: Int
    var sp: Int
    var nextPc: Int
}

final class Machine {
    var methods: [Method] = []
    /** Each class's virtual methods, by vtable index. */
    var vtables: [[Int]] = []
    /** Objects: a class id, then the fields. A reference is the index of the class id; 0 is null. */
    let heap = UnsafeMutablePointer<Int64>.allocate(capacity: 1 << 24)
    var heapTop = 1
    let statics = UnsafeMutablePointer<Int64>.allocate(capacity: 64)
    let values = UnsafeMutablePointer<Int64>.allocate(capacity: 1 << 16)
    var frames = [Frame](repeating: Frame(method: 0, base: 0, sp: 0, nextPc: 0), count: 4000)

    func add(_ bytes: [Int32], args: Int, locals: Int, stack: Int) -> Int {
        let p = UnsafeMutablePointer<Int32>.allocate(capacity: bytes.count)
        for (i, b) in bytes.enumerated() { p[i] = b }
        methods.append(Method(code: p, argSlots: args, locals: max(locals, args), slots: max(locals, args) + stack))
        return methods.count - 1
    }

    func new(_ cls: Int, fields: Int) -> Int64 {
        if heapTop + 1 + fields > 1 << 24 { heapTop = 1 } // the prototype has no collector: start over
        let at = heapTop
        heap[at] = Int64(cls)
        for i in 0..<fields { heap[at + 1 + i] = 0 }
        heapTop += 1 + fields
        return Int64(at)
    }

    /** Runs method `m` with `args` until it returns, counting instructions against `budget` as the JVM does. */
    func run(_ m: Int, _ args: [Int64], budget: inout Int) -> Int64 {
        let values = self.values
        let heap = self.heap
        var depth = 0
        var method = methods[m]
        var code = method.code
        var lb = 0
        for (i, a) in args.enumerated() { values[i] = a }
        var sp = method.locals
        var pc = 0
        frames[0] = Frame(method: m, base: 0, sp: sp, nextPc: 0)
        while true {
            budget -= 1
            if budget < 0 { return -1 }
            let op = code[pc]
            switch op {
            case 0x03: values[sp] = 0; sp += 1; pc += 1                       // iconst_0
            case 0x04: values[sp] = 1; sp += 1; pc += 1                       // iconst_1
            case 0x1a, 0x1b, 0x1c, 0x1d:                                      // iload_n
                values[sp] = values[lb + Int(op) - 0x1a]; sp += 1; pc += 1
            case 0x2a, 0x2b, 0x2c, 0x2d:                                      // aload_n
                values[sp] = values[lb + Int(op) - 0x2a]; sp += 1; pc += 1
            case 0x3b, 0x3c, 0x3d, 0x3e:                                      // istore_n
                sp -= 1; values[lb + Int(op) - 0x3b] = values[sp]; pc += 1
            case 0x57: sp -= 1; pc += 1                                       // pop
            case 0x60:                                                        // iadd
                sp -= 1
                values[sp - 1] = Int64(Int32(truncatingIfNeeded: values[sp - 1] &+ values[sp]))
                pc += 1
            case 0x84:                                                        // iinc
                let n = lb + Int(code[pc + 1])
                values[n] = Int64(Int32(truncatingIfNeeded: values[n] &+ Int64(Int8(truncatingIfNeeded: code[pc + 2]))))
                pc += 3
            case 0x9e:                                                        // ifle
                sp -= 1
                pc += values[sp] <= 0 ? Int(Int16(truncatingIfNeeded: (code[pc + 1] << 8) | code[pc + 2])) : 3
            case 0xa7:                                                        // goto
                pc += Int(Int16(truncatingIfNeeded: (code[pc + 1] << 8) | code[pc + 2]))
            case 0xac:                                                        // ireturn
                let v = values[sp - 1]
                if depth == 0 { return v }
                depth -= 1
                let f = frames[depth]
                method = methods[f.method]
                code = method.code
                lb = f.base
                sp = f.sp
                values[sp] = v
                sp += 1
                pc = f.nextPc
            case 0x100:                                                       // quick getfield
                let o = Int(values[sp - 1])
                if o == 0 { fatalError("null") }
                values[sp - 1] = heap[o + 1 + Int(code[pc + 1])]
                pc += 3
            case 0x104:                                                       // quick getstatic
                values[sp] = statics[Int(code[pc + 1])]; sp += 1; pc += 3
            case 0x106, 0x108:                                                // quick invokevirtual, invokestatic
                var target = Int(code[pc + 1])
                if op == 0x106 {
                    let recv = Int(values[sp - methods[target].argSlots])
                    if recv == 0 { fatalError("null") }
                    target = vtables[Int(heap[recv])][Int(code[pc + 2])]
                }
                let callee = methods[target]
                let base = sp - callee.argSlots
                frames[depth].sp = base
                frames[depth].nextPc = pc + 3
                depth += 1
                if depth >= 4000 { fatalError("stack overflow") }
                frames[depth] = Frame(method: target, base: base, sp: 0, nextPc: 0)
                method = callee
                code = callee.code
                lb = base
                sp = base + callee.locals
                pc = 0
            case 0x109:                                                       // quick new: class, field count
                values[sp] = new(Int(code[pc + 1]), fields: Int(code[pc + 2])); sp += 1; pc += 3
            default:
                fatalError("opcode \(op)")
            }
        }
    }
}

// acc = 0; while (i > 0) { body; i--; } return acc;   locals: 0 = i, 1 = an object, 2 = acc
func loop(_ body: [Int32]) -> [Int32] {
    let n = Int32(body.count)
    let out = 9 + n
    let back = (-(7 + n)) & 0xffff
    return [0x03, 0x3d, 0x1a, 0x9e, out >> 8, out & 0xff] + body + [0x84, 0, 0xff, 0xa7, back >> 8, back & 0xff, 0x1c, 0xac]
}

/** Runs the interpreter-loop prototype and reports each line through `say`. */
func swiftLoopBench(_ say: (String) -> Void) {
    let vm = Machine()
    let id = vm.add([0x1a, 0x04, 0x60, 0xac], args: 1, locals: 1, stack: 2)          // static int id(int n) { return n + 1; }
    let vid = vm.add([0x1b, 0x04, 0x60, 0xac], args: 2, locals: 2, stack: 2)         // int vid(int n) { return n + 1; }
    vm.vtables = [[], [vid]]
    let object = vm.new(1, fields: 1)
    let bodies: [(String, [Int32], Int)] = [
        ("empty loop (4 instructions)", [], 0),
        ("iload iconst iadd istore", [0x1c, 0x04, 0x60, 0x3d], 4),
        ("static call of a 4-instruction method", [0x1c, 0x108, Int32(id), 0, 0x3d], 6),
        ("virtual call of a 4-instruction method", [0x2b, 0x1c, 0x106, Int32(vid), 0, 0x3d], 7),
        ("getfield", [0x2b, 0x100, 0, 0, 0x3d], 3),
        ("getstatic", [0x104, 0, 0, 0x3d], 2),
        ("new Object", [0x109, 1, 1, 0x57], 2),
    ]
    let turns = 5_000_000
    var empty = 0.0
    for (i, (name, body, count)) in bodies.enumerated() {
        let m = vm.add(loop(body), args: 2, locals: 4, stack: 8)
        var best = Double.infinity
        for _ in 0..<3 {
            var budget = Int.max
            let t0 = DispatchTime.now().uptimeNanoseconds
            _ = vm.run(m, [Int64(turns), object], budget: &budget)
            best = min(best, Double(DispatchTime.now().uptimeNanoseconds - t0) / Double(turns))
        }
        if i == 0 { empty = best }
        let padded = name.padding(toLength: 40, withPad: " ", startingAt: 0)
        say(i == 0 ? "\(padded) \(String(format: "%6.1f", best)) ns a turn, \(String(format: "%.1f", best / 4)) ns an instruction"
                     : "\(padded) \(String(format: "%6.1f", best)) ns a turn, \(String(format: "%.1f", best - empty)) ns over the empty loop for \(count) instructions")
    }
}
