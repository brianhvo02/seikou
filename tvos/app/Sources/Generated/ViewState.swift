// SPDX-License-Identifier: LGPL-3.0-or-later
// Generated from tvos/js/view-state.ts by `npm run tvos:states`. Do not edit by hand.

enum SeasonTab: String, Codable {
    case episodes
    case discs
}

struct Art: Codable {
    let id: String
}

struct Lead: Codable {
    let titleId: String
    let name: String
    let nameJa: String?
    let facts: [String]
    let badges: [String]
    let left: LeadLeft?
    let art: Art?
}

struct LeadLeft: Codable {
    let line: String
    let percent: Double?
}

struct Card: Codable {
    let id: String
    let name: String
    let nameJa: String?
    let poster: Art?
    let action: Action
}

struct EpisodeRow: Codable {
    let key: String
    let number: String
    let name: String
    let length: String
    let percent: Double?
    let seen: Bool
    let note: String?
    let action: Action
}

struct DiscRow: Codable {
    let key: String
    let label: String
    let holds: String?
    let action: Action?
    let note: String?
}

struct PlayerBar: Codable {
    let title: String
    let line: String?
    let timeUs: Double
    let time: String
    let durationUs: Double
    let length: String
    let chapterStarts: [Double]
    let canSeek: Bool
    let chapter: PlayerBarChapter?
    let scrub: PlayerBarScrub?
    let scan: PlayerBarScan?
    let buttons: [PlayerBarButton]
    let masked: String
    let mayHide: Bool
}

struct PlayerBarChapter: Codable {
    let name: String
    let back: Bool
    let forward: Bool
}

struct PlayerBarScrub: Codable {
    let timeUs: Double
    let time: String
    let chapter: String?
}

struct PlayerBarScan: Codable {
    let forward: Bool
    let rate: String
}

struct PlayerBarButton: Codable {
    let key: String
    let label: String
    let available: Bool
    let action: Action
}

enum PanelTab: String, Codable {
    case chapters
    case sound
    case subtitles
    case quality
}

struct PanelRow: Codable {
    let key: String
    let label: String
    let detail: String?
    let shown: Bool
    let available: Bool
    let action: Action
}

struct PlayerPanel: Codable {
    let tab: PanelTab
    let inList: Bool
    let tabs: [PlayerPanelTab]
}

struct PlayerPanelTab: Codable {
    let tab: PanelTab
    let label: String
    let empty: String?
    let groups: [PlayerPanelTabGroup]
}

struct PlayerPanelTabGroup: Codable {
    let heading: String?
    let rows: [PanelRow]
}

struct PlayerAsk: Codable {
    let heading: String
    let line: String?
    let choices: [PlayerAskChoice]
}

struct PlayerAskChoice: Codable {
    let key: String
    let label: String
    let action: Action
}

