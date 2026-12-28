// SPDX-License-Identifier: LGPL-3.0-or-later
import AVFoundation
import JavaScriptCore
import XCTest
@testable import Seikou

/** Where the engine's surround channels go on a sound route (Sources/Player/AudioRoute.swift). */
final class AudioRouteTests: XCTestCase {
    private let L = kAudioChannelLabel_Left, R = kAudioChannelLabel_Right, C = kAudioChannelLabel_Center, LFE = kAudioChannelLabel_LFEScreen
    private let Ls = kAudioChannelLabel_LeftSurround, Rs = kAudioChannelLabel_RightSurround
    private let Rls = kAudioChannelLabel_RearSurroundLeft, Rrs = kAudioChannelLabel_RearSurroundRight
    private let unknown = kAudioChannelLabel_Unknown

    private func place(_ given: Int, _ labels: [UInt32], tag: UInt32 = 0) -> [Int]? {
        AudioRoute.place(RouteReport(maximum: given, given: given, tag: tag, labels: labels, port: "HDMI"))
    }

    func testFiveOneInTheEnginesOrder() {
        XCTAssertEqual(place(6, [L, R, C, LFE, Ls, Rs]), [0, 1, 2, 3, 4, 5])
    }

    func testFiveOneInAnotherOrder() {
        XCTAssertEqual(place(6, [L, R, Ls, Rs, C, LFE]), [0, 1, 4, 5, 2, 3])
    }

    /** The ring's 7.1 is FL FR FC LFE BL BR SL SR: the back pair before the side pair. */
    func testSevenOneWithBackAndSidePairs() {
        XCTAssertEqual(place(8, [L, R, C, LFE, Ls, Rs, Rls, Rrs]), [0, 1, 2, 3, 6, 7, 4, 5])
        XCTAssertEqual(place(8, [L, R, C, LFE, Rls, Rrs, Ls, Rs]), [0, 1, 2, 3, 4, 5, 6, 7])
    }

    func testRearLabelledSurroundsTakeTheSides() {
        XCTAssertEqual(place(6, [L, R, C, LFE, Rls, Rrs]), [0, 1, 2, 3, 4, 5])
        XCTAssertEqual(place(6, [Rls, Rrs, L, R, C, LFE]), [2, 3, 4, 5, 0, 1])
    }

    func testUnlabelledChannelsAreNotPlaced() {
        XCTAssertNil(place(6, Array(repeating: unknown, count: 6)))
        XCTAssertNil(place(6, []))
        XCTAssertNil(place(6, [L, R, C, LFE, Ls, unknown]))
    }

    func testADocumentedTagSaysTheOrderWhereNoLabelsDo() {
        XCTAssertEqual(place(6, [], tag: kAudioChannelLayoutTag_MPEG_5_1_A), [0, 1, 2, 3, 4, 5])
        XCTAssertEqual(place(6, [], tag: kAudioChannelLayoutTag_MPEG_5_1_B), [0, 1, 4, 5, 2, 3])
        XCTAssertEqual(place(6, [], tag: kAudioChannelLayoutTag_MPEG_5_1_C), [0, 2, 1, 5, 3, 4])
        XCTAssertEqual(place(6, [], tag: kAudioChannelLayoutTag_MPEG_5_1_D), [1, 2, 0, 5, 3, 4])
        XCTAssertEqual(place(6, [], tag: kAudioChannelLayoutTag_WAVE_5_1_B), [0, 1, 2, 3, 4, 5])
        XCTAssertEqual(place(8, [], tag: kAudioChannelLayoutTag_MPEG_7_1_C), [0, 1, 2, 3, 6, 7, 4, 5])
        XCTAssertEqual(place(8, [], tag: kAudioChannelLayoutTag_WAVE_7_1), [0, 1, 2, 3, 4, 5, 6, 7])
        XCTAssertEqual(place(6, Array(repeating: unknown, count: 6), tag: kAudioChannelLayoutTag_MPEG_5_1_A), [0, 1, 2, 3, 4, 5])
    }

