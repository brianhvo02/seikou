// SPDX-License-Identifier: LGPL-3.0-or-later
import AVFoundation
import XCTest
@testable import Seikou

/** How the ring's frames reach the route's channels (Sources/Player/Audio.swift): no audio session is asked for anything. */
final class AudioOutTests: XCTestCase {
    /** Frames of a ring whose channel `c` of frame `f` is `100 f + c + 1`. */
    private func ring(_ channels: Int, frames: Int = 4) -> [Float] {
        (0..<frames).flatMap { f in (0..<channels).map { c in Float(100 * f + c + 1) } }
    }

    /** What `out` route channels get of `ring`, from frame `at`. */
    private func placed(_ ring: [Float], _ channels: Int, out: Int, place: [Int], fold: [Double]? = nil, at: Int = 0, available: Int? = nil, frames: Int = 4) -> (planes: [[Float]], peak: Float) {
        let capacity = ring.count / channels
        var planes = [[Float]](repeating: [Float](repeating: 0, count: frames), count: out)
        let flat = UnsafeMutablePointer<Float>.allocate(capacity: out * frames)
        flat.initialize(repeating: 0, count: out * frames)
        defer { flat.deallocate() }
        let peak = ring.withUnsafeBufferPointer { r in
            AudioOut.fill((0..<out).map { flat + $0 * frames }, from: r.baseAddress!, at: at, available: available ?? frames,
                          capacity: capacity, ringChannels: channels, place: place, fold: fold)
        }
        for c in 0..<out { planes[c] = Array(UnsafeBufferPointer(start: flat + c * frames, count: frames)) }
        return (planes, peak)
    }

    func testFiveOneOnARouteInTheSameOrderIsUnchanged() {
        let got = placed(ring(6), 6, out: 6, place: [0, 1, 2, 3, 4, 5])
        for c in 0..<6 { XCTAssertEqual(got.planes[c], (0..<4).map { Float(100 * $0 + c + 1) }, "\(c)") }
        XCTAssertEqual(got.peak, 306)
    }

    func testEachChannelGoesWhereItsPlaceSays() {
        // FL FR FC LFE SL SR on a route ordered L R Ls Rs C LFE
        let place = [0, 1, 4, 5, 2, 3]
        let got = placed(ring(6), 6, out: 6, place: place)
        for c in 0..<6 { XCTAssertEqual(got.planes[place[c]][1], Float(101 + c), "\(c)") }
    }

    func testAFoldGivesTheMatrixsSumsOnThePlacedChannels() {
        // 7.1 to 5.1: the sides take the backs as well, at gains of their own here
        var fold = [Double](repeating: 0, count: 6 * 8)
        for (out, ins) in [[(0, 1.0)], [(1, 1.0)], [(2, 1.0)], [(3, 1.0)], [(4, 0.25), (6, 0.75)], [(5, 0.5), (7, 0.5)]].enumerated() {
            for (i, gain) in ins { fold[out * 8 + i] = gain }
        }
        let got = placed(ring(8), 8, out: 6, place: [0, 1, 2, 3, 5, 4], fold: fold)
        XCTAssertEqual(got.planes[0][0], 1)
        XCTAssertEqual(got.planes[3][2], 204)
        XCTAssertEqual(got.planes[5][0], 0.25 * 5 + 0.75 * 7)
        XCTAssertEqual(got.planes[4][0], 0.5 * 6 + 0.5 * 8)
    }

    func testAStereoRingOnAWiderRouteIsItsFrontPair() {
        let got = placed(ring(2), 2, out: 6, place: [0, 1, 2, 3, 4, 5])
        XCTAssertEqual(got.planes[0], [1, 101, 201, 301])
        XCTAssertEqual(got.planes[1], [2, 102, 202, 302])
        for c in 2..<6 { XCTAssertEqual(got.planes[c], [0, 0, 0, 0], "\(c)") }
    }

    func testTheRingWrapsAndWhatItHasNotIsSilence() {
        let got = placed(ring(2), 2, out: 2, place: [0, 1], at: 3, available: 2)
        XCTAssertEqual(got.planes, [[301, 1, 0, 0], [302, 2, 0, 0]])
        XCTAssertEqual(got.peak, 302)
    }

