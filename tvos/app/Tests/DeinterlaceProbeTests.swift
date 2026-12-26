// SPDX-License-Identifier: LGPL-3.0-or-later
import CoreVideo
import Metal
import VideoToolbox
import XCTest

/**
 * What the machine the tests run on can do of what the deinterlacer needs: decode interlaced H.264, see the planes of a
 * pixel buffer as textures and draw into them, and read what a kernel counted. Each finding is a printed line, yes
 * or no with what was seen; a no is a fact to know, so only a machine without Metal fails.
 */
final class DeinterlaceProbeTests: XCTestCase {
    private let width = 136, height = 72

    private func finding(_ name: String, _ yes: Bool, _ about: String) { print("finding \(name): \(yes ? "yes" : "no") (\(about))") }

    // MARK: the decoder

    /** One access unit of the file `tools/interlaced-units.ts` writes. */
    private struct Unit { let data: [UInt8]; let us: Double; let key: Bool }

    private func units() throws -> [Unit] {
        guard let path = ProcessInfo.processInfo.environment["INTERLACED_UNITS"] else {
            throw XCTSkip("INTERLACED_UNITS names no file (tvos/tools/interlaced-units.ts writes one)")
        }
        let bytes = [UInt8](try Data(contentsOf: URL(fileURLWithPath: path)))
        var out: [Unit] = [], at = 0
        while at + 13 <= bytes.count {
            let length = bytes[at..<at + 4].reduce(0) { $0 << 8 | Int($1) }
            let us = Double(bitPattern: bytes[at + 4..<at + 12].reduce(UInt64(0)) { $0 << 8 | UInt64($1) })
            let from = at + 13
            guard from + length <= bytes.count else { break }
            out.append(Unit(data: Array(bytes[from..<from + length]), us: us, key: bytes[at + 12] == 1))
            at = from + length
        }
        return out
    }

    /** The units between start codes, without the zeros before the next one. */
    private func nals(_ data: [UInt8]) -> [ArraySlice<UInt8>] {
        var starts: [Int] = [], i = 0
        while i + 2 < data.count {
            if data[i] == 0, data[i + 1] == 0, data[i + 2] == 1 { starts.append(i + 3); i += 3 } else { i += 1 }
        }
        return starts.enumerated().compactMap { k, from in
            var end = k + 1 < starts.count ? starts[k + 1] - 3 : data.count
            while end > from, data[end - 1] == 0 { end -= 1 }
            return end > from ? data[from..<end] : nil
        }
    }

    private func format(_ sets: [ArraySlice<UInt8>]) -> CMVideoFormatDescription? {
        var out: CMVideoFormatDescription?
        let buffers = sets.map { set -> UnsafeMutableBufferPointer<UInt8> in
            let b = UnsafeMutableBufferPointer<UInt8>.allocate(capacity: set.count)
            _ = b.initialize(from: set)
            return b
        }
        defer { buffers.forEach { $0.deallocate() } }
        CMVideoFormatDescriptionCreateFromH264ParameterSets(
            allocator: nil, parameterSetCount: sets.count, parameterSetPointers: buffers.map { UnsafePointer($0.baseAddress!) },
            parameterSetSizes: sets.map(\.count), nalUnitHeaderLength: 4, formatDescriptionOut: &out)
        return out
    }

    /** The unit as the decoder takes it: each part with its length before it, delimiters and filler left out. */
    private func sample(_ unit: Unit, _ format: CMVideoFormatDescription) -> CMSampleBuffer? {
        var bytes: [UInt8] = []
        for nal in nals(unit.data) where ![9, 12].contains(nal.first! & 0x1f) {
            bytes += withUnsafeBytes(of: UInt32(nal.count).bigEndian, Array.init)
            bytes += nal
        }
        var block: CMBlockBuffer?
        CMBlockBufferCreateWithMemoryBlock(
            allocator: nil, memoryBlock: nil, blockLength: bytes.count, blockAllocator: nil, customBlockSource: nil, offsetToData: 0,
            dataLength: bytes.count, flags: kCMBlockBufferAssureMemoryNowFlag, blockBufferOut: &block)
        guard let block, CMBlockBufferReplaceDataBytes(with: bytes, blockBuffer: block, offsetIntoDestination: 0, dataLength: bytes.count) == noErr else { return nil }
        var timing = CMSampleTimingInfo(duration: .invalid, presentationTimeStamp: CMTime(value: Int64(unit.us), timescale: 1_000_000), decodeTimeStamp: .invalid)
        var size = bytes.count
        var out: CMSampleBuffer?
        CMSampleBufferCreateReady(
            allocator: nil, dataBuffer: block, formatDescription: format, sampleCount: 1, sampleTimingEntryCount: 1, sampleTimingArray: &timing,
            sampleSizeEntryCount: 1, sampleSizeArray: &size, sampleBufferOut: &out)
        return out
    }

