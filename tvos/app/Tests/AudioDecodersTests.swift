// SPDX-License-Identifier: LGPL-3.0-or-later
import JavaScriptCore
import XCTest
@testable import Seikou

/** The sound decoders' functions as the script finds them (Sources/Player/AudioDecoders.swift). */
final class AudioDecodersTests: XCTestCase {
    /** A script with the natives installed; skips where the app was built without the decoders. */
    private func script() throws -> JSContext {
        #if !SEIKOU_NATIVE_AUDIO
        throw XCTSkip("built without the sound decoders: sh tvos/build-audio.sh")
        #else
        let ctx = try XCTUnwrap(JSContext())
        installPlayerNatives(ctx)
        ctx.evaluateScript("var arena = new Uint8Array(audioArena())")
        return ctx
        #endif
    }

    private func number(_ ctx: JSContext, _ script: String, file: StaticString = #filePath, line: UInt = #line) throws -> Double {
        let value = try XCTUnwrap(ctx.evaluateScript(script), file: file, line: line)
        XCTAssertNil(ctx.exception, script, file: file, line: line)
        XCTAssertTrue(value.isNumber, script, file: file, line: line)
        return value.toDouble()
    }

    func testOpensEachCodecAndRefusesAnUnknownOne() throws {
        let ctx = try script()
        XCTAssertEqual(try number(ctx, "arena.length"), 16 * 1024 * 1024)
        for codec in 0...4 {
            XCTAssertGreaterThan(try number(ctx, "var h = audioOpen(\(codec), 2); h"), 0, "codec \(codec)")
            ctx.evaluateScript("audioClose(h)")
        }
        for codec in 5...6 {
            XCTAssertGreaterThan(try number(ctx, "var h = audioOpenRaw(\(codec), 2, 352800); h"), 0, "codec \(codec)")
            ctx.evaluateScript("audioClose(h)")
        }
        XCTAssertEqual(try number(ctx, "audioOpen(99, 2)"), 0)
        XCTAssertEqual(try number(ctx, "audioOpenRaw(99, 2, 352800)"), 0)
        XCTAssertNil(ctx.exception)
    }

    func testRefusesOffsetsOutsideTheArena() throws {
        let ctx = try script()
        ctx.evaluateScript("var h = audioOpen(0, 2), end = arena.length; arena.fill(7, end - 64)")
        defer { ctx.evaluateScript("audioClose(h)") }
        for call in [
            "audioDecode(h, end - 8, 16, 1024, 1)", "audioDecode(h, -8, 16, 1024, 1)", "audioDecode(h, 8, -1, 1024, 1)",
            "audioDecode(h, 8, 16, end - 64, 3)", "audioDecode(h, 8, 16, -8, 1)", "audioDecode(h, 8, 16, 1026, 1)",
            "audioDecode(h, 8, 16, 1024, -1)", "audioDecode(h, 8, 16, 1024, 1e18)", "audioDecode(h, NaN, 16, 1024, 1)",
        ] {
            XCTAssertLessThan(try number(ctx, call), 0, call)
        }
        XCTAssertEqual(ctx.evaluateScript("arena.subarray(end - 64).every((b) => b === 7)")?.toBool(), true)
    }

    func testARefusedFrameIsANegativeCode() throws {
        let ctx = try script()
        ctx.evaluateScript("var h = audioOpen(0, 2); arena.fill(255, 8, 72)")
        XCTAssertLessThan(try number(ctx, "audioDecode(h, 8, 64, 1024, 4096)"), 0)
        ctx.evaluateScript("audioReset(h); audioClose(h)")
        XCTAssertNil(ctx.exception)
    }

    func testAClosedHandleIsRefused() throws {
        let ctx = try script()
        ctx.evaluateScript("var closed = audioOpen(0, 2); audioClose(closed)")
        for handle in ["closed", "0", "-1", "12345", "1.5", "NaN"] {
            XCTAssertLessThan(try number(ctx, "audioDecode(\(handle), 8, 16, 1024, 16)"), 0, handle)
            for call in ["audioChannels(\(handle))", "audioChannel(\(handle), 0)", "audioSampleRate(\(handle))", "audioProfile(\(handle))"] {
                XCTAssertLessThanOrEqual(try number(ctx, call), 0, call)
            }
            ctx.evaluateScript("audioReset(\(handle)); audioClose(\(handle))")
            XCTAssertNil(ctx.exception)
        }
    }

    /** A script that starts again finds none of the last one's decoders open. */
    func testANewScriptClosesTheLastOnesDecoders() throws {
        let ctx = try script()
        ctx.evaluateScript("var h = audioOpen(0, 2)")
        XCTAssertGreaterThan(try number(ctx, "audioSampleRate(h) + h"), 0)
        let next = try script()
        next.setObject(ctx.objectForKeyedSubscript("h").toDouble(), forKeyedSubscript: "h" as NSString)
        XCTAssertLessThan(try number(next, "audioDecode(h, 8, 16, 1024, 16)"), 0)
    }
}
