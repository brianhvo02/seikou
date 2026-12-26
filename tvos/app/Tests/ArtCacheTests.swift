// SPDX-License-Identifier: LGPL-3.0-or-later
import SwiftUI
import XCTest
@testable import Seikou

/** Stands for the NAS: counts what is asked of it, can hold fetches open, and can fail them. */
private actor FakeFetcher: ArtFetching {
    private(set) var asked: [String] = []
    private(set) var running = 0
    private(set) var most = 0
    private var answer: Data?
    private var held = false
    private var waiting: [CheckedContinuation<Void, Never>] = []

    init(answer: Data?) { self.answer = answer }

    func give(_ data: Data?) { answer = data }

    func hold() { held = true }

    func release() {
        held = false
        waiting.forEach { $0.resume() }
        waiting = []
    }

    func fetch(_ id: String, large: Bool) async throws -> Data {
        asked.append("\(id) \(large ? "large" : "small")")
        running += 1
        most = max(most, running)
        if held { await withCheckedContinuation { waiting.append($0) } }
        running -= 1
        guard let answer else { throw URLError(.fileDoesNotExist) }
        return answer
    }
}

private final class Flags: @unchecked Sendable {
    private let lock = NSLock()
    private var seen: [Bool] = []
    func add(_ value: Bool) { lock.withLock { seen.append(value) } }
    var all: [Bool] { lock.withLock { seen } }
}

final class ArtCacheTests: XCTestCase {
    private var directory: URL!
    private var png: Data!

