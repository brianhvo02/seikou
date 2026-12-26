// SPDX-License-Identifier: LGPL-3.0-or-later
import Foundation
import JavaScriptCore

extension URLRequest {
    /**
     * A request for `address`, with the session's token (its query's `t`) in the `Authorization` header instead, which
     * the NAS takes as well: the system logs the whole address of a request that fails. The rest of the address stays as
     * it is. Every request to the NAS is made with this.
     */
    init(tokenInHeader address: URL) {
        guard var parts = URLComponents(url: address, resolvingAgainstBaseURL: true), let items = parts.percentEncodedQueryItems,
              let token = items.first(where: { $0.name == "t" }) else { self.init(url: address); return }
        let rest = items.filter { $0.name != "t" }
        parts.percentEncodedQueryItems = rest.isEmpty ? nil : rest
        self.init(url: parts.url ?? address)
        if let value = token.value?.removingPercentEncoding, !value.isEmpty { setValue("Bearer \(value)", forHTTPHeaderField: "Authorization") }
    }
}

/** HTTP for the script's `fetch`: requests run on the system's session, and the script's thread collects what finished. */
final class Net {
    struct Done { let id: Int; let status: Int; let data: Data; let retryAfter: String }
    private let lock = NSLock()
    private var done: [Done] = []
    private var tasks: [Int: URLSessionDataTask] = [:]
    /** Called (on the session's thread) when a request has finished, to wake the thread that takes it. */
    var onDone: (() -> Void)?
    private let session: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.urlCache = nil
        c.httpMaximumConnectionsPerHost = 6
        c.timeoutIntervalForRequest = 60
        return URLSession(configuration: c)
    }()

    func start(_ id: Int, _ url: String, range: String = "", auth: String = "", body: String = "", method: String = "GET", contentType: String = "") {
        guard let u = URL(string: url) else { finish(Done(id: id, status: 0, data: Data(), retryAfter: "")); return }
        var r = URLRequest(tokenInHeader: u)
        if !range.isEmpty { r.setValue(range, forHTTPHeaderField: "Range") }
        // the caller's own goes before the one from the address
        if !auth.isEmpty { r.setValue(auth, forHTTPHeaderField: "Authorization") }
        r.httpMethod = method
        if !body.isEmpty { r.httpBody = Data(body.utf8) }
        if !contentType.isEmpty { r.setValue(contentType, forHTTPHeaderField: "Content-Type") }
        let task = session.dataTask(with: r) { [weak self] data, response, _ in
            let http = response as? HTTPURLResponse
            self?.finish(Done(id: id, status: http?.statusCode ?? 0, data: data ?? Data(), retryAfter: http?.value(forHTTPHeaderField: "Retry-After") ?? ""))
        }
        lock.lock(); tasks[id] = task; lock.unlock()
        task.resume()
    }

    func cancel(_ id: Int) { lock.lock(); let t = tasks.removeValue(forKey: id); lock.unlock(); t?.cancel() }

    private func finish(_ d: Done) { lock.lock(); let live = tasks.removeValue(forKey: d.id) != nil || d.status == 0; if live { done.append(d) }; lock.unlock(); if live { onDone?() } }

    /**
     * Puts `netStart(id, url, range, authorization, body, method, contentType)` ('' where a request has none of it),
     * `netCancel(id)` and `netTake()` on a context. None of what a request carries is ever logged.
     */
    func install(_ ctx: JSContext) {
        let start: @convention(block) (Int, String, String, String, String, String, String) -> Void = { [self] id, url, range, auth, body, method, contentType in
            self.start(id, url, range: range, auth: auth, body: body, method: method, contentType: contentType)
        }
        let cancel: @convention(block) (Int) -> Void = { [self] in self.cancel($0) }
        let take: @convention(block) () -> [Any] = { [self] in self.take(JSContext.current()!) }
        ctx.setObject(start, forKeyedSubscript: "netStart" as NSString)
        ctx.setObject(cancel, forKeyedSubscript: "netCancel" as NSString)
        ctx.setObject(take, forKeyedSubscript: "netTake" as NSString)
    }

    /** What finished since the last call, as [id, status, bytes, retryAfter] rows; called on the script's thread. */
    func take(_ c: JSContext) -> [Any] {
        lock.lock(); let list = done; done.removeAll(); lock.unlock()
        return list.map { d -> [Any] in
            return [d.id, d.status, uint8Array(d.data, in: c) as Any, d.retryAfter]
        }
    }
}

/** `data` as a script's Uint8Array, over its bytes and not a copy of them. */
func uint8Array(_ data: Data, in c: JSContext) -> JSValue? {
    let held = Unmanaged.passRetained(data as NSData)
    let ref = JSObjectMakeTypedArrayWithBytesNoCopy(c.jsGlobalContextRef, kJSTypedArrayTypeUint8Array, UnsafeMutableRawPointer(mutating: held.takeUnretainedValue().bytes), data.count, { _, held in
        if let held { Unmanaged<NSData>.fromOpaque(held).release() }
    }, held.toOpaque(), nil)
    return JSValue(jsValueRef: ref, in: c)
}