    /** A tag says nothing where a channel's label says otherwise. */
    func testATagThatALabelContradictsIsNotPlaced() {
        XCTAssertNil(place(6, [L, R, Ls, Rs, unknown, unknown], tag: kAudioChannelLayoutTag_MPEG_5_1_A))
        XCTAssertNil(place(6, [unknown, unknown, unknown, unknown, Rls, Rrs], tag: kAudioChannelLayoutTag_MPEG_5_1_A))
        // labels for some of the channels only
        XCTAssertNil(place(6, [L, R], tag: kAudioChannelLayoutTag_MPEG_5_1_A))
        // those that agree take nothing from the tag
        XCTAssertEqual(place(6, [L, R, unknown, unknown, Ls, Rs], tag: kAudioChannelLayoutTag_MPEG_5_1_A), [0, 1, 2, 3, 4, 5])
    }

    func testOtherTagsAreNotPlaced() {
        XCTAssertNil(place(8, [], tag: kAudioChannelLayoutTag_MPEG_7_1_A))
        XCTAssertNil(place(8, [], tag: kAudioChannelLayoutTag_DiscreteInOrder | 8))
        // a tag for another count than the route's
        XCTAssertNil(place(8, [], tag: kAudioChannelLayoutTag_MPEG_5_1_A))
    }

    func testOnlySixAndEightChannelsArePlaced() {
        XCTAssertNil(place(4, [L, R, Ls, Rs]))
        XCTAssertNil(place(2, [L, R]))
        XCTAssertNil(place(7, [L, R, C, LFE, Ls, Rs, Rls]))
    }

    func testADuplicateOrMissingPositionIsNotPlaced() {
        XCTAssertNil(place(6, [L, L, C, LFE, Ls, Rs]))
        XCTAssertNil(place(6, [L, R, C, LFE, Ls, Rrs]))
        XCTAssertNil(place(8, [L, R, C, LFE, Ls, Rs, kAudioChannelLabel_LeftCenter, kAudioChannelLabel_RightCenter]))
        // fewer labels than channels
        XCTAssertNil(place(8, [L, R, C, LFE, Ls, Rs], tag: kAudioChannelLayoutTag_MPEG_7_1_C))
    }

    /** The report of a route whose ports name no loudspeaker, with the engine's output describing them. */
    private func described(_ given: Int, _ described: [UInt32], labels: [UInt32]? = nil, tag: UInt32 = 0, engine: Int? = nil,
                           engineTag: UInt32? = kAudioChannelLayoutTag_UseChannelDescriptions) -> [Int]? {
        var report = RouteReport(maximum: given, given: given, tag: tag, labels: labels ?? [unknown, unknown], port: "HDMI")
        report.engineChannels = engine ?? given
        report.engineTag = engineTag
        report.described = described
        return AudioRoute.place(report)
    }

    func testTheEnginesDescriptionsPlaceWhereThePortsLabelsDoNot() {
        XCTAssertEqual(described(8, [L, R, C, LFE, Ls, Rs, Rls, Rrs]), [0, 1, 2, 3, 6, 7, 4, 5])
        XCTAssertEqual(described(6, [L, R, Ls, Rs, C, LFE], labels: []), [0, 1, 4, 5, 2, 3])
        XCTAssertEqual(described(6, [L, R, C, LFE, Ls, Rs], labels: Array(repeating: unknown, count: 6)), [0, 1, 2, 3, 4, 5])
        // the ports' labels agree where they say anything
        XCTAssertEqual(described(6, [L, R, C, LFE, Ls, Rs], labels: [L, R, unknown, unknown, unknown, unknown]), [0, 1, 2, 3, 4, 5])
    }

    /** What a receiver on HDMI was reported as: ports that list two or six channels and name none, and no tag. */
    func testAReceiversReportIsPlacedByItsDescriptions() {
        XCTAssertEqual([L, R, LFE, C, Ls, Rs, Rls, Rrs], [1, 2, 4, 3, 5, 6, 33, 34])
        for listed in [2, 6] {
            XCTAssertEqual(described(8, [1, 2, 4, 3, 5, 6, 33, 34], labels: Array(repeating: unknown, count: listed), engineTag: 0), [0, 1, 3, 2, 6, 7, 4, 5], "\(listed)")
        }
    }

