// SPDX-License-Identifier: LGPL-3.0-or-later
import JavaScriptCore
import XCTest
@testable import Seikou

/**
 * The app's sound loops against the engine's script kernels: every call of `kernel-fixture.json`, made through the
 * functions the script calls, leaves the bytes the script left (../../tools/make-kernel-fixture.ts writes both). Bit
 * for bit: the C keeps the script's order of sums and its widths, and fuses no product with a sum.
 */
final class AudioKernelTests: XCTestCase {
    private struct Run: Decodable {
        let kind: String
        let at, length: Int
    }
    private enum Argument: Decodable {
        case number(Double), array(Run), planes([Run])
        private struct Planes: Decodable { let planes: [Run] }
        init(from decoder: Decoder) throws {
            let value = try decoder.singleValueContainer()
            if let n = try? value.decode(Double.self) { self = .number(n) }
            else if let p = try? value.decode(Planes.self) { self = .planes(p.planes) }
            else { self = .array(try value.decode(Run.self)) }
        }
    }
    private struct Written: Decodable {
        let arg: Int
        let plane: Int?
        let after: Run
    }
    private struct Call: Decodable {
        let label, kernel: String
        let args: [Argument]
        let frames: Int?
        let written: [Written]
    }
    private struct Fixture: Decodable { let calls: [Call] }

    private static func context() throws -> JSContext {
        let ctx = try XCTUnwrap(JSContext())
        installPlayerNatives(ctx)
        return ctx
    }

    /** A script's typed array of its own holding `bytes`. */
    private static func typed(_ ctx: JSContext, _ kind: JSTypedArrayType, _ bytes: Data, stride: Int) throws -> JSValue {
        let c = ctx.jsGlobalContextRef
        let made = try XCTUnwrap(JSObjectMakeTypedArray(c, kind, bytes.count / stride, nil))
        if !bytes.isEmpty {
            let at = try XCTUnwrap(JSObjectGetTypedArrayBytesPtr(c, made, nil))
            bytes.withUnsafeBytes { at.copyMemory(from: $0.baseAddress!, byteCount: $0.count) }
        }
        return try XCTUnwrap(JSValue(jsValueRef: made, in: ctx))
    }

    private static func bytes(_ v: JSValue) -> Data {
        let c = v.context.jsGlobalContextRef
        let length = JSObjectGetTypedArrayByteLength(c, v.jsValueRef, nil)
        guard length > 0, let at = JSObjectGetTypedArrayBytesPtr(c, v.jsValueRef, nil) else { return Data() }
        return Data(bytes: at + JSObjectGetTypedArrayByteOffset(c, v.jsValueRef, nil), count: length)
    }

    func testTheLoopsLeaveWhatTheScriptLeft() throws {
        let bundle = Bundle(for: Self.self)
        let read = { (name: String) in try Data(contentsOf: XCTUnwrap(bundle.url(forResource: name, withExtension: nil), name)) }
        let fixture = try JSONDecoder().decode(Fixture.self, from: read("kernel-fixture.json"))
        let bin = try read("kernel-fixture.bin")
        XCTAssertGreaterThan(fixture.calls.count, 50)
        let run = { (r: Run) in bin.subdata(in: r.at ..< r.at + r.length * (r.kind == "f64" ? 8 : 4)) }
        let ctx = try Self.context()
        let names = ["mix": "kernelMix", "filter": "kernelFilter", "interleave": "kernelInterleave", "deinterleave": "kernelDeinterleave", "add": "kernelAdd"]
        for call in fixture.calls {
            let array = { (r: Run) in
                try Self.typed(ctx, r.kind == "f64" ? kJSTypedArrayTypeFloat64Array : kJSTypedArrayTypeFloat32Array, run(r), stride: r.kind == "f64" ? 8 : 4)
            }
            let args: [Any] = try call.args.map {
                switch $0 {
                case .number(let n): return n
                case .array(let r): return try array(r)
                case .planes(let p): return try XCTUnwrap(JSValue(object: p.map(array), in: ctx))
                }
            }
            let at = "\(call.kernel), \(call.label)"
            let answer = try XCTUnwrap(ctx.objectForKeyedSubscript(try XCTUnwrap(names[call.kernel])).call(withArguments: args), at)
            if let frames = call.frames { XCTAssertEqual(Int(answer.toInt32()), frames, at) } else { XCTAssertTrue(answer.toBool(), at) }
            for written in call.written {
                var value = try XCTUnwrap(args[written.arg] as? JSValue, at)
                if let plane = written.plane { value = value.atIndex(plane) }
                XCTAssertEqual(Self.bytes(value), run(written.after), at)
            }
            XCTAssertNil(ctx.exception, at)
        }
    }

