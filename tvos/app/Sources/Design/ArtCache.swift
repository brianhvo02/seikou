// SPDX-License-Identifier: LGPL-3.0-or-later
import CryptoKit
import SwiftUI

/** Where a picture's bytes come from. */
protocol ArtFetching: Sendable {
    /** The bytes of the picture `id`; it throws when there is none to be had. */
    func fetch(_ id: String, large: Bool) async throws -> Data
}

/**
 * The NAS's pictures: the script says where one is (`ScriptHost.artAddress`), and it is fetched from there. The address
 * carries the session's token, so nothing here keeps it, logs it or lets the system's URL cache write it down, and the
 * request sends the token in a header (`URLRequest(tokenInHeader:)`), as the system logs addresses.
 */
struct NasArtFetcher: ArtFetching, @unchecked Sendable {
    let host: ScriptHost
    private static let session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.urlCache = nil
        configuration.timeoutIntervalForResource = 30
        return URLSession(configuration: configuration)
    }()

    func fetch(_ id: String, large: Bool) async throws -> Data {
        guard let address = await host.artAddress(id, large: large) else { throw URLError(.resourceUnavailable) }
        let (data, response) = try await Self.session.data(for: URLRequest(tokenInHeader: address))
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
        return data
    }
}

/** The folder of pictures. They are written off the cache's actor, and none that was on its way when it was cleared. */
private final class ArtDisk: @unchecked Sendable {
    private let directory: URL
    private let lock = NSLock()
    private var clears = 0

    init(directory: URL) { self.directory = directory }

    /** Writes `data` as `name`, unless the folder has been cleared more than `clears` times. */
    func write(_ data: Data, as name: String, ifClears clears: Int) {
        // only the move into place holds the lock: several pictures are written at once
        let written = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        guard (try? data.write(to: written)) != nil else { return }
        let moved = lock.withLock {
            guard self.clears == clears else { return false }
            try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            return rename(written.path, directory.appendingPathComponent(name).path) == 0
        }
        if !moved { try? FileManager.default.removeItem(at: written) }
    }

    func clear() {
        lock.withLock {
            clears += 1
            try? FileManager.default.removeItem(at: directory)
        }
    }
}

/**
 * Pictures by art id and size: held in memory, else read from disk, else fetched, a few at a time. Nothing is
 * remembered of a failure, so a picture that did not come is asked for again when it next comes on screen. One that
 * everybody who asked has stopped waiting for (their tasks are cancelled) before its fetch began is not fetched.
 */