    private func fourCharacters(_ code: OSType) -> String {
        String(bytes: [24, 16, 8, 0].map { UInt8(truncatingIfNeeded: code >> $0) }, encoding: .ascii) ?? "\(code)"
    }

    func testTheDecoderOnInterlacedUnits() throws {
        let units = try units()
        XCTAssertEqual(units.count, 48)
        let device = try XCTUnwrap(MTLCreateSystemDefaultDevice())
        let sets = nals(units[0].data).filter { [7, 8].contains($0.first! & 0x1f) }
        let format = try XCTUnwrap(format(sets), "no format from the parameter sets")
        let surface: [CFString: Any] = [kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary]
        let asked = surface.merging([
            kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, kCVPixelBufferMetalCompatibilityKey: true,
        ]) { $1 }
        for (name, attributes) in [("F1 and F2, an IOSurface asked for", surface), ("F1 and F2, 420v and Metal asked for", asked)] {
            var session: VTDecompressionSession?
            let made = VTDecompressionSessionCreate(
                allocator: nil, formatDescription: format, decoderSpecification: nil, imageBufferAttributes: attributes as CFDictionary,
                outputCallback: nil, decompressionSessionOut: &session)
            guard let session else { finding(name, false, "no session: \(made)"); continue }
            let lock = NSLock()
            var pictures: [Double: CVImageBuffer] = [:], failures: [OSStatus] = []
            for unit in units {
                let status = VTDecompressionSessionDecodeFrame(session, sampleBuffer: try XCTUnwrap(sample(unit, format)), flags: [._EnableAsynchronousDecompression], infoFlagsOut: nil) { status, _, image, _, _ in
                    lock.lock(); defer { lock.unlock() }
                    if status == noErr, let image { pictures[unit.us] = image } else { failures.append(status) }
                }
                if status != noErr { lock.lock(); failures.append(status); lock.unlock() }
            }
            VTDecompressionSessionWaitForAsynchronousFrames(session)
            var hardware: CFTypeRef?
            VTSessionCopyProperty(session, key: kVTDecompressionPropertyKey_UsingHardwareAcceleratedVideoDecoder, allocator: nil, valueOut: &hardware)
            VTDecompressionSessionInvalidate(session)
            let kinds = Set(pictures.values.map { image in
                let fields = CVBufferCopyAttachment(image, kCVImageBufferFieldCountKey, nil).map { "\($0)" } ?? "none"
                let detail = CVBufferCopyAttachment(image, kCVImageBufferFieldDetailKey, nil).map { "\($0)" } ?? "none"
                return "\(fourCharacters(CVPixelBufferGetPixelFormatType(image))) \(CVPixelBufferGetWidth(image))x\(CVPixelBufferGetHeight(image)), field count \(fields), field detail \(detail)"
            })
            let textures = pictures.values.first.map { textures(of: $0, device, .shaderRead) != nil } ?? false
            finding(name, pictures.count == units.count,
                    "\(pictures.count) pictures of \(units.count) units, \(kinds.sorted().joined(separator: " and ")), \(woven(pictures)), "
                        + "failures \(Set(failures)), hardware \(hardware.map { "\($0)" } ?? "unknown"), its planes as textures: \(textures ? "yes" : "no")")
        }
    }

    /**
     * Whether both fields are in the pictures, as they were coded: the scene moves between the two, so rows next to each
     * other differ more than rows two apart. A decoder that drops or blends a field gives a picture that does not comb.
     */
    private func woven(_ pictures: [Double: CVImageBuffer]) -> String {
        guard let (_, image) = pictures.sorted(by: { $0.key < $1.key }).dropFirst(pictures.count / 2).first, CVPixelBufferGetPlaneCount(image) == 2 else { return "not looked at" }
        CVPixelBufferLockBaseAddress(image, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(image, .readOnly) }
        guard let y = CVPixelBufferGetBaseAddressOfPlane(image, 0)?.assumingMemoryBound(to: UInt8.self) else { return "not readable" }
        let stride = CVPixelBufferGetBytesPerRowOfPlane(image, 0)
        var near = 0, apart = 0
        for row in 2..<CVPixelBufferGetHeight(image) - 2 {
            for x in 0..<CVPixelBufferGetWidth(image) {
                let here = Int(y[row * stride + x])
                near += abs(here - Int(y[(row + 1) * stride + x]))
                apart += abs(here - Int(y[(row + 2) * stride + x]))
            }
        }
        return near > apart ? "both fields woven" : "no combs seen"
    }

