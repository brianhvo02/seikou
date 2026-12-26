// SPDX-License-Identifier: LGPL-3.0-or-later
import CoreVideo
import Foundation
import Metal

/**
 * The app's side of deinterlacing: slots of kept pictures, and a queue that measures and draws them in the order asked.
 * What is measured and drawn is the script's to say (`DeinterlaceNatives` in js/engine-parts.ts). For any thread.
 */
final class Deinterlace {
    /** What there is to tell: the measurements answered (nil counts when one failed), why it stopped, the pictures shown and the worst lateness among them. */
    struct News {
        var answers: [(id: Int, counts: [UInt32]?, pixels: Int)] = []
        var failure = ""
        var shown = 0
        var lateUs = 0.0
    }

    /** A picture in its place, with its planes as the shaders read them. */
    private final class Slot {
        let picture: CVPixelBuffer
        let luma: MTLTexture
        let chroma: MTLTexture
        /** The cache's own objects: the textures are good while these live. */
        private var held: [CVMetalTexture]
        private let cache: CVMetalTextureCache

        init(_ picture: CVPixelBuffer, _ luma: (MTLTexture, CVMetalTexture), _ chroma: (MTLTexture, CVMetalTexture), _ cache: CVMetalTextureCache) {
            self.picture = picture
            self.luma = luma.0
            self.chroma = chroma.0
            held = [luma.1, chroma.1]
            self.cache = cache
        }

        /** They tell their cache as they go, and crash without it; the GPU may let go of a slot last of all. */
        deinit { held.removeAll() }
    }

    /** Nil without a Metal device, or when a shader does not build. */
    static let shared: Deinterlace? = MTLCreateSystemDefaultDevice().flatMap { Deinterlace(device: $0) }

    /** The words of a measurement, in the order `metricsFromCounts` in the engine reads them. */
    private static let words = 10
    /** The sides of the blocks and cells the first two kernels count in, in pixels, and the words of each. */
    private static let block = 8, cell = 64, wordsEach = 6

    let kept = KeptPictures()
    /** Called, on any thread, when `take` has something new. */
    var onNews: (() -> Void)?
    /** Whether the GPU did what it was given; a test says otherwise. */
    var succeeded: (MTLCommandBuffer) -> Bool = { $0.status == .completed }

    private let device: MTLDevice
    private let commands: MTLCommandQueue
    private let textures: CVMetalTextureCache
    private let blocks, cells, final: MTLComputePipelineState
    private let queue = DispatchQueue(label: "deinterlace", qos: .userInitiated, autoreleaseFrequency: .workItem)
    /** Everything queued and everything the GPU still has. */
    private let group = DispatchGroup()

    /** Guards what follows, and tells the queue of a reset and of the way back on screen. */
    private let state = NSCondition()
    private var slots: [Slot?]
    private var news = News()
    /** Counts the resets: what was asked before one is not done, and not answered, after it. */
    private var generation = 0
    /** Set by the first failure: nothing more is done until a reset. */
    private var stopped = false
    private var onScreen = true
    private var leaves = 0
    /** What `leaves` was when the queue's present work was let through. Of the queue. */
    private var leavesSeen = 0
    private var spare: [MTLBuffer] = []

    /** The first two kernels' sums, of the size measured last. Of the queue. The GPU does its work one after another, so one of each is enough. */
    private var sums: (width: Int, height: Int, blocks: MTLBuffer, cells: MTLBuffer)?

    init?(device: MTLDevice, slots: Int = 10) {
        guard let commands = device.makeCommandQueue(), let library = Self.library("Deinterlace", device) else { return nil }
        let kernel = { (name: String) in Self.pipeline(name) { try library.makeFunction(name: name).map { try device.makeComputePipelineState(function: $0) } } }
        var cache: CVMetalTextureCache?
        CVMetalTextureCacheCreate(nil, nil, device, nil, &cache)
        guard let cache, let blocks = kernel("measureBlocks"), let cells = kernel("measureCells"), let final = kernel("measureFinal") else { return nil }
        self.device = device
        self.commands = commands
        textures = cache
        self.blocks = blocks
        self.cells = cells
        self.final = final
        self.slots = Array(repeating: nil, count: slots)
    }

    /** The shaders of `name`.metal, compiled here: Xcode's Metal compiler is a component of its own, which not every Mac has. */
    private static func library(_ name: String, _ device: MTLDevice) -> MTLLibrary? {
        guard let url = Bundle(for: Deinterlace.self).url(forResource: name, withExtension: "metal"), let source = try? String(contentsOf: url, encoding: .utf8) else {
            say("deinterlace: no \(name).metal in the app")
            return nil
        }
        do { return try device.makeLibrary(source: source, options: nil) } catch {
            say("deinterlace: \(name).metal does not build: \(error.localizedDescription)")
            return nil
        }
    }

    /** What `make` gives, or nil with a line in the log: a device's own trouble with a shader shows here first. */
    private static func pipeline<T>(_ name: String, _ make: () throws -> T?) -> T? {
        do {
            if let made = try make() { return made }
            say("deinterlace: there is no shader \(name)")
        } catch { say("deinterlace: the shader \(name) does not work here: \(error.localizedDescription)") }
        return nil
    }