    func testPlayedGoesOnFromWhereItWasWhenTheOutputIsMadeAgain() {
        var count = PlayedCount()
        count.queue(20_000, at: 0)
        XCTAssertEqual(count.played(at: 10_000), 10_000)
        count.rebuild(at: 10_000)
        // the new node's time starts at nothing
        XCTAssertEqual(count.played(at: 0), 10_000)
        count.queue(500, at: 0)
        XCTAssertEqual(count.played(at: 200), 10_200)
        XCTAssertEqual(count.played(at: 900), 10_500)
    }

    func testAGapWithNothingQueuedIsNotCountedAsPlayed() {
        var count = PlayedCount()
        count.queue(100, at: 0)
        count.queue(100, at: 150)
        XCTAssertEqual(count.runOuts, 1)
        XCTAssertEqual(count.gapFrames, 50)
        XCTAssertEqual(count.played(at: 250), 200)
        count.rebuild(at: 250)
        XCTAssertEqual(count.gapFrames, 50)
        XCTAssertEqual(count.played(at: 0), 200)
    }

    /** An output that starts before the script has anything to queue on it: that time is silence, and no run-out. */
    func testTheTimeBeforeTheFirstFramesIsNotCountedAsPlayed() {
        var count = PlayedCount()
        count.queue(100, at: 40)
        XCTAssertEqual(count.played(at: 40), 0)
        XCTAssertEqual(count.played(at: 90), 50)
        XCTAssertEqual(count.played(at: 200), 100)
        XCTAssertEqual(count.runOuts, 0)
    }

    func testANodeWithNoTimeKeepsTheLastItHad() {
        var count = PlayedCount()
        count.queue(20_000, at: 0)
        XCTAssertEqual(count.played(at: 10_000), 10_000)
        // the system stopped the engine: the node has no time, and then another is made
        XCTAssertEqual(count.played(at: nil), 10_000)
        count.queue(500, at: nil)
        count.rebuild(at: nil)
        XCTAssertEqual(count.played(at: nil), 10_000)
        XCTAssertEqual(count.played(at: 200), 10_000)
        count.queue(500, at: 0)
        XCTAssertEqual(count.played(at: 200), 10_200)
    }

    /** What the system says, as a test sets it. */
    private final class FakeSystem {
        var ports = ["HDMI one"], maximum = 8, channels = 8
        /** How many of the next starts of an engine fail. */
        var failing = 0
        var askedStereo = 0, remade = 0, starts = 0
        var lines: [String] = []
        /** The seconds the output goes by, and the node's frames where a test sets them. */
        var now = 100.0
        var frames: Double?
        lazy var system = AudioOut.System(
            ports: { [unowned self] in ports }, maximum: { [unowned self] in maximum }, channels: { [unowned self] in channels },
            start: { [unowned self] engine in
                starts += 1
                if failing > 0 { failing -= 1; throw NSError(domain: "test", code: 1) }
                try engine.start()
            },
            askStereo: { [unowned self] in askedStereo += 1; channels = 2; return nil },
            connect: { engine, node, format in
                engine.attach(node)
                engine.connect(node, to: engine.mainMixerNode, format: format)
            },
            log: { [unowned self] in lines.append($0) },
            now: { [unowned self] in now },
            frames: { [unowned self] in frames ?? AudioOut.System.session.frames($0) })
    }

    private let five = AudioOut.Plan(channels: 6, place: [0, 1, 2, 3, 4, 5], positions: [
        kAudioChannelLabel_Left, kAudioChannelLabel_Right, kAudioChannelLabel_Center, kAudioChannelLabel_LFEScreen,
        kAudioChannelLabel_LeftSurround, kAudioChannelLabel_RightSurround,
    ])

    private func output(_ fake: FakeSystem) -> AudioOut {
        let out = AudioOut(system: fake.system)
        out.onRemake = { fake.remade += 1 }
        addTeardownBlock { out.stop() }
        return out
    }

    private func push(_ out: AudioOut, _ frames: Int = 24_000) {
        let ring = [Float](repeating: 0, count: frames * out.channelsOfRing)
        _ = ring.withUnsafeBufferPointer { out.pushRing($0.baseAddress!, at: 0, available: frames, capacity: frames, frames: frames) }
    }

