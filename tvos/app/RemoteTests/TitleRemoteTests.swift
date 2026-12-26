// SPDX-License-Identifier: LGPL-3.0-or-later
import XCTest

/** A title's screen driven by the remote's keys, on the states in title-states.json. */
@MainActor
final class TitleRemoteTests: RemoteTestCase {
    /** The recorded state `name`, with something of it changed. */
    private func start(_ name: String, _ change: (inout [String: Any]) -> Void = { _ in }) throws {
        let file = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "title-states", withExtension: "json"))
        let all = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: [String: Any]])
        var state = try XCTUnwrap(all[name])
        change(&state)
        try launch(state)
    }

    /** The last action sent, which has to be a `kind`. */
    private func lastSent(_ kind: String) throws -> [String: Any] {
        let last = try XCTUnwrap(sent().last)
        XCTAssertEqual(last["do"] as? String, kind)
        return last
    }

    private func isInFocus(_ start: String, line: UInt = #line) {
        XCTAssertTrue(focused.label.hasPrefix(start), "\(focused.label) is in focus, not \(start)", line: line)
    }

    func testStartsAtTheEpisodeToWatchNextFarDownTheList() throws {
        try start("long")
        shot("title-long")
        isInFocus("22, Letter 22, 24 min")
        XCTAssertEqual(focused.value as? String, "54% watched")
        press(.select)
        XCTAssertEqual(try lastSent("episode")["key"] as? String, "anilist:1#two#22")
    }

    func testDownGoesThroughEveryEpisode() throws {
        try start("long") { $0["focus"] = "anilist:1#two#1" }
        isInFocus("1, Low Tide Post, 24 min, Watched")
        for number in 2...26 {
            press(.down)
            isInFocus("\(number), ")
            let frame = focused.frame
            XCTAssertTrue(frame.minY > 240 && frame.maxY < 1080, "\(number) is on screen: \(frame)")
            if number == 12 { shot("title-scrolled") }
        }
        shot("title-last")
        press(.down)
        isInFocus("26, ")
        XCTAssertEqual(try sent().count, 0, "moving about sends nothing")
    }

    func testLeftReachesTheButtonsAndRightComesBack() throws {
        try start("episodes")
        isInFocus("5, The Long Tunnel")
        press(.left)
        isInFocus("Play from episode 1")
        press(.select)
        _ = try lastSent("startOver")
        press(.left)
        isInFocus("Resume episode 5")
        shot("title-main")
        press(.select)
        XCTAssertEqual(try lastSent("continue")["playlistId"] as? String, "00005")
        press(.right, 2)
        XCTAssertTrue(focused.label.contains(" min"), "\(focused.label) is an episode")
    }

    /** From far down a long season: left, up. And down again to the row that was left. */
    func testTheTabsAreTwoMovesFromAnywhereInTheList() throws {
        try start("long")
        isInFocus("22, ")
        press(.left)
        isInFocus("Play from episode 1")
        press(.up)
        isInFocus("Episodes")
        shot("title-long-tabs")
        press(.down)
        isInFocus("22, ")
        press(.left, 2)
        isInFocus("Resume episode 22")
        press(.up)
        isInFocus("Episodes")
        press(.left)
        isInFocus("Play from episode 1")
        press(.up)
        press(.up)
        isInFocus("Season 2")
        press(.down)
        isInFocus("Episodes")
        press(.right)
        isInFocus("Discs")
        press(.down)
        isInFocus("22, ")
        XCTAssertEqual(try sent().count, 0)
        // one row up at a time, each is wholly below the fade
        for number in (15...21).reversed() {
            press(.up)
            isInFocus("\(number), ")
            XCTAssertGreaterThan(focused.frame.minY, 270, "\(number)")
        }
        shot("title-long-up")
    }

    func testTheTabsAreAboveTheButtonsWithAMessageToo() throws {
        try start("lost")
        press(.left)
        isInFocus("UHD, 2023")
        press(.up)
        XCTAssertTrue(focused.label.contains("episode"), focused.label)
        press(.up)
        isInFocus("Episodes")
        press(.up)
        isInFocus("Season 2")
        press(.up)
        isInFocus("Try again")
        press(.down)
        isInFocus("Season 2")
        XCTAssertEqual(try sent().count, 0)
    }

    /** With no buttons the first of what is on the left leads up to the tabs. */
    func testTheTabsAreReachedFromTheLeftWithNothingToPlay() throws {
        func unplayable(_ state: inout [String: Any]) {
            (state["main"], state["second"], state["notPlayable"]) = (NSNull(), NSNull(), "Not playable on Apple TV yet")
        }
        try start("editions", unplayable)
        press(.left)
        isInFocus("UHD, 2023")
        press(.down)
        isInFocus("Blu-ray, 2021")
        press(.up)
        isInFocus("UHD, 2023")
        press(.up)
        isInFocus("Episodes")

        try start("related") { unplayable(&$0); $0["focus"] = "anilist:1#two#8" }
        press(.left)
        XCTAssertTrue(["Salt", "Lant", "Sign"].contains(String(focused.label.prefix(4))), focused.label)
        press(.up)
        isInFocus("Episodes")

        // with nothing on the left at all, left from the list does
        try start("long") { unplayable(&$0); $0["focus"] = "anilist:1#two#22" }
        isInFocus("22, ")
        press(.left)
        isInFocus("Episodes")
        press(.down)
        isInFocus("22, ")
    }

    func testTheTabsAndSeasonsAreReachedAndChosenBySelectAlone() throws {
        try start("episodes")
        press(.up, 5)
        isInFocus("Episodes")
        press(.right)
        isInFocus("Discs")
        shot("title-tabs")
        XCTAssertEqual(try sent().count, 0)
        press(.select)
        XCTAssertEqual(try lastSent("tab")["tab"] as? String, "discs")
        press(.up)
        isInFocus("Season 2")
        press(.left)
        isInFocus("Season 1")
        shot("title-seasons")
        press(.select)
        XCTAssertEqual(try lastSent("season")["id"] as? String, "anilist:1#one")
    }

    func testADiscIsOpenedAndOneThatCannotBeOnlySaysWhy() throws {
        try start("discs") { $0["focus"] = "starfall-2-1" }
        isInFocus("Disc 1, Episodes 1 to 4")
        press(.up)
        isInFocus("Discs")
        press(.down)
        isInFocus("Disc 1")
        press(.select)
        XCTAssertEqual(try lastSent("disc")["key"] as? String, "starfall-2-1")
        press(.down, 3)
        isInFocus("Making of, Extras, Not playable on Apple TV yet")
        shot("title-unplayable")
        press(.select)
        XCTAssertEqual(try sent().count, 1)
    }

    func testAnEditionAndARelatedTitleAreChosen() throws {
        try start("editions")
        // beside the episode in focus is the other edition: coming in lands on the shown one all the same
        press(.left)
        isInFocus("UHD, 2023")
        press(.up)
        XCTAssertTrue(focused.label.contains("episode"), "\(focused.label) is a button above")
        press(.down)
        isInFocus("UHD, 2023")
        press(.down)
        isInFocus("Blu-ray, 2021")
        shot("title-edition")
        press(.select)
        XCTAssertEqual(try lastSent("edition")["key"] as? String, "bd")

        try start("film")
        isInFocus("Play")
        press(.down)
        isInFocus("Salt Road, Movie")
        press(.up)
        isInFocus("Play")
        press(.down)
        isInFocus("Salt Road, Movie")
        press(.right)
        shot("title-related")
        isInFocus("Lantern Road, Series")
        press(.select)
        XCTAssertEqual(try lastSent("openTitle")["id"] as? String, "anilist:5")
    }

    func testTryAgainIsReachedAboveTheSeasons() throws {
        try start("lost")
        press(.up, 5)
        isInFocus("Episodes")
        press(.up, 2)
        isInFocus("Try again")
        shot("title-retry")
        press(.select)
        _ = try lastSent("retry")
        press(.down)
        isInFocus("Season 2")
    }

    /** Menu goes back, also where nothing can be chosen, and never leaves the app. */
    func testMenuGoesBack() throws {
        for (name, change) in [
            ("episodes", { _ in }),
            ("closed", { $0["message"] = NSNull() }),
            ("oneDisc", { $0["main"] = NSNull(); $0["notPlayable"] = "Not playable on Apple TV yet" }),
        ] as [(String, (inout [String: Any]) -> Void)] {
            try start(name, change)
            press(.menu)
            sleep(1)
            XCTAssertEqual(try sent().map { $0["do"] as? String }, ["back"], name)
            XCTAssertEqual(app.state, .runningForeground, name)
        }
    }

    /**
     * From the library to a title and back, with the script running: on the made-up NAS that `NAS` (its API's address)
     * and `CODE` (a pairing code) name, as tvos/tools/standin.ts prints them.
     */
    func testOpensATitleOfTheLibraryAndComesBackToIt() throws {
        let environment = ProcessInfo.processInfo.environment
        guard let nas = environment["NAS"], let code = environment["CODE"] else { throw XCTSkip("no NAS and CODE") }
        app.launchArguments = ["--nas", nas, "--code", code]
        app.launch()
        XCTAssertTrue(app.staticTexts["All titles"].waitForExistence(timeout: 40))
        sleep(3)
        let title = "Starfall Wanderer"
        // what other tests played is in Continue watching, where choosing it plays on
        if app.staticTexts["Continue watching"].exists { press(.down) }
        for _ in 0..<12 where !focused.label.hasPrefix(title) {
            for _ in 0..<6 where !focused.label.hasPrefix(title) { press(.right) }
            if focused.label.hasPrefix(title) { break }
            // on the rail or at the row's end: the next row
            press(.left, 6)
            press(.down)
        }
        isInFocus(title)
        let card = focused.label
        shot("nas-library")
        press(.select)
        let discs = app.buttons["Discs"]
        XCTAssertTrue(discs.waitForExistence(timeout: 20))
        sleep(3)
        shot("nas-episodes")
        // with something begun the title starts at its Resume button
        if !focused.label.hasPrefix("1, ") { press(.right) }
        isInFocus("1, ")
        for _ in 0..<10 where focused.label != "Episodes" { press(.up) }
        press(.right)
        isInFocus("Discs")
        press(.select)
        sleep(1)
        shot("nas-discs")
        isInFocus("Discs")
        press(.down)
        XCTAssertTrue(focused.label.hasSuffix(", Episode 1"), "\(focused.label) is the disc of the first episode")
        press(.menu)
        XCTAssertTrue(app.staticTexts["All titles"].waitForExistence(timeout: 20))
        sleep(2)
        shot("nas-back")
        XCTAssertEqual(focused.label, card)
    }
}