    private func locked<T>(_ body: () -> T) -> T {
        state.lock()
        defer { state.unlock() }
        return body()
    }

    // MARK: the queue

    /** Queues `work`, which is given what `generation` was when it was asked for. It is skipped after a reset or a failure. */
    private func inOrder(_ work: @escaping (_ asked: Int) -> Void) {
        let asked = locked { generation }
        queue.async(group: group) { [self] in if goesOn(asked) { work(asked) } }
    }

    /** Whether what was asked in `asked` is still to be done. Off screen it waits: the GPU takes no work there, and the decoder is gone. */
    private func goesOn(_ asked: Int) -> Bool {
        locked {
            while !onScreen, !stopped, asked == generation { state.wait() }
            leavesSeen = leaves
            return !stopped && asked == generation
        }
    }

    /** Records why it stopped, unless a reset has made what was asked in `asked` a thing of the past. */
    private func fail(_ why: String, _ asked: Int) {
        let first = locked {
            guard asked == generation, !stopped else { return false }
            stopped = true
            news.failure = why
            return true
        }
        if first { onNews?() }
    }

    /** What the slots hold, or nil after a failure for one that is empty. */
    private func pictures(in numbers: [Int], _ asked: Int) -> [Slot]? {
        let (found, current) = locked { (numbers.map { slots.indices.contains($0) ? slots[$0] : nil }, asked == generation) }
        guard current else { return nil }
        if let empty = found.firstIndex(where: { $0 == nil }) { fail("nothing in slot \(numbers[empty])", asked); return nil }
        return found.compactMap { $0 }
    }

    /**
     * Gives the GPU what `encode` writes, and calls `done` when it is through with it, with whether it worked. Work it
     * refused because the app had left the screen is given to it again once the app is back. Of the queue.
     */
    private func onGPU(_ asked: Int, _ encode: @escaping (MTLCommandBuffer) -> Bool, done: @escaping (Bool) -> Void) {
        let left = leavesSeen
        guard let work = commands.makeCommandBuffer(), encode(work) else { return fail("the GPU takes no work", asked) }
        group.enter()
        work.addCompletedHandler { [self] work in
            defer { group.leave() }
            let worked = succeeded(work)
            if !worked, locked({ !onScreen || leaves != left }) {
                queue.async(group: group) { [self] in if goesOn(asked) { onGPU(asked, encode, done: done) } }
                return
            }
            done(worked)
        }
        work.commit()
    }

    /** Waits until every call queued so far is done and answered (tests). */
    func settle() { group.wait() }

    // MARK: what the script asks

    /** Queued: the kept picture of `us` into `slot`. A picture that does not come, or is not 8-bit 4:2:0 video range, is a failure. */
    func bind(slot: Int, us: Double) {
        let era = kept.era
        inOrder { [self] asked in
            guard let picture = kept.take(us, era: era) else { return fail("no picture for \(String(format: "%.0f", us))", asked) }
            put(picture, in: slot, asked)
        }
    }

    /** Queued: `picture` into `slot` (tests, and `bind`). */
    func bind(slot: Int, picture: CVPixelBuffer) { inOrder { [self] in put(picture, in: slot, $0) } }

    /** Queued: the kept picture of `us` is not wanted. One already in a slot stays there. */
    func forget(us: Double) {
        inOrder { [self] asked in
            // a reset after this was asked has dropped the picture itself, and the time may be another stream's by now
            locked { if asked == generation { kept.forget(us) } }
        }
    }

    private func put(_ picture: CVPixelBuffer, in slot: Int, _ asked: Int) {
        let format = CVPixelBufferGetPixelFormatType(picture)
        guard format == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange else {
            let name = String(bytes: [24, 16, 8, 0].map { UInt8(truncatingIfNeeded: format >> $0) }, encoding: .ascii) ?? "\(format)"
            return fail("a picture in \(name), not 420v", asked)
        }
        guard slots.indices.contains(slot) else { return fail("no slot \(slot)", asked) }
        // it holds on to pictures the decoder would use again, and a film may play for hours without a reset
        CVMetalTextureCacheFlush(textures, 0)
        guard let luma = texture(of: picture, plane: 0), let chroma = texture(of: picture, plane: 1) else { return fail("no texture of a picture", asked) }
        locked {
            if asked == generation { slots[slot] = Slot(picture, luma, chroma, textures) }
        }
    }

    /** A plane as a texture over the picture's own memory, with the object that keeps it good. */
    private func texture(of picture: CVPixelBuffer, plane: Int) -> (MTLTexture, CVMetalTexture)? {
        var made: CVMetalTexture?
        CVMetalTextureCacheCreateTextureFromImage(
            nil, textures, picture, [kCVMetalTextureUsage: MTLTextureUsage.shaderRead.rawValue] as CFDictionary, plane == 0 ? .r8Unorm : .rg8Unorm,
            CVPixelBufferGetWidthOfPlane(picture, plane), CVPixelBufferGetHeightOfPlane(picture, plane), plane, &made)
        guard let made, let seen = CVMetalTextureGetTexture(made) else { return nil }
        return (seen, made)
    }