    func testPlayedNeverGoesBackWhenTheEngineStopsUnderTheOutput() {
        let fake = FakeSystem()
        let out = output(fake)
        push(out)
        Thread.sleep(forTimeInterval: 0.3)
        let before = out.played()
        XCTAssertGreaterThan(before, 0)
        out.engine.stop()
        let stopped = out.played()
        XCTAssertGreaterThanOrEqual(stopped, before)
        XCTAssertFalse(out.started, "an engine the system stopped is put away")
        XCTAssertEqual(fake.remade, 1)
        // nothing is queued until the script has read the route again
        push(out)
        XCTAssertFalse(out.started)
        out.take(.stereo)
        push(out)
        XCTAssertTrue(out.started, out.failure)
        Thread.sleep(forTimeInterval: 0.3)
        XCTAssertGreaterThan(out.played(), stopped)
    }

    func testAMultichannelOutputThatDoesNotStartFallsBackToStereo() {
        let fake = FakeSystem()
        let out = output(fake)
        out.take(five)
        out.configure(ringChannels: 6, fold: nil)
        fake.failing = 1
        let first = out.engine
        push(out)
        XCTAssertTrue(out.started, out.failure)
        XCTAssertEqual(out.failure, "")
        XCTAssertFalse(out.engine === first, "the engine that failed is not used again")
        XCTAssertEqual(out.plan, .stereo)
        XCTAssertEqual(fake.askedStereo, 1)
        XCTAssertEqual(out.channelsToAsk, 2)
        XCTAssertEqual(fake.remade, 1, "the script is told, to fold its ring")
        // the fallback is no change of route
        XCTAssertFalse(out.routeChanged())
    }

    func testAnOutputThatFailedGetsANewEngine() {
        let fake = FakeSystem()
        let out = output(fake)
        fake.failing = 1
        let first = out.engine
        push(out)
        XCTAssertFalse(out.started)
        XCTAssertNotEqual(out.failure, "")
        XCTAssertFalse(out.engine === first)
        XCTAssertEqual(fake.askedStereo, 0)
    }

    func testARouteChangeCountsOnlyWhereTheOutputWouldBeAnother() {
        let fake = FakeSystem()
        let out = output(fake)
        out.take(five)
        out.configure(ringChannels: 6, fold: nil)
        fake.channels = 6
        XCTAssertFalse(out.routeChanged())
        fake.ports = ["HDMI two"]
        XCTAssertTrue(out.routeChanged())
        out.take(five)
        fake.maximum = 2
        XCTAssertTrue(out.routeChanged())
        out.take(five)
        // the channels a running output holds were taken away: it is made again, and may ask for them
        fake.maximum = 8
        XCTAssertTrue(out.routeChanged())
        fake.channels = 6
        out.take(five)
        push(out)
        XCTAssertTrue(out.started, out.failure)
        fake.channels = 2
        XCTAssertTrue(out.routeChanged())
        XCTAssertEqual(out.channelsToAsk, 8)
        // before the script has read the route there is no output to take them from: the same change is not counted again
        XCTAssertFalse(out.routeChanged())
    }

    func testARouteWhoseOutputsBothFailIsAskedForStereoOnlyUntilADiscOpens() {
        let fake = FakeSystem()
        let out = output(fake)
        out.take(five)
        fake.failing = 2
        push(out)
        XCTAssertFalse(out.started)
        XCTAssertNotEqual(out.failure, "")
        XCTAssertEqual(fake.starts, 2)
        XCTAssertEqual(out.channelsToAsk, 2)
        XCTAssertEqual(fake.remade, 0, "there is nothing to play on, so the script is not told")
        // what the script reads next neither forgets the failure nor takes the wide plan
        out.take(five)
        XCTAssertEqual(out.plan, .stereo)
        XCTAssertNotEqual(out.failure, "")
        for _ in 0..<5 { push(out); _ = out.played() }
        XCTAssertFalse(out.routeChanged())
        XCTAssertEqual(fake.starts, 2)
        out.release()
        XCTAssertEqual(out.channelsToAsk, 8)
        out.take(five)
        fake.failing = 2
        for _ in 0..<5 { push(out) }
        XCTAssertEqual(fake.starts, 4, "one try of each at the next disc")
    }

