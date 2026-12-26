// SPDX-License-Identifier: LGPL-3.0-or-later
import XCTest
@testable import Seikou

/**
 * The Swift half of the screen contract against the samples the TypeScript half is typed by (js/fixtures/
 * view-states.ts, written to view-states.json by `npm run tvos:states`): what crosses over must lose nothing.
 */
final class ContractTests: XCTestCase {
    private func samples(_ kind: String) throws -> [[String: Any]] {
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "view-states", withExtension: "json"))
        let all = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        return try XCTUnwrap(all[kind] as? [[String: Any]])
    }

    /** `value` without its nulls: Swift leaves a missing value out where the script writes null. */
    private func bare(_ value: Any) -> Any {
        if let object = value as? [String: Any] { return object.filter { !($0.value is NSNull) }.mapValues(bare) }
        if let list = value as? [Any] { return list.map(bare) }
        return value
    }

    /** Decodes `sample`, encodes it again, and holds the two against each other. */
    private func roundTrip<T: Codable>(_ type: T.Type, _ sample: [String: Any]) throws -> T {
        let value = try JSONDecoder().decode(type, from: JSONSerialization.data(withJSONObject: sample))
        let again = try JSONSerialization.jsonObject(with: JSONEncoder().encode(value))
        XCTAssertEqual(bare(again) as? NSDictionary, bare(sample) as? NSDictionary)
        return value
    }

    func testEveryScreenKeepsAllTheScriptSays() throws {
        let states = try samples("states")
        XCTAssertFalse(states.isEmpty)
        for sample in states {
            let state = try roundTrip(ViewState.self, sample)
            XCTAssertEqual(state.screen, sample["screen"] as? String)
        }
    }

    func testEveryActionIsWrittenAsTheScriptReadsIt() throws {
        // every action as the app makes it; the switch in `name` does not compile while one is missing there
        let made: [Action] = [
            .pair(code: "ABCD-EFGH"), .unpair, .openTitle(id: "t1"), .season(id: "s1"), .tab(tab: .discs), .edition(key: "x"),
            .episode(key: "e1"), .disc(key: "d1"), .continue(discKey: "d1", playlistId: "00001"), .resume, .startOver, .play,
            .level(level: "original"), .back, .retry, .key(key: .playPause, phase: .down), .scrub(timeUs: 500_000_000),
            .seek(timeUs: 500_000_000), .endScrub, .skipChapter(forward: true), .chapter(index: 1), .sound(track: 2),
            .subtitle(track: 1), .panel(tab: .subtitles), .popup, .topMenu, .hideControls, .stop, .keepPlaying,
        ]
        let expected = try samples("actions")
        XCTAssertEqual(made.map(name), expected.compactMap { $0["do"] as? String })
        for (action, sample) in zip(made, expected) {
            let written = try JSONSerialization.jsonObject(with: JSONEncoder().encode(action)) as? NSDictionary
            XCTAssertEqual(written, sample as NSDictionary)
            XCTAssertEqual(name(try roundTrip(Action.self, sample)), name(action))
        }
    }

    /** The script tells no subtitles from a track by the null, which must not be left out. */
    func testNoSubtitlesIsWrittenAsNull() throws {
        let written = try JSONSerialization.jsonObject(with: JSONEncoder().encode(Action.subtitle(track: nil))) as? NSDictionary
        XCTAssertEqual(written, ["do": "subtitle", "track": NSNull()])
    }

    private func name(_ action: Action) -> String {
        switch action {
        case .pair: "pair"
        case .unpair: "unpair"
        case .openTitle: "openTitle"
        case .season: "season"
        case .tab: "tab"
        case .edition: "edition"
        case .episode: "episode"
        case .disc: "disc"
        case .continue: "continue"
        case .resume: "resume"
        case .startOver: "startOver"
        case .play: "play"
        case .level: "level"
        case .back: "back"
        case .retry: "retry"
        case .key: "key"
        case .scrub: "scrub"
        case .seek: "seek"
        case .endScrub: "endScrub"
        case .skipChapter: "skipChapter"
        case .chapter: "chapter"
        case .sound: "sound"
        case .subtitle: "subtitle"
        case .panel: "panel"
        case .popup: "popup"
        case .topMenu: "topMenu"
        case .hideControls: "hideControls"
        case .stop: "stop"
        case .keepPlaying: "keepPlaying"
        }
    }
}
