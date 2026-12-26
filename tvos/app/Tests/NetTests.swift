// SPDX-License-Identifier: LGPL-3.0-or-later
import Network
import XCTest
@testable import Seikou

/** Answers every request on a port of its own with an empty 200, and keeps the head of each. */
private final class Listener: @unchecked Sendable {
    private let listener: NWListener
    private let queue = DispatchQueue(label: "listener")
    private let lock = NSLock()
    private var kept: [String] = []
    var heads: [String] { lock.withLock { kept } }
    var port: UInt16 { listener.port?.rawValue ?? 0 }

    init() throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: parameters)
    }

    func start() async {
        await withCheckedContinuation { (ready: CheckedContinuation<Void, Never>) in
            listener.stateUpdateHandler = { [listener] state in
                guard state == .ready else { return }
                listener.stateUpdateHandler = nil
                ready.resume()
            }
            listener.newConnectionHandler = { [self] connection in
                connection.start(queue: queue)
                read(connection, Data())
            }
            listener.start(queue: queue)
        }
    }

    func stop() { listener.cancel() }

    private func read(_ connection: NWConnection, _ before: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [self] data, _, ended, error in
            let all = before + (data ?? Data())
            let head = String(decoding: all, as: UTF8.self)
            guard head.contains("\r\n\r\n") else {
                if !ended, error == nil { read(connection, all) }
                return
            }
            lock.withLock { kept.append(head) }
            let answer = Data("HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".utf8)
            connection.send(content: answer, completion: .contentProcessed { _ in connection.cancel() })
        }
    }
}

/** The session's token goes out in a header: the system logs the address of a request that fails. */
final class NetTests: XCTestCase {
    private func request(_ address: String) throws -> URLRequest { URLRequest(tokenInHeader: try XCTUnwrap(URL(string: address))) }

    func testTheTokenLeavesTheAddressForTheHeader() throws {
        let r = try request("https://nas.invalid/api/discs/d1/files/BDMV/STREAM/00001.m2ts?t=abc.def")
        XCTAssertEqual(r.url?.absoluteString, "https://nas.invalid/api/discs/d1/files/BDMV/STREAM/00001.m2ts")
        XCTAssertEqual(r.value(forHTTPHeaderField: "Authorization"), "Bearer abc.def")
    }

    func testTheRestOfTheQueryStaysAsItWasAndInOrder() throws {
        for (address, left) in [
            ("https://nas.invalid/a?size=large&t=abc.def", "https://nas.invalid/a?size=large"),
            ("https://nas.invalid/a?t=abc.def&level=1080p&audio=2", "https://nas.invalid/a?level=1080p&audio=2"),
            ("https://nas.invalid/a%20b/%E6%98%9F?z=a%2Bb%26c&t=abc.def&at=1&flag&a=x+y", "https://nas.invalid/a%20b/%E6%98%9F?z=a%2Bb%26c&at=1&flag&a=x+y"),
        ] {
            let r = try request(address)
            XCTAssertEqual(r.url?.absoluteString, left)
            XCTAssertEqual(r.value(forHTTPHeaderField: "Authorization"), "Bearer abc.def")
        }
    }

    func testAnEscapedTokenIsSentAsItIs() throws {
        XCTAssertEqual(try request("https://nas.invalid/a?t=ab%2Fc%3D").value(forHTTPHeaderField: "Authorization"), "Bearer ab/c=")
    }

    func testAnAddressWithNoTokenIsUntouched() throws {
        for address in ["https://nas.invalid/a", "https://nas.invalid/a?", "https://nas.invalid/a?size=large&at=1&T=x", "https://nas.invalid/t=1?x=%2F"] {
            let r = try request(address)
            XCTAssertEqual(r.url?.absoluteString, address)
            XCTAssertNil(r.value(forHTTPHeaderField: "Authorization"))
        }
    }

    /** What the script's `fetch` asks for, as it leaves the app. */
    func testTheScriptsRequestsCarryNoTokenInTheirAddress() async throws {
        let listener = try Listener()
        await listener.start()
        defer { listener.stop() }
        let net = Net()
        let base = "http://127.0.0.1:\(listener.port)"
        for (id, auth) in [(1, ""), (2, "Bearer the.callers")] {
            let answered = expectation(description: "answer \(id)")
            net.onDone = { answered.fulfill() }
            net.start(id, "\(base)/disc\(id)?t=abc.def&level=1080p", range: "bytes=0-9", auth: auth)
            await fulfillment(of: [answered], timeout: 10)
        }
        let heads = listener.heads
        XCTAssertEqual(heads.count, 2)
        XCTAssertTrue(heads[0].hasPrefix("GET /disc1?level=1080p HTTP/1.1\r\n"), heads[0])
        XCTAssertTrue(heads[0].contains("Authorization: Bearer abc.def\r\n"), heads[0])
        XCTAssertTrue(heads[0].contains("Range: bytes=0-9\r\n"), heads[0])
        XCTAssertTrue(heads[1].hasPrefix("GET /disc2?level=1080p HTTP/1.1\r\n"), heads[1])
        XCTAssertTrue(heads[1].contains("Authorization: Bearer the.callers\r\n"), "the caller's own header stays: \(heads[1])")
    }

    /** A picture, from the address the script gives. */
    @MainActor
    func testAPicturesRequestCarriesNoTokenInItsAddress() async throws {
        let listener = try Listener()
        await listener.start()
        defer { listener.stop() }
        let script = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).js")
        defer { try? FileManager.default.removeItem(at: script) }
        try Data("""
        globalThis.act = () => {};
        globalThis.setActive = () => {};
        globalThis.frame = () => {};
        globalThis.idle = () => false;
        globalThis.nextTimerMs = () => -1;
        globalThis.art = (ask, id, size) => hostArt(ask, 'http://127.0.0.1:\(listener.port)/art/' + id + '?size=' + size + '&t=abc.def');
        """.utf8).write(to: script)
        let host = ScriptHost(script: script)
        host.start()
        _ = try await NasArtFetcher(host: host).fetch("a1", large: true)
        let head = try XCTUnwrap(listener.heads.first)
        XCTAssertTrue(head.hasPrefix("GET /art/a1?size=large HTTP/1.1\r\n"), head)
        XCTAssertTrue(head.contains("Authorization: Bearer abc.def\r\n"), head)
    }
}