    // MARK: Metal

    private let kernels = """
    #include <metal_stdlib>
    using namespace metal;
    // both planes, a byte a word: the luma's rows, then the chroma's
    kernel void readPlanes(texture2d<float, access::read> y [[texture(0)]], texture2d<float, access::read> c [[texture(1)]],
                           device uint *out [[buffer(0)]], uint2 at [[thread_position_in_grid]]) {
      uint w = y.get_width();
      out[at.y * w + at.x] = uint(y.read(at).r * 255.0 + 0.5);
      if (at.x < c.get_width() && at.y < c.get_height()) {
        uint2 v = uint2(c.read(at).rg * 255.0 + 0.5);
        uint o = w * y.get_height() + (at.y * c.get_width() + at.x) * 2;
        out[o] = v.r;
        out[o + 1] = v.g;
      }
    }
    kernel void count(device atomic_uint *out [[buffer(0)]], uint at [[thread_position_in_grid]]) {
      atomic_fetch_add_explicit(&out[at % 10], at, memory_order_relaxed);
    }
    vertex float4 whole(uint id [[vertex_id]]) {
      return float4(float((id << 1) & 2) * 2.0 - 1.0, float(id & 2) * 2.0 - 1.0, 0.0, 1.0);
    }
    fragment float4 pattern(float4 p [[position]]) {
      uint2 at = uint2(p.xy);
      return float4(float((at.x * 3 + at.y * 7) & 255) / 255.0, float((at.x * 5 + at.y) & 255) / 255.0, 0.0, 1.0);
    }
    """