indirect enum ViewState: Codable {
    case starting(message: String?)
    case pair(busy: Bool, error: String?)
    case library(who: String, message: String?, continuing: [Card], titles: [Card], letters: [LibraryLetter], leads: [String: Lead], idle: [String], focus: String?)
    case title(lead: Lead, main: TitleMain?, second: TitleSecond?, notPlayable: String?, seasons: [TitleSeason], related: [TitleRelated], tabs: [SeasonTab], tab: SeasonTab, episodes: [EpisodeRow], discs: [DiscRow], editions: [TitleEdition], focus: String?, message: String?)
    case preflight(under: ViewState, heading: String, sub: String, choices: [PreflightChoice], focus: String?, quality: [PreflightQuality], status: PreflightStatus, busy: String?, message: String?)
    case playing(paused: Bool, menuUp: Bool, busy: String?, message: String?, bar: PlayerBar?, panel: PlayerPanel?, ask: PlayerAsk?)

    private enum CodingKeys: String, CodingKey {
        case screen
        case message
        case busy
        case error
        case who
        case continuing
        case titles
        case letters
        case leads
        case idle
        case focus
        case lead
        case main
        case second
        case notPlayable
        case seasons
        case related
        case tabs
        case tab
        case episodes
        case discs
        case editions
        case under
        case heading
        case sub
        case choices
        case quality
        case status
        case paused
        case menuUp
        case bar
        case panel
        case ask
    }

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        let tag = try values.decode(String.self, forKey: .screen)
        switch tag {
        case "starting":
            self = .starting(
                message: try values.decodeIfPresent(String.self, forKey: .message)
            )
        case "pair":
            self = .pair(
                busy: try values.decode(Bool.self, forKey: .busy),
                error: try values.decodeIfPresent(String.self, forKey: .error)
            )
        case "library":
            self = .library(
                who: try values.decode(String.self, forKey: .who),
                message: try values.decodeIfPresent(String.self, forKey: .message),
                continuing: try values.decode([Card].self, forKey: .continuing),
                titles: try values.decode([Card].self, forKey: .titles),
                letters: try values.decode([LibraryLetter].self, forKey: .letters),
                leads: try values.decode([String: Lead].self, forKey: .leads),
                idle: try values.decode([String].self, forKey: .idle),
                focus: try values.decodeIfPresent(String.self, forKey: .focus)
            )
        case "title":
            self = .title(
                lead: try values.decode(Lead.self, forKey: .lead),
                main: try values.decodeIfPresent(TitleMain.self, forKey: .main),
                second: try values.decodeIfPresent(TitleSecond.self, forKey: .second),
                notPlayable: try values.decodeIfPresent(String.self, forKey: .notPlayable),
                seasons: try values.decode([TitleSeason].self, forKey: .seasons),
                related: try values.decode([TitleRelated].self, forKey: .related),
                tabs: try values.decode([SeasonTab].self, forKey: .tabs),
                tab: try values.decode(SeasonTab.self, forKey: .tab),
                episodes: try values.decode([EpisodeRow].self, forKey: .episodes),
                discs: try values.decode([DiscRow].self, forKey: .discs),
                editions: try values.decode([TitleEdition].self, forKey: .editions),
                focus: try values.decodeIfPresent(String.self, forKey: .focus),
                message: try values.decodeIfPresent(String.self, forKey: .message)
            )
        case "preflight":
            self = .preflight(
                under: try values.decode(ViewState.self, forKey: .under),
                heading: try values.decode(String.self, forKey: .heading),
                sub: try values.decode(String.self, forKey: .sub),
                choices: try values.decode([PreflightChoice].self, forKey: .choices),
                focus: try values.decodeIfPresent(String.self, forKey: .focus),
                quality: try values.decode([PreflightQuality].self, forKey: .quality),
                status: try values.decode(PreflightStatus.self, forKey: .status),
                busy: try values.decodeIfPresent(String.self, forKey: .busy),
                message: try values.decodeIfPresent(String.self, forKey: .message)
            )
        case "playing":
            self = .playing(
                paused: try values.decode(Bool.self, forKey: .paused),
                menuUp: try values.decode(Bool.self, forKey: .menuUp),
                busy: try values.decodeIfPresent(String.self, forKey: .busy),
                message: try values.decodeIfPresent(String.self, forKey: .message),
                bar: try values.decodeIfPresent(PlayerBar.self, forKey: .bar),
                panel: try values.decodeIfPresent(PlayerPanel.self, forKey: .panel),
                ask: try values.decodeIfPresent(PlayerAsk.self, forKey: .ask)
            )
        default:
            throw DecodingError.dataCorruptedError(forKey: .screen, in: values, debugDescription: "unknown screen: \(tag)")
        }
    }

    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case let .starting(message):
            try values.encode("starting", forKey: .screen)
            try values.encode(message, forKey: .message)
        case let .pair(busy, error):
            try values.encode("pair", forKey: .screen)
            try values.encode(busy, forKey: .busy)
            try values.encode(error, forKey: .error)
        case let .library(who, message, continuing, titles, letters, leads, idle, focus):
            try values.encode("library", forKey: .screen)
            try values.encode(who, forKey: .who)
            try values.encode(message, forKey: .message)
            try values.encode(continuing, forKey: .continuing)
            try values.encode(titles, forKey: .titles)
            try values.encode(letters, forKey: .letters)
            try values.encode(leads, forKey: .leads)
            try values.encode(idle, forKey: .idle)
            try values.encode(focus, forKey: .focus)
        case let .title(lead, main, second, notPlayable, seasons, related, tabs, tab, episodes, discs, editions, focus, message):
            try values.encode("title", forKey: .screen)
            try values.encode(lead, forKey: .lead)
            try values.encode(main, forKey: .main)
            try values.encode(second, forKey: .second)
            try values.encode(notPlayable, forKey: .notPlayable)
            try values.encode(seasons, forKey: .seasons)
            try values.encode(related, forKey: .related)
            try values.encode(tabs, forKey: .tabs)
            try values.encode(tab, forKey: .tab)
            try values.encode(episodes, forKey: .episodes)
            try values.encode(discs, forKey: .discs)
            try values.encode(editions, forKey: .editions)
            try values.encode(focus, forKey: .focus)
            try values.encode(message, forKey: .message)
        case let .preflight(under, heading, sub, choices, focus, quality, status, busy, message):
            try values.encode("preflight", forKey: .screen)
            try values.encode(under, forKey: .under)
            try values.encode(heading, forKey: .heading)
            try values.encode(sub, forKey: .sub)
            try values.encode(choices, forKey: .choices)
            try values.encode(focus, forKey: .focus)
            try values.encode(quality, forKey: .quality)
            try values.encode(status, forKey: .status)
            try values.encode(busy, forKey: .busy)
            try values.encode(message, forKey: .message)
        case let .playing(paused, menuUp, busy, message, bar, panel, ask):
            try values.encode("playing", forKey: .screen)
            try values.encode(paused, forKey: .paused)
            try values.encode(menuUp, forKey: .menuUp)
            try values.encode(busy, forKey: .busy)
            try values.encode(message, forKey: .message)
            try values.encode(bar, forKey: .bar)
            try values.encode(panel, forKey: .panel)
            try values.encode(ask, forKey: .ask)
        }
    }
}

