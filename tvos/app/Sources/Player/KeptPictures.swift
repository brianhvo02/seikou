// SPDX-License-Identifier: LGPL-3.0-or-later
import CoreVideo
import Foundation

/** Where a decoded picture goes: to the screen in display order, to the kept pictures, or nowhere (decoded for the pictures after it). */
enum PictureRoute { case show, keep, discard }

/**
 * Decoded pictures by their time, for the deinterlacer: wanted from the moment their unit is handed to the decoder, so
 * that whoever needs one can tell a picture on its way from one that will never come. For any thread.
 */
final class KeptPictures {
    private enum State { case awaited, failed, here(CVPixelBuffer) }

    private let changed = NSCondition()
    private var pictures: [Double: State] = [:]
    private var resets = 0
    private var waits = false

    private func locked<T>(_ body: () -> T) -> T {
        changed.lock()
        defer { changed.unlock() }
        return body()
    }

    /** The unit of `us` has gone to the decoder. */
    func want(_ us: Double) { locked { pictures[us] = .awaited } }

    /** The decoder's answer for `us`: its picture, or nil when it failed. Ignored unless wanted. */
    func arrived(_ us: Double, _ picture: CVPixelBuffer?) {
        locked {
            guard case .awaited = pictures[us], picture != nil || !waits else { return }
            pictures[us] = picture.map { .here($0) } ?? .failed
            changed.broadcast()
        }
    }

    /**
     * The picture of `us`, waiting up to `timeout` for it; it is no longer kept. Nil when it failed, never came, is not
     * wanted, or `reset` ran meanwhile. With `era`, what `era` was when the picture was asked for, a reset since then
     * counts too: another stream may have a picture at the same time.
     */
    func take(_ us: Double, timeout: TimeInterval = 2, era asked: Int? = nil) -> CVPixelBuffer? {
        locked {
            let of = asked ?? resets
            var until = Date(timeIntervalSinceNow: timeout)
            while of == resets, case .awaited = pictures[us] {
                if waits {
                    changed.wait()
                    until = Date(timeIntervalSinceNow: timeout)
                } else if !changed.wait(until: until), !waits { break }
            }
            guard of == resets, case .here(let picture) = pictures.removeValue(forKey: us) else { return nil }
            return picture
        }
    }

    /** The picture of `us` is not wanted, whether or not it has come. */
    func forget(_ us: Double) {
        locked {
            pictures[us] = nil
            changed.broadcast()
        }
    }

    /** Drops everything, and wakes whoever waits in `take`. */
    func reset() {
        locked {
            pictures.removeAll()
            resets += 1
            changed.broadcast()
        }
    }

    /**
     * Set while the app is off screen, where the system takes the decoder away: a picture that fails is still awaited, to
     * be decoded again, and `take` waits for as long as it lasts, then its whole timeout.
     */
    var paused: Bool {
        get { locked { waits } }
        set {
            locked {
                waits = newValue
                changed.broadcast()
            }
        }
    }

    /** Counts the resets, for `take`. */
    var era: Int { locked { resets } }

    /** Whether the picture of `us` is wanted and has not come. */
    func awaits(_ us: Double) -> Bool {
        locked { if case .awaited = pictures[us] { true } else { false } }
    }

    /** Pictures held now. */
    var count: Int {
        locked { pictures.values.reduce(0) { if case .here = $1 { $0 + 1 } else { $0 } } }
    }
}