    func testAnEngineStoppedAgainAndAgainOnOneRouteIsLeftStopped() {
        let fake = FakeSystem()
        let out = output(fake)
        for _ in 0..<8 {
            out.take(.stereo)
            push(out)
            if out.started { out.engine.stop() }
            _ = out.played()
        }
        XCTAssertEqual(fake.starts, 4)
        XCTAssertEqual(fake.remade, 3)
        XCTAssertNotEqual(out.failure, "")
        XCTAssertEqual(out.channelsToAsk, 8, "a stereo output's stops say nothing against more channels")
        // another route is another count
        fake.ports = ["HDMI two"]
        XCTAssertTrue(out.routeChanged())
        XCTAssertEqual(out.channelsToAsk, 8)
        out.take(.stereo)
        push(out)
        XCTAssertTrue(out.started, out.failure)
    }

    /** Stops the stereo output until it is no longer made again at once. */
    private func stopTooOften(_ out: AudioOut) {
        for _ in 0..<4 {
            out.take(.stereo)
            push(out)
            out.engine.stop()
            _ = out.played()
        }
        XCTAssertNotEqual(out.failure, "")
    }

    func testAStereoOutputStoppedTooOftenIsTriedAgainEverySecondUntilItPlays() {
        let fake = FakeSystem()
        let out = output(fake)
        stopTooOften(out)
        let starts = fake.starts, remade = fake.remade, lines = fake.lines.count
        fake.now += 0.9
        for _ in 0..<5 { _ = out.played(); push(out) }
        XCTAssertEqual(fake.starts, starts, "not before a second has passed")
        // the script hands nothing over once its lead is full: asking what has played is enough
        fake.failing = 100
        for _ in 0..<100 {
            fake.now += 1
            for _ in 0..<5 { _ = out.played() }
        }
        XCTAssertEqual(fake.starts, starts + 100)
        XCTAssertEqual(fake.remade, remade, "the route is not read for a try that fails")
        XCTAssertEqual(fake.askedStereo, 0, "nor waited for")
        XCTAssertEqual(fake.lines.count, lines + 3, "one line in 30 s: \(fake.lines)")
        fake.now += 1
        let before = out.played()
        XCTAssertTrue(out.started)
        XCTAssertEqual(out.failure, "")
        XCTAssertEqual(fake.remade, remade + 1, "the script is told, as what it handed over was dropped")
        // which is after it has read the route
        push(out)
        out.take(.stereo)
        push(out)
        Thread.sleep(forTimeInterval: 0.3)
        XCTAssertGreaterThan(out.played(), before)
    }

    func testARetriedOutputThatIsStoppedAgainWaitsAndSaysLittle() {
        let fake = FakeSystem()
        let out = output(fake)
        stopTooOften(out)
        let starts = fake.starts, lines = fake.lines.count
        for i in 0..<25 {
            fake.now += 1
            _ = out.played()
            XCTAssertTrue(out.started, "\(i)")
            // told, or stopped before it was told
            if i % 2 == 0 { out.take(.stereo) }
            out.engine.stop()
            for _ in 0..<5 { _ = out.played(); push(out) }
            XCTAssertFalse(out.started, "\(i)")
            var told = 0
            out.ifAwaited { told += 1 }
            XCTAssertEqual(told, 0, "a script is not told to read a route for an output that is gone")
        }
        XCTAssertEqual(fake.starts, starts + 25)
        XCTAssertEqual(fake.lines.count, lines, "\(fake.lines)")
    }

    func testAStereoOutputThatDoesNotStartIsTriedAgain() {
        let fake = FakeSystem()
        let out = output(fake)
        out.take(five)
        out.configure(ringChannels: 6, fold: nil)
        fake.failing = 2
        push(out)
        XCTAssertNotEqual(out.failure, "")
        fake.now += 1
        _ = out.played()
        XCTAssertTrue(out.started)
        XCTAssertEqual(out.plan, .stereo)
        XCTAssertEqual(fake.remade, 1, "the script has yet to fold its ring for stereo")
        XCTAssertEqual(fake.askedStereo, 1)
    }