    func testArraysTooShortForTheirCountsAreRefused() throws {
        let ctx = try Self.context()
        ctx.evaluateScript("const f = (n) => new Float32Array(n), d = (n) => new Float64Array(n);")
        let refused = [
            "kernelMix(f(11), 2, 6, d(12), f(4), 2)",
            "kernelMix(f(12), 2, 6, d(11), f(4), 2)",
            "kernelMix(f(12), 2, 6, d(12), f(3), 2)",
            "kernelMix(f(12), 2, 6, f(12), f(4), 2)",
            "kernelMix(f(12), -1, 6, d(12), f(4), 2)",
            "kernelMix(f(12), 2, 33, d(66), f(4), 2)",
            "kernelMix(f(12), 1.5, 6, d(12), f(4), 2)",
            "kernelMix([1, 2], 1, 2, d(2), f(1), 1)",
            "kernelMix(3, 1, 2, d(2), f(1), 1)",
            "kernelFilter(f(5), 2, f(4), 2, 2, 1, 0, 4, f(8)) === -1",
            "kernelFilter(f(6), 2, f(3), 2, 2, 1, 0, 4, f(8)) === -1",
            "kernelFilter(f(6), 2, f(4), 2, 2, 1, 0, 4, f(7)) === -1",
            "kernelFilter(f(6), 2, f(4), 2, 0, 1, 0, 4, f(8)) === -1",
            "kernelFilter(f(6), 2, f(4), 2, 2, 0, 0, 4, f(8)) === -1",
            "kernelFilter(f(6), 2, f(4), 2, 2, 1, -1, 4, f(8)) === -1",
            "kernelInterleave([f(2), f(1)], 2, f(4))",
            "kernelInterleave([f(2), f(2)], 2, f(3))",
            "kernelInterleave([], 0, f(0))",
            "kernelDeinterleave(f(3), 2, [f(2), f(2)])",
            "kernelDeinterleave(f(4), 2, [f(2), 7])",
            "kernelAdd(f(4), 3, f(4), 0, 2, 1)",
            "kernelAdd(f(4), 0, f(4), 3, 2, 1)",
            "kernelAdd(f(4), -1, f(4), 0, 2, 1)",
        ]
        for call in refused {
            let answer = try XCTUnwrap(ctx.evaluateScript(call))
            XCTAssertNil(ctx.exception, call)
            // the filter's lines ask for its -1 themselves
            XCTAssertEqual(answer.toBool(), call.hasSuffix("=== -1"), call)
        }
        // the least that is enough, and a view into a longer buffer
        XCTAssertEqual(ctx.evaluateScript("kernelFilter(f(6), 2, f(4), 2, 2, 1, 0, 4, f(8))")?.toInt32(), 4)
        XCTAssertEqual(ctx.evaluateScript("const long = f(6); kernelAdd(long.subarray(2, 4), 0, Float32Array.of(1, 2), 0, 2, 1); long.join()")?.toString(), "0,0,1,2,0,0")
    }

    /** What the loops cost through the functions the script calls, in ms per second of sound: printed, with no bound. */
    func testWhatTheLoopsCost() throws {
        let ctx = try Self.context()
        let times = ctx.evaluateScript("""
            (() => {
              const out = [];
              const time = (name, perSecond, call) => {
                const from = Date.now();
                for (let i = 0; i < perSecond * 10; i++) call();
                out.push(`${name}: ${((Date.now() - from) / 10).toFixed(1)} ms per second of sound`);
              };
              // a DTS-HD frame's 512 samples a call
              for (const [name, from, to] of [['5.1 to stereo', 6, 2], ['5.1 to 7.1', 6, 8], ['7.1 to 5.1', 8, 6]]) {
                const samples = new Float32Array(512 * from).fill(0.25), gains = new Float64Array(from * to).fill(0.2), mixed = new Float32Array(512 * to);
                time(name, 94, () => kernelMix(samples, 512, from, gains, mixed, to));
              }
              // 1024 frames at twice the rate, 512 out: 65 taps
              for (const channels of [2, 6, 8]) {
                const input = new Float32Array((64 + 1024) * channels).fill(0.25), gains = new Float32Array(65).fill(0.01), filtered = new Float32Array(512 * channels);
                time(`96 kHz to 48 kHz, ${channels} channels`, 94, () => kernelFilter(input, channels, gains, 65, 1, 2, 0, 1024, filtered));
              }
              return out.join('\\n');
            })()
            """)
        XCTAssertNil(ctx.exception)
        print("sound kernels in C:\n\(times?.toString() ?? "")")
    }
}
