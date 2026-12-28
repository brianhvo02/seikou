// SPDX-License-Identifier: LGPL-3.0-or-later
import JavaScriptCore
import XCTest
@testable import Seikou

/**
 * The app's decoders against audio.wasm: every frame of `audio-fixture.json`, decoded through the functions the script
 * calls, comes out as the module's samples in `audio-fixture.bin` (../../tools/make-audio-fixture.ts writes both).
 */
final class AudioFixtureTests: XCTestCase {
    private struct Fixture: Decodable {
        struct Frame: Decodable {
            let at, length, samples, rate, profile, offset: Int
            let channels: [Int]
        }
        struct Case: Decodable {
            let file: String
            let codec, outChannels: Int
            let frames: [Frame]
        }
        let cases: [Case]
    }

    /** How far a sample may be from the module's: the two are compiled differently, and round differently. */
    private static let tolerance: Float = 1e-4
    /** Where in the arena a packet is put and where its samples are asked for, and room for the most frames of one. */
    private static let input = 8, output = 1 << 20, maxFrames = 16384

    func testNativeDecodersMatchTheModule() throws {
        let bundle = Bundle(for: Self.self)
        let read = { (name: String) in try Data(contentsOf: XCTUnwrap(bundle.url(forResource: name, withExtension: nil), name)) }
        try compare("audio-fixture", read: read)
    }

    /**
     * The same of real DTS-HD Master Audio, which no free encoder makes: the streams and what the module made of them
     * are read from their cache on the Mac (scripts/fetch-dts-samples.sh, then npm run tvos:audio-fixture), which only
     * a simulator reaches.
     */
    func testNativeDecodersMatchTheModuleOnTheFetchedStreams() throws {
        let environment = ProcessInfo.processInfo.environment
        let folder = environment["SEIKOU_AUDIO_SAMPLES"] ?? environment["SIMULATOR_HOST_HOME"].map { $0 + "/.cache/bluray-web/audio-samples" }
        guard let folder, FileManager.default.fileExists(atPath: folder + "/samples-fixture.json") else {
            throw XCTSkip("no samples-fixture.json: bash scripts/fetch-dts-samples.sh, then npm run tvos:audio-fixture")
        }
        try compare("samples-fixture") { try Data(contentsOf: URL(fileURLWithPath: folder).appendingPathComponent($0)) }
    }

    /** Every frame of `<name>.json` decoded by the app's decoders against `<name>.bin`; `read` gives a file of either. */
    private func compare(_ name: String, read: (String) throws -> Data) throws {
        #if !SEIKOU_NATIVE_AUDIO
        throw XCTSkip("built without the sound decoders: sh tvos/build-audio.sh")
        #else
        let fixture = try JSONDecoder().decode(Fixture.self, from: read(name + ".json"))
        let expected = try read(name + ".bin")
        XCTAssertFalse(fixture.cases.isEmpty)

        let ctx = try XCTUnwrap(JSContext())
        installPlayerNatives(ctx)
        let buffer = try XCTUnwrap(ctx.evaluateScript("audioArena()"))
        let arena = try XCTUnwrap(JSObjectGetArrayBufferBytesPtr(ctx.jsGlobalContextRef, buffer.jsValueRef, nil))
        func call(_ name: String, _ arguments: Int...) throws -> Int {
            Int(try XCTUnwrap(ctx.objectForKeyedSubscript(name).call(withArguments: arguments)).toInt32())
        }

        for one in fixture.cases {
            let label = "\(one.file), codec \(one.codec), \(one.outChannels) channels out"
            let stream = try read(one.file)
            let handle = try call("audioOpen", one.codec, one.outChannels)
            XCTAssertGreaterThan(handle, 0, label)
            defer { _ = ctx.objectForKeyedSubscript("audioClose").call(withArguments: [handle]) }
            var furthest: Float = 0
            for (number, frame) in one.frames.enumerated() {
                stream.copyBytes(to: (arena + Self.input).assumingMemoryBound(to: UInt8.self), from: frame.at ..< frame.at + frame.length)
                let samples = try call("audioDecode", handle, Self.input, frame.length, Self.output, Self.maxFrames)
                let at = "\(label), frame \(number)"
                guard samples == frame.samples else { return XCTFail("\(at): \(samples) sample frames, not \(frame.samples)") }
                XCTAssertEqual(try call("audioProfile", handle), frame.profile, at)
                if samples == 0 { continue }
                XCTAssertEqual(try call("audioSampleRate", handle), frame.rate, at)
                XCTAssertEqual(try call("audioChannels", handle), frame.channels.count, at)
                XCTAssertEqual(try frame.channels.indices.map { try call("audioChannel", handle, $0) }, frame.channels, at)
                let decoded = (arena + Self.output).assumingMemoryBound(to: Float.self)
                expected.withUnsafeBytes { bytes in
                    for i in 0 ..< samples * frame.channels.count {
                        let wanted = Float(bitPattern: UInt32(littleEndian: bytes.loadUnaligned(fromByteOffset: frame.offset + i * 4, as: UInt32.self)))
                        // a NaN is as far off as can be, which `max` would let through
                        let off = abs(decoded[i] - wanted)
                        furthest = max(furthest, off.isNaN ? .infinity : off)
                    }
                }
            }
            print("audio fixture: \(label): furthest sample off by \(furthest)")
            XCTAssertLessThanOrEqual(furthest, Self.tolerance, label)
        }
        XCTAssertNil(ctx.exception)
        #endif
    }
}