    func testStopsAreForgottenAfterThirtySecondsPlayed() {
        let fake = FakeSystem()
        let out = output(fake)
        fake.frames = 0
        out.configure(ringChannels: 6, fold: nil)
        func start() {
            out.take(five)
            push(out, 40 * 48_000)
            XCTAssertTrue(out.started)
            XCTAssertEqual(out.plan, five)
        }
        func stopped(after seconds: Double) {
            fake.frames = seconds * 48_000
            _ = out.played()
            out.engine.stop()
            _ = out.played()
            fake.frames = 0
        }
        start()
        for _ in 1...3 { stopped(after: 29); start() }
        // 29 s after the third stop, the fourth would be one too many: a second later the three are forgotten
        for _ in 1...3 { stopped(after: 30); start() }
        XCTAssertEqual(out.channelsToAsk, 8)
        XCTAssertEqual(fake.lines.filter { $0.contains("forgotten") }.count, 3)
        for _ in 1...2 { stopped(after: 29); start() }
        stopped(after: 29)
        XCTAssertEqual(out.channelsToAsk, 2)
    }

    /** The engine found stopped as sound is handed over, not as the script asks what has played. */
    func testAPushThatFindsTheEngineStoppedStartsNothingBeforeTheScriptHasReadTheRoute() {
        let fake = FakeSystem()
        let out = output(fake)
        out.configure(ringChannels: 6, fold: nil)
        for stop in 1...4 {
            out.take(five)
            push(out)
            XCTAssertEqual(out.plan, five, "\(stop)")
            out.engine.stop()
            push(out)
            XCTAssertFalse(out.started, "\(stop)")
            XCTAssertEqual(fake.remade, stop)
        }
        XCTAssertEqual(fake.starts, 4)
        out.take(five)
        push(out)
        XCTAssertTrue(out.started)
        XCTAssertEqual(out.plan, .stereo)
    }

    func testAMultichannelOutputTheSystemStopsIsMadeAgainInMultichannel() {
        let fake = FakeSystem()
        let out = output(fake)
        out.take(five)
        out.configure(ringChannels: 6, fold: nil)
        push(out)
        XCTAssertTrue(out.started, out.failure)
        out.engine.stop()
        _ = out.played()
        XCTAssertEqual(fake.remade, 1)
        XCTAssertEqual(out.channelsToAsk, 8)
        out.take(five)
        XCTAssertEqual(out.plan, five)
        push(out)
        XCTAssertTrue(out.started, out.failure)
        XCTAssertEqual(out.plan.channels, 6)
        XCTAssertEqual(fake.askedStereo, 0)
    }

    func testAMultichannelOutputStoppedFourTimesIsPlayedInStereo() {
        let fake = FakeSystem()
        let out = output(fake)
        out.configure(ringChannels: 6, fold: nil)
        for stop in 1...4 {
            out.take(five)
            XCTAssertEqual(out.plan, five, "\(stop)")
            push(out)
            out.engine.stop()
            _ = out.played()
        }
        XCTAssertEqual(fake.remade, 4)
        XCTAssertEqual(out.channelsToAsk, 2)
        XCTAssertEqual(out.failure, "")
        XCTAssertEqual(fake.lines.filter { $0.contains("stereo") }.count, 1, "\(fake.lines)")
        // the stereo output has its own three remakes before it is left stopped
        for _ in 0..<6 {
            out.take(five)
            XCTAssertEqual(out.plan, .stereo)
            push(out)
            if out.started { out.engine.stop() }
            _ = out.played()
        }
        XCTAssertEqual(fake.starts, 8)
        XCTAssertEqual(fake.remade, 7)
        XCTAssertNotEqual(out.failure, "")
        // another disc asks for the loudspeakers again
        out.release()
        XCTAssertEqual(out.channelsToAsk, 8)
    }

    func testChannelsTakenFromARunningOutputAgainAndAgainLeaveItInStereo() {
        let fake = FakeSystem()
        let out = output(fake)
        out.configure(ringChannels: 6, fold: nil)
        for _ in 1...4 {
            fake.channels = 6
            out.take(five)
            push(out)
            fake.channels = 2
            XCTAssertTrue(out.routeChanged())
        }
        XCTAssertEqual(out.channelsToAsk, 2)
        out.take(five)
        XCTAssertEqual(out.plan, .stereo)
    }