    private func buffer() -> CVPixelBuffer? {
        var out: CVPixelBuffer?
        let attributes: [CFString: Any] = [kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary, kCVPixelBufferMetalCompatibilityKey: true]
        CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, attributes as CFDictionary, &out)
        return out
    }

    /** The two planes as textures, with what keeps them alive. */
    private func textures(of image: CVPixelBuffer, _ device: MTLDevice, _ usage: MTLTextureUsage) -> (planes: [MTLTexture], held: [Any])? {
        var made: CVMetalTextureCache?
        CVMetalTextureCacheCreate(nil, nil, device, nil, &made)
        guard let cache = made else { return nil }
        var planes: [MTLTexture] = [], held: [Any] = [cache]
        for (plane, format) in [MTLPixelFormat.r8Unorm, .rg8Unorm].enumerated() {
            var texture: CVMetalTexture?
            let attributes = [kCVMetalTextureUsage: usage.rawValue] as CFDictionary
            CVMetalTextureCacheCreateTextureFromImage(
                nil, cache, image, attributes, format, CVPixelBufferGetWidthOfPlane(image, plane), CVPixelBufferGetHeightOfPlane(image, plane), plane, &texture)
            guard let texture, let seen = CVMetalTextureGetTexture(texture) else { return nil }
            planes.append(seen)
            held.append(texture)
        }
        return (planes, held)
    }

    /** Both planes' bytes with the rows packed, as the processor sees them. */
    private func bytes(_ image: CVPixelBuffer) -> [UInt8] {
        CVPixelBufferLockBaseAddress(image, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(image, .readOnly) }
        return [0, 1].flatMap { plane -> [UInt8] in
            let base = CVPixelBufferGetBaseAddressOfPlane(image, plane)!, stride = CVPixelBufferGetBytesPerRowOfPlane(image, plane)
            return (0..<CVPixelBufferGetHeightOfPlane(image, plane)).flatMap { Array(UnsafeRawBufferPointer(start: base + $0 * stride, count: width)) }
        }
    }

    func testPlaneTexturesOfAPixelBuffer() throws {
        let device = try XCTUnwrap(MTLCreateSystemDefaultDevice(), "no Metal device")
        let queue = try XCTUnwrap(device.makeCommandQueue())
        let library = try device.makeLibrary(source: kernels, options: nil)

        let source = try XCTUnwrap(buffer())
        CVPixelBufferLockBaseAddress(source, [])
        for plane in 0..<2 {
            let base = CVPixelBufferGetBaseAddressOfPlane(source, plane)!.assumingMemoryBound(to: UInt8.self), stride = CVPixelBufferGetBytesPerRowOfPlane(source, plane)
            for y in 0..<CVPixelBufferGetHeightOfPlane(source, plane) { for x in 0..<width { base[y * stride + x] = UInt8((x * 31 + y * 17 + plane * 5) & 255) } }
        }
        CVPixelBufferUnlockBaseAddress(source, [])
        if let (planes, held) = textures(of: source, device, .shaderRead) {
            let words = try XCTUnwrap(device.makeBuffer(length: width * height * 3 / 2 * 4, options: .storageModeShared))
            let work = try XCTUnwrap(queue.makeCommandBuffer()), encoder = try XCTUnwrap(work.makeComputeCommandEncoder())
            encoder.setComputePipelineState(try device.makeComputePipelineState(function: try XCTUnwrap(library.makeFunction(name: "readPlanes"))))
            encoder.setTextures(planes, range: 0..<2)
            encoder.setBuffer(words, offset: 0, index: 0)
            encoder.dispatchThreadgroups(MTLSize(width: (width + 7) / 8, height: (height + 7) / 8, depth: 1), threadsPerThreadgroup: MTLSize(width: 8, height: 8, depth: 1))
            encoder.endEncoding()
            work.commit()
            work.waitUntilCompleted()
            let seen = Array(UnsafeBufferPointer(start: words.contents().assumingMemoryBound(to: UInt32.self), count: width * height * 3 / 2))
            let wrong = zip(seen, bytes(source)).filter { $0 != UInt32($1) }.count
            finding("F3", work.status == .completed && wrong == 0, "\(wrong) of \(seen.count) bytes wrong, storage mode \(planes[0].storageMode.rawValue), \(device.name), error \(work.error.map { "\($0)" } ?? "none")")
            withExtendedLifetime(held) {}
        } else {
            finding("F3", false, "no textures from the cache")
        }

        let target = try XCTUnwrap(buffer())
        guard let (planes, held) = textures(of: target, device, [.renderTarget, .shaderRead]) else { return finding("F4", false, "no textures from the cache") }
        let work = try XCTUnwrap(queue.makeCommandBuffer())
        for plane in planes {
            let pipeline = MTLRenderPipelineDescriptor()
            pipeline.vertexFunction = library.makeFunction(name: "whole")
            pipeline.fragmentFunction = library.makeFunction(name: "pattern")
            pipeline.colorAttachments[0].pixelFormat = plane.pixelFormat
            let pass = MTLRenderPassDescriptor()
            pass.colorAttachments[0].texture = plane
            pass.colorAttachments[0].loadAction = .dontCare
            pass.colorAttachments[0].storeAction = .store
            let encoder = try XCTUnwrap(work.makeRenderCommandEncoder(descriptor: pass))
            encoder.setRenderPipelineState(try device.makeRenderPipelineState(descriptor: pipeline))
            encoder.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
            encoder.endEncoding()
        }
        work.commit()
        work.waitUntilCompleted()
        let luma = (0..<height).flatMap { y in (0..<width).map { UInt8(($0 * 3 + y * 7) & 255) } }
        let chroma = (0..<height / 2).flatMap { y in (0..<width / 2).flatMap { [UInt8(($0 * 3 + y * 7) & 255), UInt8(($0 * 5 + y) & 255)] } }
        let wrong = zip(bytes(target), luma + chroma).filter { $0 != $1 }.count
        finding("F4", work.status == .completed && wrong == 0, "\(wrong) of \(luma.count + chroma.count) bytes wrong, error \(work.error.map { "\($0)" } ?? "none")")
        withExtendedLifetime(held) {}
    }

    func testAKernelsBufferIsReadWhenTheWorkIsDone() throws {
        let device = try XCTUnwrap(MTLCreateSystemDefaultDevice(), "no Metal device")
        let library = try device.makeLibrary(source: kernels, options: nil)
        let words = try XCTUnwrap(device.makeBuffer(length: 40, options: .storageModeShared))
        memset(words.contents(), 0, 40)
        let work = try XCTUnwrap(try XCTUnwrap(device.makeCommandQueue()).makeCommandBuffer()), encoder = try XCTUnwrap(work.makeComputeCommandEncoder())
        encoder.setComputePipelineState(try device.makeComputePipelineState(function: try XCTUnwrap(library.makeFunction(name: "count"))))
        encoder.setBuffer(words, offset: 0, index: 0)
        encoder.dispatchThreadgroups(MTLSize(width: 100, height: 1, depth: 1), threadsPerThreadgroup: MTLSize(width: 10, height: 1, depth: 1))
        encoder.endEncoding()
        let done = expectation(description: "the work is done")
        var seen: [UInt32] = []
        work.addCompletedHandler { _ in
            seen = Array(UnsafeBufferPointer(start: words.contents().assumingMemoryBound(to: UInt32.self), count: 10))
            done.fulfill()
        }
        work.commit()
        wait(for: [done], timeout: 10)
        // each word has the sum of the hundred numbers below 1000 that end in its place
        finding("F5", seen == (0..<10).map { UInt32(49_500 + 100 * $0) }, "read \(seen), error \(work.error.map { "\($0)" } ?? "none")")
    }
}
