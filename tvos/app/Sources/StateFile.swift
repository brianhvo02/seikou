// SPDX-License-Identifier: LGPL-3.0-or-later
#if DEBUG
import SwiftUI

extension Launch {
    /** `--state-file <path>`: shows the view state in that JSON file and never starts the script. */
    static let shownState: ViewState? = {
        guard let path = value("--state-file") else { return nil }
        return read(path)
    }()

    private static func read(_ path: String) -> ViewState? {
        do {
            return try JSONDecoder().decode(ViewState.self, from: Data(contentsOf: URL(fileURLWithPath: path)))
        } catch {
            say("the state file could not be read: \(error)")
            return nil
        }
    }

    /** Has `host` show what the state file holds each time it is written again, as a script's next state would come. */
    @MainActor
    static func follow(_ host: ScriptHost) {
        guard let path = value("--state-file") else { return }
        let written = { (try? FileManager.default.attributesOfItem(atPath: path))?[.modificationDate] as? Date }
        var last = written()
        Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { _ in
            guard let now = written(), now != last else { return }
            last = now
            if let next = read(path) { host.show(next) }
        }
    }

    /** With `--sent <path>` beside `--state-file`, adds `action` to that file, one a line. */
    static func note(_ action: Action) {
        guard shownState != nil, let path = value("--sent"), let line = try? JSONEncoder().encode(action) else { return }
        if !FileManager.default.fileExists(atPath: path) { FileManager.default.createFile(atPath: path, contents: nil) }
        guard let file = FileHandle(forWritingAtPath: path) else { return }
        _ = try? file.seekToEnd()
        try? file.write(contentsOf: line + Data("\n".utf8))
        try? file.close()
    }
}

/** Pictures for a state from a file: a gradient of its own for each id, encoded, so that it costs what a poster does. */
struct DrawnPosters: ArtFetching {
    func fetch(_ id: String, large: Bool) async throws -> Data {
        let n = CGFloat(id.utf8.reduce(0) { ($0 &* 31 &+ Int($1)) % 997 })
        let size = large ? CGSize(width: 460, height: 690) : CGSize(width: 230, height: 345)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        return UIGraphicsImageRenderer(size: size, format: format).jpegData(withCompressionQuality: 0.9) { context in
            let hue = (n * 47).truncatingRemainder(dividingBy: 360) / 360
            let colours = [UIColor(hue: hue, saturation: 0.6, brightness: 0.75, alpha: 1), UIColor(hue: hue + 0.12, saturation: 0.7, brightness: 0.2, alpha: 1)].map(\.cgColor)
            let gradient = CGGradient(colorsSpace: CGColorSpace(name: CGColorSpace.sRGB), colors: colours as CFArray, locations: [0, 1])!
            context.cgContext.drawLinearGradient(gradient, start: .zero, end: CGPoint(x: size.width, y: size.height), options: [])
        }
    }
}

/** Counts the main thread's late frames. With `--frames <path>` beside `--state-file` it writes each second's there. */
@MainActor
final class FrameWatch: NSObject {
    static let shared = FrameWatch()

    struct Seen {
        var frames = 0
        /** Frames that came two frames' time after the one before: one was dropped. */
        var dropped = 0
        /** Frames that came later than that. */
        var hitches = 0
        /** The longest time between two frames, in milliseconds. */
        var longest = 0.0
    }

    private(set) var seen = Seen()
    private var link: CADisplayLink?
    private var last: CFTimeInterval?
    private var said: CFTimeInterval = 0
    private var calls: (() -> Int)?
    private var file: FileHandle?

    func start() {
        stop()
        seen = Seen()
        let link = CADisplayLink(target: self, selector: #selector(frame))
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    @discardableResult
    func stop() -> Seen {
        link?.invalidate()
        (link, last) = (nil, nil)
        return seen
    }

    /** Starts, and writes each second's frames, the app's memory and how many calls the script has had. */
    func report(calls: @escaping () -> Int) {
        guard let path = Launch.value("--frames") else { return }
        FileManager.default.createFile(atPath: path, contents: nil)
        file = FileHandle(forWritingAtPath: path)
        self.calls = calls
        start()
    }

    @objc private func frame(_ link: CADisplayLink) {
        let now = CACurrentMediaTime()
        if let last {
            seen.frames += 1
            seen.longest = max(seen.longest, (now - last) * 1000)
            // whole frames, give or take what the clock says
            switch ((now - last) / link.duration).rounded() {
            case ...1: break
            case 2: seen.dropped += 1
            default: seen.hitches += 1
            }
        }
        last = now
        guard let calls, now - said >= 1 else { return }
        said = now
        let line = "frames \(seen.frames) dropped \(seen.dropped) hitches \(seen.hitches) longest \(String(format: "%.1f", seen.longest)) ms, memory \(Self.memory >> 20) MB, calls \(calls())\n"
        file?.write(Data(line.utf8))
        seen = Seen()
    }

    /** The app's memory as the system counts it, in bytes. */
    nonisolated static var memory: UInt64 {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
        let result = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count) }
        }
        return result == KERN_SUCCESS ? info.phys_footprint : 0
    }
}
#endif