    func testComingBackTriesAgainAfterARestartThatFailed() {
        let fake = FakeSystem()
        let out = output(fake)
        out.take(.stereo)
        push(out)
        // the system stops the engine, and the session cannot be had while the interruption lasts
        out.engine.stop()
        _ = out.played()
        out.take(.stereo)
        fake.failing = 1
        push(out)
        XCTAssertFalse(out.started)
        XCTAssertNotEqual(out.failure, "")
        out.resume()
        XCTAssertEqual(out.failure, "")
        XCTAssertEqual(out.channelsToAsk, 8)
        XCTAssertEqual(fake.remade, 2)
        out.take(.stereo)
        push(out)
        XCTAssertTrue(out.started, out.failure)
        // an output that runs is left as it is
        let engine = out.engine
        out.resume()
        XCTAssertTrue(out.engine === engine)
        XCTAssertEqual(fake.remade, 2)
    }

    func testAnOutputStoppedWhileTheAppWasAwayIsMadeAgainOnTheSameRoute() {
        let fake = FakeSystem()
        let out = output(fake)
        out.take(.stereo)
        push(out)
        out.engine.stop()
        out.resume()
        XCTAssertFalse(out.started)
        XCTAssertEqual(out.channelsToAsk, 8, "a stop that goes with leaving the app refuses nothing")
        XCTAssertEqual(fake.remade, 1)
    }

    func testARouteReadMeanwhileIsNotReadAgainForTheSameRemake() {
        let fake = FakeSystem()
        let out = output(fake)
        out.take(.stereo)
        push(out)
        out.engine.stop()
        _ = out.played()
        var told = 0
        out.ifAwaited { told += 1 }
        XCTAssertEqual(told, 1)
        // a change of route has the script read it before the call of the remake comes
        out.take(.stereo)
        out.ifAwaited { told += 1 }
        XCTAssertEqual(told, 1)
    }

    func testAnExceptionOfTheSystemsIsCaught() {
        XCTAssertNil(SeikouCatch {})
        let caught = SeikouCatch { NSException(name: .invalidArgumentException, reason: "a format it does not take").raise() }
        XCTAssertEqual(caught, "NSInvalidArgumentException: a format it does not take")
    }

    /** The mixer between the player and the output passes each channel of a described layout through to the same one. */
    func testTheGraphPassesEachChannelOfADescribedLayoutThrough() throws {
        for positions in [
            [kAudioChannelLabel_Left, kAudioChannelLabel_Right, kAudioChannelLabel_LeftSurround, kAudioChannelLabel_RightSurround,
             kAudioChannelLabel_Center, kAudioChannelLabel_LFEScreen],
            [kAudioChannelLabel_Left, kAudioChannelLabel_Right, kAudioChannelLabel_Center, kAudioChannelLabel_LFEScreen,
             kAudioChannelLabel_RearSurroundLeft, kAudioChannelLabel_RearSurroundRight, kAudioChannelLabel_LeftSurround, kAudioChannelLabel_RightSurround],
        ] {
            let format = AudioOut.format(of: positions)
            XCTAssertEqual(Int(format.channelCount), positions.count)
            let engine = AVAudioEngine(), node = AVAudioPlayerNode()
            try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 512)
            AudioOut.connect(engine, node, format)
            try engine.start()
            let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 512))
            buffer.frameLength = 512
            for c in 0..<positions.count { for i in 0..<512 { buffer.floatChannelData![c][i] = Float(c + 1) / 16 } }
            node.scheduleBuffer(buffer, completionHandler: nil)
            node.play()
            let out = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: engine.manualRenderingFormat, frameCapacity: 512))
            XCTAssertEqual(try engine.renderOffline(512, to: out), .success)
            for c in 0..<positions.count { XCTAssertEqual(out.floatChannelData![c][300], Float(c + 1) / 16, accuracy: 1e-4, "\(positions.count) channels, \(c)") }
            engine.stop()
        }
    }
}
