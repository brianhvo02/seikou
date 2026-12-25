// SPDX-License-Identifier: LGPL-3.0-or-later
import Foundation
import JavaScriptCore

/** HTTP for the script's `fetch`: requests run on the system's session, and the script's thread collects what finished. */
final class Net {
    static let shared = Net()
    struct Done { let id: Int; let status: Int; let data: Data; let retryAfter: String }
    private let lock = NSLock()
    private var done: [Done] = []
    private var tasks: [Int: URLSessionDataTask] = [:]
    /** Called (on the session's thread) when a request has finished: Java's thread is woken by it. */
    var onDone: (() -> Void)?
    private let session: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.httpMaximumConnectionsPerHost = 6
        c.timeoutIntervalForRequest = 60
        return URLSession(configuration: c)
    }()

    func start(_ id: Int, _ url: String, range: String, auth: String, body: String = "") {
        guard let u = URL(string: url) else { finish(Done(id: id, status: 0, data: Data(), retryAfter: "")); return }
        var r = URLRequest(url: u)
        if !range.isEmpty { r.setValue(range, forHTTPHeaderField: "Range") }
        if !auth.isEmpty { r.setValue(auth, forHTTPHeaderField: "Authorization") }
        if !body.isEmpty { r.httpMethod = "POST"; r.httpBody = Data(body.utf8); r.setValue("application/json", forHTTPHeaderField: "Content-Type") }
        let task = session.dataTask(with: r) { [weak self] data, response, _ in
            let http = response as? HTTPURLResponse
            self?.finish(Done(id: id, status: http?.statusCode ?? 0, data: data ?? Data(), retryAfter: http?.value(forHTTPHeaderField: "Retry-After") ?? ""))
        }
        lock.lock(); tasks[id] = task; lock.unlock()
        task.resume()
    }

    func cancel(_ id: Int) { lock.lock(); let t = tasks.removeValue(forKey: id); lock.unlock(); t?.cancel() }

    private func finish(_ d: Done) { lock.lock(); let live = tasks.removeValue(forKey: d.id) != nil || d.status == 0; if live { done.append(d) }; lock.unlock(); if live { onDone?() } }

    /** What finished since the last call, as [id, status, bytes, retryAfter] rows; called on the script's thread. */
    func take(_ c: JSContext) -> [Any] {
        lock.lock(); let list = done; done.removeAll(); lock.unlock()
        return list.map { d -> [Any] in
            let held = Unmanaged.passRetained(d.data as NSData)
            let ref = JSObjectMakeTypedArrayWithBytesNoCopy(c.jsGlobalContextRef, kJSTypedArrayTypeUint8Array, UnsafeMutableRawPointer(mutating: held.takeUnretainedValue().bytes), d.data.count, { _, ctx in
                if let ctx = ctx { Unmanaged<NSData>.fromOpaque(ctx).release() }
            }, held.toOpaque(), nil)
            return [d.id, d.status, JSValue(jsValueRef: ref, in: c) as Any, d.retryAfter]
        }
    }
}