    func testDescriptionsThatAreNotCertainAreNotPlaced() {
        let order = [L, R, C, LFE, Ls, Rs]
        XCTAssertNil(described(6, []))
        XCTAssertNil(described(8, order))
        XCTAssertNil(described(6, [L, R, C, LFE, Ls, unknown]))
        XCTAssertNil(described(6, [L, L, C, LFE, Ls, Rs]))
        XCTAssertNil(described(6, order, engine: 2))
        XCTAssertNil(described(6, order, engineTag: kAudioChannelLayoutTag_DiscreteInOrder | 6))
        XCTAssertNil(described(6, order, engineTag: nil))
    }

    func testDescriptionsThatAnotherSourceContradictsAreNotPlaced() {
        let order = [L, R, C, LFE, Ls, Rs]
        XCTAssertNil(described(6, order, labels: [R, L, unknown, unknown, unknown, unknown]))
        // a known label of a list that does not have every channel cannot be matched to one
        XCTAssertNil(described(6, order, labels: [L, R]))
        XCTAssertNil(described(6, order, tag: kAudioChannelLayoutTag_MPEG_5_1_B))
        XCTAssertEqual(described(6, order, tag: kAudioChannelLayoutTag_MPEG_5_1_A), [0, 1, 2, 3, 4, 5])
    }

    /** Ports that name every channel, against an engine's output that names every one otherwise: stereo. */
    func testLabelledPortsThatTheEnginesOutputOrdersOtherwiseAreNotPlaced() {
        let ports = [L, R, C, LFE, Ls, Rs]
        XCTAssertNil(described(6, [L, R, Ls, Rs, C, LFE], labels: ports))
        XCTAssertNil(described(6, [L, R, C, LFE, Rls, Rrs], labels: ports))
        XCTAssertEqual(described(6, ports, labels: ports), [0, 1, 2, 3, 4, 5])
        // an output that does not name every channel says nothing against them
        XCTAssertEqual(described(6, [L, R, unknown, unknown, unknown, unknown], labels: ports), [0, 1, 2, 3, 4, 5])
        XCTAssertEqual(described(6, [L, R], labels: ports, engine: 2), [0, 1, 2, 3, 4, 5])
    }

    func testTheWaitForTheRouteEndsWhenItIsThereOrAfterHalfASecond() {
        var asked = 0
        let there = AudioRoute.wait { asked += 1; return asked == 3 }
        XCTAssertTrue(there.settled)
        XCTAssertEqual(asked, 3)
        XCTAssertGreaterThanOrEqual(there.waited, 100)
        let never = AudioRoute.wait { false }
        XCTAssertFalse(never.settled)
        XCTAssertGreaterThanOrEqual(never.waited, 500)
    }

    /** A layout with these descriptions, or this bitmap, as the system hands one over. */
    private func layout(tag: AudioChannelLayoutTag, bitmap: UInt32 = 0, labels: [UInt32] = []) throws -> AVAudioChannelLayout {
        let head = try XCTUnwrap(MemoryLayout<AudioChannelLayout>.offset(of: \.mChannelDescriptions))
        let size = head + max(1, labels.count) * MemoryLayout<AudioChannelDescription>.stride
        let raw = UnsafeMutableRawPointer.allocate(byteCount: size, alignment: MemoryLayout<AudioChannelLayout>.alignment)
        defer { raw.deallocate() }
        raw.initializeMemory(as: UInt8.self, repeating: 0, count: size)
        let made = raw.bindMemory(to: AudioChannelLayout.self, capacity: 1)
        made.pointee.mChannelLayoutTag = tag
        made.pointee.mChannelBitmap = AudioChannelBitmap(rawValue: bitmap)
        made.pointee.mNumberChannelDescriptions = UInt32(labels.count)
        let each = (raw + head).assumingMemoryBound(to: AudioChannelDescription.self)
        for (i, label) in labels.enumerated() { each[i].mChannelLabel = label }
        return AVAudioChannelLayout(layout: made)
    }

    func testALayoutsDescriptionsAndBitmapAreRead() throws {
        let described = AudioRoute.order(of: try layout(tag: kAudioChannelLayoutTag_UseChannelDescriptions, labels: [L, R, C, LFE, Ls, Rs]))
        XCTAssertEqual(described.described, [L, R, C, LFE, Ls, Rs])
        XCTAssertEqual(described.bitmap, 0)
        let mapped = AudioRoute.order(of: try layout(tag: kAudioChannelLayoutTag_UseChannelBitmap, bitmap: 0x3F))
        XCTAssertEqual(mapped.described, [])
        XCTAssertEqual(mapped.bitmap, 0x3F)
        XCTAssertEqual(AudioRoute.order(of: try layout(tag: kAudioChannelLayoutTag_MPEG_5_1_A)).described, [])
    }