    /** Queued: the ten counts of slot `cur` against `prev` and `next`, answered under `id` when the GPU is done. */
    func measure(id: Int, prev: Int, cur: Int, next: Int) {
        inOrder { [self] asked in
            guard let found = pictures(in: [prev, cur, next], asked) else { return }
            let width = found[0].luma.width, height = found[0].luma.height
            guard found.allSatisfy({ $0.luma.width == width && $0.luma.height == height }) else { return fail("pictures of two sizes", asked) }
            let bytes = Self.words * MemoryLayout<UInt32>.stride
            guard let result = locked({ spare.popLast() }) ?? device.makeBuffer(length: bytes, options: .storageModeShared) else { return fail("no memory to measure in", asked) }
            onGPU(asked, { self.encode($0, cur: found[1].luma, prev: found[0].luma, next: found[2].luma, into: result) }, done: { [self] worked in
                let counts = worked ? Array(UnsafeBufferPointer(start: result.contents().assumingMemoryBound(to: UInt32.self), count: Self.words)) : nil
                let told = locked {
                    spare.append(result)
                    guard asked == generation else { return false }
                    news.answers.append((id, counts, width * height))
                    return true
                }
                // the slots may hold other pictures by now: these had to live until here
                withExtendedLifetime(found) {}
                if told { onNews?() }
            })
        }
    }

    /** The three kernels, one after the other: blocks, cells, and the ten words. */
    private func encode(_ work: MTLCommandBuffer, cur: MTLTexture, prev: MTLTexture, next: MTLTexture, into result: MTLBuffer) -> Bool {
        let width = cur.width, height = cur.height
        let blockGrid = grid(width, height, Self.block), cellGrid = grid(width, height, Self.cell)
        if sums?.width != width || sums?.height != height {
            let room = { [device] (grid: MTLSize) in device.makeBuffer(length: grid.width * grid.height * Self.wordsEach * MemoryLayout<UInt32>.stride, options: .storageModePrivate) }
            guard let blocks = room(blockGrid), let cells = room(cellGrid) else { return false }
            sums = (width, height, blocks, cells)
        }
        guard let sums, let encoder = work.makeComputeCommandEncoder() else { return false }
        var size = SIMD2(Int32(width), Int32(height))
        encoder.setBytes(&size, length: MemoryLayout.size(ofValue: size), index: 1)
        encoder.setTextures([cur, prev, next], range: 0..<3)
        encoder.setBuffer(sums.blocks, offset: 0, index: 0)
        dispatch(encoder, blocks, blockGrid)
        encoder.setBuffer(sums.cells, offset: 0, index: 2)
        dispatch(encoder, cells, cellGrid)
        encoder.setBuffer(sums.cells, offset: 0, index: 0)
        encoder.setBuffer(result, offset: 0, index: 2)
        dispatch(encoder, final, MTLSize(width: 1, height: 1, depth: 1))
        encoder.endEncoding()
        return true
    }

    private func grid(_ width: Int, _ height: Int, _ side: Int) -> MTLSize { MTLSize(width: (width + side - 1) / side, height: (height + side - 1) / side, depth: 1) }

    /** At least `threads` threads, in whole groups: older televisions have no others. The kernels leave out what is past the edge. */
    private func dispatch(_ encoder: MTLComputeCommandEncoder, _ pipeline: MTLComputePipelineState, _ threads: MTLSize) {
        let across = min(pipeline.threadExecutionWidth, threads.width)
        let down = min(max(1, pipeline.maxTotalThreadsPerThreadgroup / across), 8, threads.height)
        encoder.setComputePipelineState(pipeline)
        encoder.dispatchThreadgroups(
            MTLSize(width: (threads.width + across - 1) / across, height: (threads.height + down - 1) / down, depth: 1),
            threadsPerThreadgroup: MTLSize(width: across, height: down, depth: 1))
    }

    /**
     * At once: drops every slot and kept picture, every call queued and not yet done, and what `take` had to tell. A
     * bind that waits for its picture gives up without a failure, and what the GPU still answers is not told. What is
     * kept or asked after it stays.
     */
    func reset() {
        let dropped = locked {
            generation += 1
            stopped = false
            news = News()
            defer { slots = slots.map { _ in nil } }
            state.broadcast()
            return slots
        }
        kept.reset()
        // let go of outside the lock
        withExtendedLifetime(dropped) {}
        queue.async { [textures] in CVMetalTextureCacheFlush(textures, 0) }
    }

    /**
     * The app has left the screen (false) or is back on it (true). Off screen the queue stands still, and nothing the
     * system takes away meanwhile is a failure. Say so before the system does, and that it is back only once
     * `VideoOut.resume` has had the lost pictures decoded again.
     */
    func setOnScreen(_ on: Bool) {
        kept.paused = !on
        locked {
            if onScreen, !on { leaves += 1 }
            onScreen = on
            state.broadcast()
        }
    }

    /** What there is to tell since the last call. */
    func take() -> News {
        locked {
            defer { news = News() }
            return news
        }
    }
}