actor ArtCache {
    static let fetchesAtOnce = 4

    private let fetcher: ArtFetching
    private let directory: URL
    private let disk: ArtDisk
    private let decode: @Sendable (Data) -> UIImage?
    // NSCache locks for itself
    private nonisolated(unsafe) let memory = NSCache<NSString, UIImage>()
    /** A picture on its way. */
    private final class Coming {
        var task: Task<UIImage?, Never>?
        /** How many wait for it. */
        var wanted = 0
    }

    /** Pictures on their way, so that two cards showing one picture fetch it once. */
    private var coming: [String: Coming] = [:]
    private var fetching = 0
    /** How many times `clear` was called. */
    private var clears = 0
    private var queue: [(coming: Coming, turn: CheckedContinuation<Bool, Never>)] = []

    static var defaultDirectory: URL {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("art", isDirectory: true)
    }

    /** The picture in `data`, ready to draw; nil when it is none. */
    static let decode: @Sendable (Data) -> UIImage? = { data in
        UIImage(data: data).flatMap { $0.preparingForDisplay() ?? $0 }
    }

    init(fetcher: ArtFetching, directory: URL = ArtCache.defaultDirectory, decode: @escaping @Sendable (Data) -> UIImage? = ArtCache.decode) {
        self.fetcher = fetcher
        self.directory = directory
        disk = ArtDisk(directory: directory)
        self.decode = decode
        // about two hundred posters, ten screens of the library; the system holds a copy of each it has drawn besides
        memory.totalCostLimit = 64 << 20
    }

    /** The picture if it is in memory, for a view to draw it at once. */
    nonisolated func held(_ id: String, large: Bool) -> UIImage? {
        memory.object(forKey: key(id, large) as NSString)
    }

    /** The picture, or nil when there is none to be had now. */
    func image(_ id: String, large: Bool) async -> UIImage? {
        if let image = held(id, large: large) { return image }
        let key = key(id, large)
        let one = coming[key] ?? Coming()
        one.wanted += 1
        let task = one.task ?? Task { await load(id, large: large, one) }
        one.task = task
        coming[key] = one
        return await withTaskCancellationHandler {
            let image = await task.value
            if coming[key] === one { coming[key] = nil }
            return image
        } onCancel: {
            Task { await self.leave(one, key) }
        }
    }

    /** One that waited for a picture does no more: when it was the last and the fetch has not begun, there is none. */
    private func leave(_ one: Coming, _ key: String) {
        one.wanted -= 1
        guard one.wanted == 0, let place = queue.firstIndex(where: { $0.coming === one }) else { return }
        // who asks from now on is not given this one's nothing
        if coming[key] === one { coming[key] = nil }
        queue.remove(at: place).turn.resume(returning: false)
    }

    /** Forgets every picture, in memory and on disk; whoever waits for one gets none. For the end of a pairing. */
    func clear() {
        memory.removeAllObjects()
        // a load that is no longer in here keeps nothing (`load`)
        coming = [:]
        let waiting = queue
        queue = []
        for one in waiting { one.turn.resume(returning: false) }
        clears += 1
        disk.clear()
    }

    private nonisolated func key(_ id: String, _ large: Bool) -> String {
        "\(large ? "large" : "small") \(id)"
    }

    private func load(_ id: String, large: Bool, _ one: Coming) async -> UIImage? {
        let key = key(id, large)
        // the id comes from the NAS: hashed, it can name nothing but a file here
        let file = directory.appendingPathComponent(SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined())
        let decode = decode
        let kept = await Task.detached { () -> UIImage? in
            guard let data = try? Data(contentsOf: file) else { return nil }
            return decode(data)
        }.value
        // cleared since
        guard coming[key] === one else { return nil }
        if let kept { return keep(kept, key) }

        guard await takeTurn(one) else {
            if coming[key] === one { coming[key] = nil }
            return nil
        }
        let data = try? await fetcher.fetch(id, large: large)
        endTurn()
        guard let data, coming[key] === one else { return nil }
        let (disk, clears) = (disk, clears)
        let image = await Task.detached { () -> UIImage? in
            guard let image = decode(data) else { return nil }
            disk.write(data, as: file.lastPathComponent, ifClears: clears)
            return image
        }.value
        guard let image, coming[key] === one else { return nil }
        return keep(image, key)
    }

    private func keep(_ image: UIImage, _ key: String) -> UIImage {
        let bytes = image.cgImage.map { $0.bytesPerRow * $0.height } ?? 0
        memory.setObject(image, forKey: key as NSString, cost: bytes)
        return image
    }

    /** Waits for a turn to fetch; false when nobody wants the picture any more. */
    private func takeTurn(_ one: Coming) async -> Bool {
        if one.wanted == 0 { return false }
        if fetching < Self.fetchesAtOnce {
            fetching += 1
            return true
        }
        // whoever ends a turn hands it over, so the count stays
        return await withCheckedContinuation { queue.append((one, $0)) }
    }

    private func endTurn() {
        if queue.isEmpty {
            fetching -= 1
        } else {
            queue.removeFirst().turn.resume(returning: true)
        }
    }
}

private struct ArtCacheKey: EnvironmentKey {
    static let defaultValue: ArtCache? = nil
}

extension EnvironmentValues {
    /** The pictures `ArtImage` draws from; without one every picture is its placeholder. */
    var artCache: ArtCache? {
        get { self[ArtCacheKey.self] }
        set { self[ArtCacheKey.self] = newValue }
    }
}