    func testTheReportSaysWhatTheEnginesOutputHas() {
        let report = AudioRoute.report()
        let engine = AVAudioEngine()
        let format = withExtendedLifetime(engine) { engine.outputNode.outputFormat(forBus: 0) }
        XCTAssertGreaterThan(report.engineChannels, 0)
        XCTAssertEqual(report.engineChannels, Int(format.channelCount))
        XCTAssertEqual(report.engineTag, format.channelLayout?.layoutTag)
        XCTAssertEqual(report.described.count, Int(format.channelLayout?.layout.pointee.mNumberChannelDescriptions ?? 0))
        XCTAssertGreaterThanOrEqual(report.waited, 0)
        XCTAssertTrue(report.settled)
    }

    /** The simulator's route is stereo: it is read, asking breaks nothing, and the sound still starts. */
    func testTheScriptReadsTheSimulatorsRoute() throws {
        let ctx = try XCTUnwrap(JSContext())
        installPlayerNatives(ctx)
        // an output an earlier test started is put away, so the route is asked for its channels
        AudioOut.shared.release()
        XCTAssertFalse(AudioOut.shared.started)
        let told = try XCTUnwrap(ctx.evaluateScript("JSON.stringify(audioRoute())")?.toString())
        let route = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(told.utf8)) as? [String: Any])
        XCTAssertEqual(route["channels"] as? Int, 2, told)
        XCTAssertEqual(route["given"] as? Int, 2, told)
        XCTAssertGreaterThanOrEqual(try XCTUnwrap(route["maximum"] as? Int), 2, told)
        XCTAssertNotNil(route["tag"] as? Int, told)
        XCTAssertNotNil(route["labels"] as? [Int], told)
        XCTAssertFalse(try XCTUnwrap(route["port"] as? String).isEmpty, told)
        XCTAssertEqual(route["note"] as? String, "", told)
        XCTAssertGreaterThan(try XCTUnwrap(route["engineChannels"] as? Int), 0, told)
        XCTAssertNotNil(route["engineTag"], told)
        XCTAssertNotNil(route["described"] as? [Int], told)
        XCTAssertNotNil(route["bitmap"] as? Int, told)
        XCTAssertNotNil(route["waited"] as? Int, told)
        XCTAssertNil(ctx.exception)
        print("route in the simulator: \(told)")
        ctx.evaluateScript("audioOutputConfigure(2, null)")
        XCTAssertEqual(ctx.evaluateScript("audioPushRing(new Float32Array(2048), 0, 0, 1024, 1024)")?.toDouble(), 0)
        XCTAssertTrue(AudioOut.shared.started, AudioOut.shared.failure)
        XCTAssertEqual(ctx.evaluateScript("audioRoute().note")?.toString(), "not asked: the sound is playing")
        // put away, the route is asked again
        ctx.evaluateScript("audioOutputRelease()")
        XCTAssertFalse(AudioOut.shared.started)
        XCTAssertEqual(ctx.evaluateScript("audioRoute().note")?.toString(), "")
        XCTAssertEqual(ctx.evaluateScript("audioPushRing(new Float32Array(2048), 0, 0, 1024, 1024)")?.toDouble(), 0)
        // the same route is no change; a ring too short for the channels it was configured with is not read
        XCTAssertFalse(AudioOut.shared.routeChanged())
        ctx.evaluateScript("audioOutputConfigure(6, null)")
        XCTAssertEqual(ctx.evaluateScript("audioPushRing(new Float32Array(2048).fill(1), 0, 8, 1024, 1024)")?.toDouble(), 0)
        XCTAssertEqual(ctx.evaluateScript("audioPushRing(new Float32Array(6144).fill(0.5), 0, 8, 1024, 1024)")?.toDouble(), 0.5)
        ctx.evaluateScript("audioOutputConfigure(2, null)")
    }
}