struct LibraryLetter: Codable {
    let letter: String
    let index: Double
}

struct TitleMain: Codable {
    let label: String
    let action: Action
}

struct TitleSecond: Codable {
    let label: String
    let action: Action
}

struct TitleSeason: Codable {
    let id: String
    let label: String
    let shown: Bool
}

struct TitleRelated: Codable {
    let id: String
    let name: String
    let what: String
    let action: Action
}

struct TitleEdition: Codable {
    let key: String
    let label: String
    let shown: Bool
}

struct PreflightChoice: Codable {
    let key: String
    let label: String
    let detail: String?
    let action: Action
}

struct PreflightQuality: Codable {
    let level: String
    let label: String
    let detail: String
    let shown: Bool
    let available: Bool
}

enum PreflightStatus: String, Codable {
    case checking
    case ready
    case opening
}

enum Action: Codable {
    case pair(code: String)
    case unpair
    case openTitle(id: String)
    case season(id: String)
    case tab(tab: SeasonTab)
    case edition(key: String)
    case episode(key: String)
    case disc(key: String)
    case `continue`(discKey: String, playlistId: String)
    case resume
    case startOver
    case play
    case level(level: String)
    case back
    case retry
    case key(key: ActionKey, phase: KeyPhase)
    case scrub(timeUs: Double)
    case seek(timeUs: Double)
    case endScrub
    case skipChapter(forward: Bool)
    case chapter(index: Double)
    case sound(track: Double)
    case subtitle(track: Double?)
    case panel(tab: PanelTab)
    case popup
    case topMenu
    case hideControls
    case stop
    case keepPlaying