    override func setUp() {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        png = gradientPoster().pngData()
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: directory)
    }

    private var files: [String] { (try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? [] }

    func testAPictureIsFetchedOnceThenHeldInMemory() async {
        let fetcher = FakeFetcher(answer: png)
        let cache = ArtCache(fetcher: fetcher, directory: directory)
        XCTAssertNil(cache.held("a1", large: false))
        let first = await cache.image("a1", large: false)
        let second = await cache.image("a1", large: false)
        XCTAssertNotNil(first)
        XCTAssertTrue(first === second)
        XCTAssertTrue(cache.held("a1", large: false) === first)
        let asked = await fetcher.asked
        XCTAssertEqual(asked, ["a1 small"])
    }

    func testAnotherRunReadsItFromDiskUnderAHashOfItsId() async {
        _ = await ArtCache(fetcher: FakeFetcher(answer: png), directory: directory).image("secret-art-id", large: false)
        XCTAssertEqual(files.count, 1)
        XCTAssertFalse(files[0].contains("secret-art-id"))
        XCTAssertEqual(files[0].count, 64)
        let fetcher = FakeFetcher(answer: nil)
        let image = await ArtCache(fetcher: fetcher, directory: directory).image("secret-art-id", large: false)
        XCTAssertNotNil(image)
        let asked = await fetcher.asked
        XCTAssertEqual(asked, [])
    }

    func testTheTwoSizesAreKeptApart() async {
        let fetcher = FakeFetcher(answer: png)
        let cache = ArtCache(fetcher: fetcher, directory: directory)
        _ = await cache.image("a1", large: false)
        _ = await cache.image("a1", large: true)
        let asked = await fetcher.asked
        XCTAssertEqual(asked, ["a1 small", "a1 large"])
        XCTAssertEqual(files.count, 2)
    }

    func testAsksForOnePictureAtOnceShareItsFetch() async {
        let fetcher = FakeFetcher(answer: png)
        await fetcher.hold()
        let cache = ArtCache(fetcher: fetcher, directory: directory)
        async let one = cache.image("a1", large: false)
        async let two = cache.image("a1", large: false)
        try? await Task.sleep(for: .milliseconds(100))
        await fetcher.release()
        let both = await (one, two)
        XCTAssertNotNil(both.0)
        XCTAssertNotNil(both.1)
        let asked = await fetcher.asked
        XCTAssertEqual(asked.count, 1)
    }

    func testAtMostFourFetchesRunAtOnce() async {
        let fetcher = FakeFetcher(answer: png)
        await fetcher.hold()
        let cache = ArtCache(fetcher: fetcher, directory: directory)
        let all = (0..<10).map { i in Task { await cache.image("a\(i)", large: false) } }
        try? await Task.sleep(for: .milliseconds(200))
        let running = await fetcher.running
        XCTAssertEqual(running, 4)
        await fetcher.release()
        for task in all {
            let image = await task.value
            XCTAssertNotNil(image)
        }
        let most = await fetcher.most
        XCTAssertEqual(most, 4)
    }

    /** A grid scrolled past quickly: the cards that left no longer want theirs, and the ones on screen come at once. */
    func testPicturesNobodyWaitsForAreNotFetched() async {
        let fetcher = FakeFetcher(answer: png)
        await fetcher.hold()
        let cache = ArtCache(fetcher: fetcher, directory: directory)
        let passed = (0..<300).map { i in Task { await cache.image("a\(i)", large: false) } }
        try? await Task.sleep(for: .milliseconds(300))
        passed.forEach { $0.cancel() }
        let shown = Task { await cache.image("shown", large: false) }
        // one that left and came back
        let back = Task { await cache.image("a200", large: false) }
        try? await Task.sleep(for: .milliseconds(200))
        await fetcher.release()
        let images = await (shown.value, back.value)
        XCTAssertNotNil(images.0)
        XCTAssertNotNil(images.1)
        for task in passed { _ = await task.value }
        let asked = await fetcher.asked
        XCTAssertEqual(asked.count, 6, "the four under way, and the two wanted")
    }

    func testAPictureOneStillWaitsForIsFetched() async {
        let fetcher = FakeFetcher(answer: png)
        await fetcher.hold()
        let cache = ArtCache(fetcher: fetcher, directory: directory)
        let busy = (0..<4).map { i in Task { await cache.image("b\(i)", large: false) } }
        try? await Task.sleep(for: .milliseconds(100))
        let gone = Task { await cache.image("a1", large: false) }
        let waits = Task { await cache.image("a1", large: false) }
        try? await Task.sleep(for: .milliseconds(100))
        gone.cancel()
        try? await Task.sleep(for: .milliseconds(100))
        await fetcher.release()
        let image = await waits.value
        XCTAssertNotNil(image)
        for task in busy { _ = await task.value }
    }

    func testAFailedFetchGivesNothingAndIsTriedAgain() async {
        let fetcher = FakeFetcher(answer: nil)
        let cache = ArtCache(fetcher: fetcher, directory: directory)
        let failed = await cache.image("a1", large: false)
        XCTAssertNil(failed)
        XCTAssertEqual(files, [])
        await fetcher.give(png)
        let again = await cache.image("a1", large: false)
        XCTAssertNotNil(again)
        let asked = await fetcher.asked
        XCTAssertEqual(asked.count, 2)
    }

    func testWhatIsNoPictureIsNotKept() async {
        let fetcher = FakeFetcher(answer: Data("not a picture".utf8))
        let cache = ArtCache(fetcher: fetcher, directory: directory)
        let none = await cache.image("a1", large: false)
        XCTAssertNil(none)
        XCTAssertEqual(files, [])
        await fetcher.give(png)
        let image = await cache.image("a1", large: false)
        XCTAssertNotNil(image)
    }

    func testABrokenFileIsFetchedAgain() async throws {
        _ = await ArtCache(fetcher: FakeFetcher(answer: png), directory: directory).image("a1", large: false)
        try Data("torn".utf8).write(to: directory.appendingPathComponent(files[0]))
        let fetcher = FakeFetcher(answer: png)
        let image = await ArtCache(fetcher: fetcher, directory: directory).image("a1", large: false)
        XCTAssertNotNil(image)
        let asked = await fetcher.asked
        XCTAssertEqual(asked.count, 1)
    }

    func testClearingForgetsWhatIsInMemoryAndOnDisk() async {
        let fetcher = FakeFetcher(answer: png)
        let cache = ArtCache(fetcher: fetcher, directory: directory)
        _ = await cache.image("a1", large: false)
        await cache.clear()
        XCTAssertNil(cache.held("a1", large: false))
        XCTAssertFalse(FileManager.default.fileExists(atPath: directory.path))
        await fetcher.give(nil)
        let gone = await cache.image("a1", large: false)
        XCTAssertNil(gone)
        await fetcher.give(png)
        let again = await cache.image("a1", large: false)
        XCTAssertNotNil(again)
        XCTAssertEqual(files.count, 1)
    }

    /** What was on its way or waiting for its turn belongs to the pairing that ended. */
    func testClearingKeepsNothingThatWasOnItsWay() async {
        let fetcher = FakeFetcher(answer: png)
        await fetcher.hold()
        let cache = ArtCache(fetcher: fetcher, directory: directory)
        let before = (0..<6).map { i in Task { await cache.image("a\(i)", large: false) } }
        try? await Task.sleep(for: .milliseconds(200))
        await cache.clear()
        // the same picture asked for anew is fetched anew
        let after = Task { await cache.image("a0", large: false) }
        try? await Task.sleep(for: .milliseconds(100))
        await fetcher.release()
        for task in before {
            let image = await task.value
            XCTAssertNil(image)
        }
        let image = await after.value
        XCTAssertNotNil(image)
        XCTAssertEqual(files.count, 1)
        let asked = await fetcher.asked
        XCTAssertEqual(asked.count, 5, "the four under way, and the one asked for since")
    }

    /** Unpairing, here or on the NAS, always leads to the pairing screen. */
    @MainActor
    func testThePairingScreenClearsThePictures() async throws {
        let cache = ArtCache(fetcher: FakeFetcher(answer: png), directory: directory)
        _ = await cache.image("a1", large: false)
        let show = { (state: ViewState) in
            let view = RootView().environmentObject(ScriptHost(state: state)).environment(\.artCache, cache)
            let window = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first.map { UIWindow(windowScene: $0) } ?? UIWindow()
            window.rootViewController = UIHostingController(rootView: view)
            window.isHidden = false
            return window
        }
        let other = show(.starting(message: nil))
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertEqual(files.count, 1)
        other.isHidden = true
        let pairing = show(.pair(busy: false, error: nil))
        for _ in 0..<50 where !files.isEmpty { try await Task.sleep(for: .milliseconds(100)) }
        XCTAssertEqual(files, [])
        XCTAssertNil(cache.held("a1", large: false))
        pairing.isHidden = true
    }

    @MainActor
    func testPicturesAreDecodedOffTheMainThread() async {
        let onMain = Flags()
        let decode: @Sendable (Data) -> UIImage? = { data in
            onMain.add(Thread.isMainThread)
            return ArtCache.decode(data)
        }
        // once as fetched, once as read from disk
        _ = await ArtCache(fetcher: FakeFetcher(answer: png), directory: directory, decode: decode).image("a1", large: false)
        _ = await ArtCache(fetcher: FakeFetcher(answer: nil), directory: directory, decode: decode).image("a1", large: false)
        XCTAssertEqual(onMain.all, [false, false])
    }
}