    private enum CodingKeys: String, CodingKey {
        case `do`
        case code
        case id
        case tab
        case key
        case discKey
        case playlistId
        case level
        case phase
        case timeUs
        case forward
        case index
        case track
    }

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        let tag = try values.decode(String.self, forKey: .`do`)
        switch tag {
        case "pair":
            self = .pair(
                code: try values.decode(String.self, forKey: .code)
            )
        case "unpair":
            self = .unpair
        case "openTitle":
            self = .openTitle(
                id: try values.decode(String.self, forKey: .id)
            )
        case "season":
            self = .season(
                id: try values.decode(String.self, forKey: .id)
            )
        case "tab":
            self = .tab(
                tab: try values.decode(SeasonTab.self, forKey: .tab)
            )
        case "edition":
            self = .edition(
                key: try values.decode(String.self, forKey: .key)
            )
        case "episode":
            self = .episode(
                key: try values.decode(String.self, forKey: .key)
            )
        case "disc":
            self = .disc(
                key: try values.decode(String.self, forKey: .key)
            )
        case "continue":
            self = .`continue`(
                discKey: try values.decode(String.self, forKey: .discKey),
                playlistId: try values.decode(String.self, forKey: .playlistId)
            )
        case "resume":
            self = .resume
        case "startOver":
            self = .startOver
        case "play":
            self = .play
        case "level":
            self = .level(
                level: try values.decode(String.self, forKey: .level)
            )
        case "back":
            self = .back
        case "retry":
            self = .retry
        case "key":
            self = .key(
                key: try values.decode(ActionKey.self, forKey: .key),
                phase: try values.decode(KeyPhase.self, forKey: .phase)
            )
        case "scrub":
            self = .scrub(
                timeUs: try values.decode(Double.self, forKey: .timeUs)
            )
        case "seek":
            self = .seek(
                timeUs: try values.decode(Double.self, forKey: .timeUs)
            )
        case "endScrub":
            self = .endScrub
        case "skipChapter":
            self = .skipChapter(
                forward: try values.decode(Bool.self, forKey: .forward)
            )
        case "chapter":
            self = .chapter(
                index: try values.decode(Double.self, forKey: .index)
            )
        case "sound":
            self = .sound(
                track: try values.decode(Double.self, forKey: .track)
            )
        case "subtitle":
            self = .subtitle(
                track: try values.decodeIfPresent(Double.self, forKey: .track)
            )
        case "panel":
            self = .panel(
                tab: try values.decode(PanelTab.self, forKey: .tab)
            )
        case "popup":
            self = .popup
        case "topMenu":
            self = .topMenu
        case "hideControls":
            self = .hideControls
        case "stop":
            self = .stop
        case "keepPlaying":
            self = .keepPlaying
        default:
            throw DecodingError.dataCorruptedError(forKey: .`do`, in: values, debugDescription: "unknown do: \(tag)")
        }
    }

    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case let .pair(code):
            try values.encode("pair", forKey: .`do`)
            try values.encode(code, forKey: .code)
        case .unpair:
            try values.encode("unpair", forKey: .`do`)
        case let .openTitle(id):
            try values.encode("openTitle", forKey: .`do`)
            try values.encode(id, forKey: .id)
        case let .season(id):
            try values.encode("season", forKey: .`do`)
            try values.encode(id, forKey: .id)
        case let .tab(tab):
            try values.encode("tab", forKey: .`do`)
            try values.encode(tab, forKey: .tab)
        case let .edition(key):
            try values.encode("edition", forKey: .`do`)
            try values.encode(key, forKey: .key)
        case let .episode(key):
            try values.encode("episode", forKey: .`do`)
            try values.encode(key, forKey: .key)
        case let .disc(key):
            try values.encode("disc", forKey: .`do`)
            try values.encode(key, forKey: .key)
        case let .`continue`(discKey, playlistId):
            try values.encode("continue", forKey: .`do`)
            try values.encode(discKey, forKey: .discKey)
            try values.encode(playlistId, forKey: .playlistId)
        case .resume:
            try values.encode("resume", forKey: .`do`)
        case .startOver:
            try values.encode("startOver", forKey: .`do`)
        case .play:
            try values.encode("play", forKey: .`do`)
        case let .level(level):
            try values.encode("level", forKey: .`do`)
            try values.encode(level, forKey: .level)
        case .back:
            try values.encode("back", forKey: .`do`)
        case .retry:
            try values.encode("retry", forKey: .`do`)
        case let .key(key, phase):
            try values.encode("key", forKey: .`do`)
            try values.encode(key, forKey: .key)
            try values.encode(phase, forKey: .phase)
        case let .scrub(timeUs):
            try values.encode("scrub", forKey: .`do`)
            try values.encode(timeUs, forKey: .timeUs)
        case let .seek(timeUs):
            try values.encode("seek", forKey: .`do`)
            try values.encode(timeUs, forKey: .timeUs)
        case .endScrub:
            try values.encode("endScrub", forKey: .`do`)
        case let .skipChapter(forward):
            try values.encode("skipChapter", forKey: .`do`)
            try values.encode(forward, forKey: .forward)
        case let .chapter(index):
            try values.encode("chapter", forKey: .`do`)
            try values.encode(index, forKey: .index)
        case let .sound(track):
            try values.encode("sound", forKey: .`do`)
            try values.encode(track, forKey: .track)
        case let .subtitle(track):
            try values.encode("subtitle", forKey: .`do`)
            try values.encode(track, forKey: .track)
        case let .panel(tab):
            try values.encode("panel", forKey: .`do`)
            try values.encode(tab, forKey: .tab)
        case .popup:
            try values.encode("popup", forKey: .`do`)
        case .topMenu:
            try values.encode("topMenu", forKey: .`do`)
        case .hideControls:
            try values.encode("hideControls", forKey: .`do`)
        case .stop:
            try values.encode("stop", forKey: .`do`)
        case .keepPlaying:
            try values.encode("keepPlaying", forKey: .`do`)
        }
    }
}

enum ActionKey: String, Codable {
    case up
    case down
    case left
    case right
    case select
    case playPause
}

enum KeyPhase: String, Codable {
    case down
    case held
    case up
}
