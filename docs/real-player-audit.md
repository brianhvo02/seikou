# Seikō against a real Blu-ray player

An audit made on 2026-12-03 of the Blu-ray modules (`packages/bdmv`, `packages/pg`, `packages/bdj`, and the engine's
`nav/`, `hdmv/`, `graphics/` and `playback/`), asking one question of each: does Seikō do what a licensed BD-ROM
player does, or what libbluray does? libbluray was the starting point of the port and leaves many things out; where it
and a real player differ, the player is the target. This page lists the changes that follow, each with the sources that
justify it. Nothing here is built yet; the [roadmap](roadmap.md) has it as the next item.

## How to read an entry

Every entry gives the code it is about, what a real player does, the change needed, and its sources. Each carries a
verdict on the real-player side:

- **Confirmed**: a quoted public source says so.
- **libbluray only**: the only evidence is libbluray's own source or comments (which often cite the specification's
  section numbers).
- **Secondary**: an authoring-tool manual, a tutorial site or a forum post says so.
- **Self-evident**: it needs no specification (arithmetic, or Seikō claiming an ability it lacks).
- **Lead**: nothing public was found. Not to be built on this page's word; a real player has to show it first.

Limits of the evidence, which apply to the whole page:

- The BD-ROM specification (Part 3) is licensed and not public. Nothing here was checked against its text.
- Patents describe embodiments. Several predate the final specification and use earlier names or numbering; where two
  disagree the entry says which was trusted.
- Quotes from Doom9, the libbluray mailing list, blu-play.com, the HD Cookbook wiki, DVDLogic and `bd-j.urojima.com`
  were read through a fetch tool that summarises pages, so re-read the page before copying a quote into a spec.
  Quotes from patents, white papers, ETSI documents, the player manuals and source code were read from the full text.
- Code references are to the tree as it stood on 2026-12-03 (`f67e290f` plus the uncommitted multi-angle work); line
  numbers will drift.

A change that makes Seikō differ from libbluray on purpose also changes a rule this repository has followed: that any
divergence from the libbluray goldens (`tests/vm-trace/`, `tests/bdj/`) is a porting bug. Each such change needs a
switch that the golden comparisons leave off, as the TextST `additions` and the navigator's `keepAngle` already do, or
a golden regenerated with the reason recorded. C3 is the first that needs it.

## Sources

Patents (all at `https://patents.google.com/patent/<number>/en`):

| Key | Patent | Used for |
| --- | --- | --- |
| P-580 | Panasonic US8000580B2 | ICS fields, timeouts, PSR10 procedure, skip and the composition buffer |
| P-711 | Panasonic US7894711B2 | IG display sets, page versions, presentation at the ICS's PTS |
| P-690 | Panasonic US8369690B2 | early ICS syntax, animation frame rate |
| P-394 | Panasonic US7680394B2 | PG decoder model, palette-only updates, window clearing |
| P-050 | Panasonic US7505050B2 | PG windows and objects |
| P-460 | Panasonic US8121460B2 | 3D registers, connection conditions, AV playback functions |
| P-744 | Panasonic US20090055744A1 | Epoch Continue |
| P-570 | Panasonic US7672570B2 | stream selection procedures (PSR1, PSR2), PSR3 |
| P-511 | Panasonic US8593511B2 | PSR21 to PSR23, sub-path type 8 |
| P-215 | Panasonic US8712215B2 | PSR8 units |
| P-598 | Panasonic US7729598B2 | PSR8 updated per picture |
| P-036 | Panasonic US8145036B2 | movie object flags (pre-specification names) |
| P-264 | Panasonic US7873264B2 | SubPlayItem sync fields, PSR31 |
| S-993 | Sony US20080126993A1 | final-format IG syntax, activation, SetButtonPage |
| S-094 | Sony US8849094B2 | PG random access, forced_on_flag |
| S-155 | Sony US8224155B2 | random_access_flag, playback type |
| S-237 | Sony US8150237B2 | still_mode, UO mask ORing, seamless angle flag |
| L-398 | LG US7756398B2 | TextST dialog presentation, palette update |
| L-405 | LG US7587405B2 | TextST user styles, text flow |
| L-467 | LG US7558467B2 | sub-path types, sync fields, multi-clip entries |
| L-486 | LG WO2007058486A1 | TextST outline, capability |
| L-279 | LG US20070041279A1 | BACKUP directory, interactive audio mixing |

Blu-ray Disc Association white papers (archived copies of blu-raydisc.com):

| Key | Document |
| --- | --- |
| WP10 | "2.B Audio Visual Application Format Specifications for BD-ROM Version 2.4", 2010: http://web.archive.org/web/20210910110114/http://www.blu-raydisc.com/assets/Downloadablefile/BD-ROM_Audio_Visual_Application_Format_Specifications-18780.pdf |
| WP10b | BD-ROM AV white paper, April 2010: https://web.archive.org/web/20211103141326/http://www.blu-raydisc.com/assets/Downloadablefile/BD-ROM-AV-WhitePaper_100423-17830.pdf |
| WP11 | BD-ROM AV white paper, July 2011: http://web.archive.org/web/20211103141316/http://blu-raydisc.com/assets/Downloadablefile/BD-ROM-AV-WhitePaper_110712.pdf |
| WPUHD | BD-ROM Part 3 V3.0 (Ultra HD) white paper, 2015: http://web.archive.org/web/20211103141321/http://www.blu-raydisc.com/assets/Downloadablefile/BD-ROM_Part3_V3.0_WhitePaper_150724.pdf |
| WPBDJ | "BD-J Baseline Application and Logical Model Definition for BD-ROM", 2005: https://web.archive.org/web/20211202153930/http://blu-raydisc.com/Assets/Downloadablefile/bdj_gem_application_definition-15496.pdf |

Standards and API documentation:

| Key | Document |
| --- | --- |
| MHP | ETSI TS 101 812 V1.3.1: https://www.etsi.org/deliver/etsi_ts/101800_101899/101812/01.03.01_60/ts_101812v010301p.pdf |
| GEM | ETSI TS 102 819 V1.3.1: https://www.etsi.org/deliver/etsi_ts/102800_102899/102819/01.03.01_60/ts_102819v010301p.pdf |
| JMF | JMF 2.1.1 javadoc (`javax.media.Clock`, `Controller`, `Player`): https://docs.oracle.com/cd/E17802_01/j2se/javase/technologies/desktop/media/jmf/2.1.1/apidocs/ |
| OCAP | HAVi, DAVIC, DVB and JavaTV javadoc in `com.googlecode.jinahya:ocap:1.2`: https://repo1.maven.org/maven2/com/googlecode/jinahya/ocap/1.2/ |
| ORA | Sun/Oracle "Blu-ray Disc Application Development with Java ME", part 1: https://web.archive.org/web/20120107070941/http://java.sun.com:80/developer/technicalArticles/javame/bluray/ |

Authoring documentation, player manuals and source:

| Key | Document |
| --- | --- |
| IGE | DVDLogic IG Editor manual (describes a version 2.4 player): https://www.dvd-logic.com/downloads/IGEditor.pdf |
| OPPO | Oppo UDP-203 User Manual v1.0 (archived from download.oppodigital.com) |
| PANA | Panasonic DP-UB820 Owner's Manual TQBS0258-6: https://eww.pavc.panasonic.co.jp/bd/UB820/DP-UB820_P_EN_TQBS0258-6.pdf |
| SONY | Sony UBP-X800M2 Operating Instructions 4-740-823-16(1) |
| LB | libbluray at `448f896` (`scripts/fetch-libbluray.sh`; the commit the port was made from, and upstream's head when this was written): https://code.videolan.org/videolan/libbluray |
| FF | FFmpeg `libavcodec/pgssubdec.c` and `pcm-bluray.c`: https://github.com/FFmpeg/FFmpeg |
| TSM | tsMuxeR `lpcmStreamReader.cpp`: https://github.com/justdan96/tsMuxer |
| HDC | HD Cookbook wiki (archived java.net pages, for example https://web.archive.org/web/2016/https://java.net/projects/hdcookbook/pages/Networking) and repository https://github.com/zathras/java.net |

Secondary and community sources:

| Key | Source |
| --- | --- |
| URO | bd-j.urojima.com, a Japanese BD-J tutorial with observations made on a PlayStation 3: https://bd-j.urojima.com/ |
| BLUP | blu-play.com (homebrew BD-J): http://www.blu-play.com/ |
| D9 | Doom9 forum archive threads: [t-167595](https://forum.doom9.org/archive/index.php/t-167595.html) (forced subtitles), [t-162347](https://forum.doom9.org/archive/index.php/t-162347.html) (region), [t-172435](http://forum.doom9.org/archive/index.php/t-172435.html) (PiP, angles), [t-135561](https://forum.doom9.org/archive/index.php/t-135561.html) (angles, seams), [t-152952](https://forum.doom9.org/archive/index.php/t-152952.html) (IG authoring on hardware), [t-166528](http://forum.doom9.org/archive/index.php/t-166528.html) and [t-170191](https://forum.doom9.org/archive/index.php/t-170191.html) (resume), [t-135728](https://forum.doom9.org/archive/index.php/t-135728.html) (SetNVTimer), [t-161949](https://forum.doom9.org/archive/index.php/t-161949.html) (test discs) |
| KODI | Kodi pull requests by developers working on disc menus: https://github.com/xbmc/xbmc/pull/30075, https://github.com/xbmc/xbmc/pull/30228, https://github.com/xbmc/xbmc/pull/30394, https://github.com/pannal/xbmc/pull/65 |
| LBD | libbluray-devel mailing list: https://mailman.videolan.org/pipermail/libbluray-devel/ |

Code abbreviations: GC `packages/engine/src/graphics/graphics-controller.ts`, NAV `packages/engine/src/nav/navigator.ts`,
PL `packages/engine/src/player.ts`, REG `packages/engine/src/hdmv/registers.ts`, VM `packages/engine/src/hdmv/vm.ts`,
J/ libbluray's `src/libbluray/bdj/java`.

## A. What Seikō tells the disc about itself

**A1. A 3D disc is told the player and the display are 3D.** *Confirmed. Built 2026-12-03 (`disc/capabilities.ts`; unit tests, no real disc).*
- Code: `packages/engine/src/disc/disc-profile.ts:22` calls `psrInit3D` for a version 02xx index with the
  content-exist flag; REG:235-241 then sets PSR21 to prefer 3D, PSR23 to every 3D display capability, PSR24 to all
  ones and PSR31 to profile 5. BD-J gets `bluray.profile.5` and stereoscopic configurations whose classes are stubs.
- Real player: PSR23 "indicates characteristic values of the display device connected with the playback device"
  (P-511); PSR24 "indicates the 3D capability of the playback device" (P-460); a version 2.4 player has PSR21 to 28
  reserved (IGE). Oppo's 3D Output "Off" is "Always output 2D video format, even when 3D video exists on the disc"
  (OPPO p.51).
- Change: don't apply `psrInit3D` while Seikō has no stereoscopic output; PSR21 to 24 stay 0 and PSR31 stays at the
  2D profile.

**A2. A UHD disc gets every UHD and HDR bit set, whatever the screen.** *libbluray only for the layout; secondary for the effect. Built 2026-12-03 with Kodi's bit meanings (spec `superpowers/specs/2026-12-03-honest-capabilities-design.md`); PSR26's Ultra HD bit is always set.*
- Code: REG:248-251 (`psrInitUhd`) writes PSR25, 26 and 27 as `0xffffffff`.
- Real player: libbluray names the registers (UHD capability, UHD display capability, HDR preference, SDR conversion
  preference) and marks its own values `/* TODO */` (LB `register.c:598-607`). A Kodi developer reports that recent
  studio BD-J frameworks "test bit 0 and 0x0e separately" and "branch to their 'UHD not available' or 4K warning
  paths" (KODI pannal#65); libbluray commit `92425ef3` records a disc that "checks for UHD display capabilty and
  selects first playlist based on the check result". No public source gives the bit definitions.
- Change: set PSR25 from what Seikō decodes and PSR26 from the display state the player already receives
  (`setDisplayHdr`), using bit meanings taken from libbluray and Kodi and labelled as such; never claim Dolby Vision
  or HDR10+.

**A3. Seikō claimed secondary video and profile 2, and played none.** *Confirmed. Built 2026-12-03 (unit and browser tests; no real disc yet).*
- Code: REG:140-142 (`PSR29 = 0x01 | 0x02`, PSR31 profile 2); `packages/engine/src/playback/pipeline.ts:357-361` reads
  the primary streams only; PSR14 has no reader; J/ `PiPControlImpl` is unimplemented.
- Real player: profile 1.1 "required support for Picture-in-Picture (PiP)" (ORA); PSR31 profile values (IGE, P-264).
  An authoring professional on a PiP-based technique: "it simply does not work at all in Profile 1.0 machines" (D9
  t-172435).
- Change: build secondary video and audio. Both were built on 2026-12-03 (spec
  `superpowers/specs/2026-12-03-secondary-video-design.md`): PSR14 is read every tick for the window and the mix.
  Left open: asynchronous windows (sub-path type 6), PiP subtitles, `PiPControl`'s position and size calls, and the
  "secondary audio" setting of C10 (known issues, "Picture-in-picture" under Video).
- Decided 2026-12-03: Seikō keeps reporting profile 2 and secondary video.

**A4. PSR15 claims surround for every codec on every device.** *Confirmed that it matters. Built 2026-12-03 (`disc/capabilities.ts`; unit tests, no real disc).*
- Code: REG:136, never rewritten.
- Real player: the audio selection procedure tests it, see D6 (P-570).
- Change: set PSR15 from the memory profile (cores only on phones) and the output's channel count.

**A5. BD-J system properties.** *Secondary.*
- Code: J/ `org/videolan/Libbluray.java` sets `bluray.localstorage.level` to "5" and `bluray.network.connected`.
- Real player: `bluray.localstorage.level` is -1 (no virtual file system), 0 (no storage) or 1 (usable) (URO; HDC's
  VFSTest checks "-1" and "0"). `bluray.network.connected` was found only in libbluray.
- Change: report a documented storage level. Low priority.

**A6. User preferences are empty.** *Confirmed for the API, secondary for the values.*
- Code: J/ `org/dvb/user/UserPreferenceManager.java:27-29`.
- Real player: "Access to the following settings/preferences is always granted: "User Language", "Parental Rating",
  "Default Font Size" and "Country Code"" (MHP annex L). On a PlayStation 3 User Language follows the menu language,
  Parental Rating the parental level, Country Code the parental region, and Default Font Size is 26 (URO).
- Change: seed the four from PSR18, PSR13 and PSR19.

**A7. One capability set.** [known-issues.md](known-issues.md) records that the initial PSRs are libbluray's defaults
"so traces match libbluray". libbluray's defaults are placeholders (languages `0xffffff`, 3D and UHD "TODO"). Define
the player's real capability set once, and keep libbluray's defaults for the golden comparisons only.
Built 2026-12-03 for the capability registers (`applyCapabilities`; libbluray's answers stay behind
`PlayerDeps.capabilities` and `?capabilities=all`). The language defaults were already the person's disc preferences.

## B. Navigation and the HDMV program

**B1. The navigation timer never runs.** *Confirmed. Built 2026-12-03 (`HdmvVm.checkNvTimer`, `NavigatorDeps.navTimer`); it counts wall-clock seconds, through a pause.*
- Code: VM:423-439 stores the expiry; nothing counts PSR9 down or jumps.
- Real player: PSR9 holds "0 to 300 : Remaining Timer Value (in second)"; "The navigation timer is cancelled on
  transfer to a different Title (including TopMenu) from the Title which is currently under playback"; `SetNVTimer 1
  10` is "jump to Movie Object with Id 1 after 10 seconds" (IGE). libbluray: "navigation timer not implemented !"
  (LB `hdmv/hdmv_vm.c:948`).
- Not found: whether it counts while paused or during a still.
- Change: count PSR9 down once a second in `Navigator.tick`, jump to the object at 0, cancel on a title change.

**B2. Title access types are parsed and unused.** *libbluray only. Built 2026-12-03: types 1 and 3 are left out of the title list and a viewer's jump into them is refused.*
- Code: `packages/bdmv/src/index-parser.ts:96-98`; PL:2806-2811 lists every title.
- Real player: 1 is "jump into this title is prohibited. title number may be shown on UI", 3 is "jump into this title
  is prohibited. title number shall not be shown on UI" (LB `bluray.c`, also LBD 2014-March/001318).
- Change: keep type 3 titles out of the Titles picker and refuse a viewer's entry into types 1 and 3; the disc's own
  Jump Title and Call Title stay free.

**B3. There is no Still Off.** *Confirmed. Built 2026-12-03: Play or Next releases a still, under HDMV and BD-J titles.*
- Code: NAV:674-683, PL:4338-4353; a still ends only by its timer or the program.
- Real player: "The operation to release still state and continue playback. This UO only has an effect when the
  Presentation Engine is in Still state" (IGE); listed among the AV playback functions (P-460).
- Not found: which key a remote uses.
- Change: Play or Next during a still releases it, checked against the `stillOff` mask.

**B4. User operation masks are skipped under a BD-J title.** *Secondary, with libbluray. Built 2026-12-03 for the viewer's controls, with the key interest exception (F2).*
- Code: PL:1056, 1094, 1145-1150 ("never refused (UO restriction RELAXED)").
- Real player: "A user's operation during reproduction of a play item is prohibited depending on the result of an OR
  operation of information of a play list and information of a play item" (S-237). In BD-J titles the masks apply,
  except that keys the disc took through its key interest table are not affected, the button-move, activate and
  pop-up masks have no effect, and menu call and title search are masked by the BDJO's terminal info (URO).
  libbluray combines the two masks for any title type. A Kodi developer: discs set the time-search mask on menus and
  BD-J screens (KODI pannal#65).
- Change: apply the playlist and play item masks to pause, seek, skip, audio, subtitle and angle under BD-J, with
  those exceptions.

**B5. What a mask covers.** *Confirmed. Built 2026-12-03: menus take no input while paused, and `pauseOff` is checked on Play. `chapterSearch` has no control to check it on.*
- Real player: "Players prohibit the UO only, not prohibit the equivalent navigation command"; Pause On: "the
  Interactive Graphics function is not active. (e.g. Interactive User Operations have no effect)" (IGE).
- Change: check that menu keys do nothing while paused; check `pauseOff` on Play and `chapterSearch` on a chapter
  picked by number (both bits exist, LB `bdnav/uo_mask_table.h`, and neither is tested today).

**B6. PSR8 is refreshed only on key presses and menu calls.** *Confirmed. Built 2026-12-03 for HDMV titles: PSR8 is set at every render tick (`NavigatorDeps.liveTime`).*
- Code: NAV:551, 577, 587.
- Real player: "The PSR(8) is updated each time a picture belonging to the AV Clip is displayed" (P-598), in 45 kHz
  units (P-215); "reset to an IN_time value of the PlayItem() at the start of the PlayItem presentation" (IGE).
- Change: update PSR8 as pictures are presented, so commands that run without a key (auto-action, timeouts) and the
  resume backup see the real time.

**B7. A viewer's title search and resume information.** *Lead.*
- Code: NAV:357-366 reaches VM:253-262, which clears neither the suspended object nor the backup registers.
- Known: Jump Title discards, Jump Object does not, a nested call overwrites (LB `hdmv_vm.c`); a menu call saves only
  with `resume_intention_flag` (P-036); "JumpTitle does not allow resume - use CallTitle" (D9 t-166528).
- Not found: what a user's title search does to resume information.

**B8. `random_access_flag` is skipped.** *Confirmed (patent embodiment). Built 2026-12-03 for a play item's flag; the playlist's is parsed and not acted on.*
- Code: `packages/bdmv/src/mpls-parser.ts:209, 272`.
- Real player: "when PlayItem_random_access_flag is set to 1, jump from another PlayItem is prohibited"; the jump
  lands "not to the Entry Mark in PlayItem(2) but to the beginning of a Clip AV stream pointed to by PlayItem(2)";
  "any jump within the same PlayItem by the fast-forward/backward operation or the like is permitted"; a flagged
  PlayList is entered at its beginning; "the jump requested by the navigation command is executed regardless"
  (S-155).
- Change: parse both flags and redirect a viewer's seek or skip into a flagged item to its start.

**B9. Random and shuffle playlists play in file order.** *Secondary.*
- Code: `mpls-parser.ts:208` reads `playbackType`; `playback_count` is not read; `nav/timeline.ts:65-68`.
- Real player: 1 standard, 2 random, 3 shuffle; `Playback_count` is "the number of Playitems to be played back"
  (S-155; values from the BDInfo author's notes on Wikibooks). The exact behaviour was not found. Rare.

**B10. No trick play.** *Confirmed that it exists; whether it is mandatory was not found. Built 2026-12-04: fast
forward and reverse as pictures in turn, slow motion without sound, frame steps both ways (known-issues has what
is left).*
- Code: `packages/engine/src/protocol.ts:641-685` has play, pause, seek and chapter skips only.
- Real player: "Forward Play (with specification of the playback speed by an immediate value), Backward Play"
  (P-460). Every manual read has it: "The speed increases up to 5 steps" (PANA p.20); slow at 1/2 to 1/16 and frame
  step while paused (OPPO p.23); "Certain Blu-ray Discs utilizing BD-Java technology may have their own fast
  forwarding and reversing control" (OPPO p.22).
- Change: fast forward and reverse from the EP map's I-pictures, slow and frame step, gated by the `forwardPlay` and
  `backwardPlay` masks. The largest gap a viewer would notice against any hardware player.

**B11. A viewer's change to a stream that can't be played.** *Confirmed. Built 2026-12-03: the Audio and Subtitles menus' picks are refused and the register kept.*
- Real player: "the audio stream number requested by the user is invalid, so that the value of PSR 1 is maintained
  with the user-designated value X being ignored" (P-570); the patent suggests the key step on until the register
  changes.
- Change: check audio and subtitle cycling against this.

**B12. Navigation follows presentation.** *Secondary.* A Kodi developer on libbluray's event timing: "disc navigation
advances with the demux position, not presentation... the VM reaches end-of-playlist early and jumps" (KODI pannal#65).
Seikō reports marks at presentation time already; check play item changes and the playlist end the same way.

## C. Menus (Interactive Graphics)

**C1. The selection timeout is never acted on.** *Confirmed. Built 2026-12-03 (spec
`docs/superpowers/specs/2026-12-03-menu-timing-design.md`), with C2, C6 and C9.*
- Code: `packages/engine/src/graphics/ig-decoder.ts:237, 269-274` parse the fields; GC never reads them. The doc
  comment at `ig-decoder.ts:110` ties the default activated button to the user timeout, which is wrong.
- Real player: "The default_activated_button_id_ref field shows a button to be automatically activated at the time
  defined by the selection_time_out_pts field value"; "when this field is set to "00", no button is automatically
  activated"; "FF" means the selected button; preloaded streams carry neither timeout (P-580). libbluray: "IG
  selection_timeout_pts not implemented" (LB `graphics_controller.c:887`).
- Change: on multiplexed menus compare playlist time with the timeout and activate through the normal path.

**C2. The composition timeout never removes the menu.** *Confirmed. Built 2026-12-03: the menu is removed at once,
without the page's out-effect.*
- Real player: "The interactive control defined by the ICS is no longer valid at the Epoch END" (P-580); the page is
  removed with its out-effect. libbluray: "IG composition_timeout_pts not implemented".
- Change: close the menu and drop its page mask at the timeout.

**C3. Button animation ran at the wrong speed.** *Self-evident table; confirmed rate. Built 2026-12-03: animation steps
at the video frame rate divided by the page's code with exact frame lengths, and code 0 shows only the first object;
libbluray's timing stays behind `NavigatorDeps.igAsLibbluray` for the vm-trace comparison.*
- Code: GC:105-114 copies libbluray's table: 23.976 fps gives 2136 ticks where a frame is 3753.75, the 50 and 59.94
  entries sit one index early (code 7 gives 0); GC:356 multiplies by `animationFrameRateCode + 1`.
- Real player: "An animation frame rate is obtained by dividing the video frame rate by a value in this field. If the
  value in this field is "00", only the ODS specified by start_object_id_xxx is displayed, and not animation"
  (P-690); S-993 gives the same ratio.
- Change: exact frame durations by frame-rate code, multiplied by the code, with 0 as no animation. The vm-trace
  goldens for animated pages will differ from libbluray on purpose.

**C4. A seek leaves a multiplexed menu on screen.** *Confirmed. Not built, on purpose (2026-12-04): in the owner's library every
multiplexed menu scanned (106 clips) is sent once, at the clip's start, so a cleared menu could not come back. See
known-issues.*
- Code: NAV:330-333 keeps the controller and the decoder's epoch.
- Real player: "When a skip operation is executed… the playback apparatus discards the interactive_composition
  structure currently on the composition buffer"; for a preloaded stream "the content-s stored in the composition
  buffer are retained rather than discarded" (P-580); afterwards "display must start from a DS that is an Acquisition
  Point" (P-711).
- Change: on a seek with a multiplexed menu shown, clear it and wait for an epoch start or acquisition point.

**C5. Every complete display set re-initialises the menu.** *Confirmed. Built 2026-12-03: a repeated acquisition
point is ignored, and an update keeps the page and a valid selection.*
- Code: NAV:946 runs `INIT_MENU` for each set; GC:1058-1060 selects page 0.
- Real player: for a repeated acquisition point "only the page information having the increased page_version_number
  field value is transferred to the composition buffer, and page information other than this is ignored"; a Normal
  Case set with nothing loaded is ignored (P-711).
- Not found: that the page and selection are kept across an update (the PSR10 rule in P-580 keeps a valid PSR10).
- Change: ignore an acquisition point already held; update only changed pages.

**C6. The activated state is not shown before the commands run.** *Confirmed. Built 2026-12-03; the wait for a sound
ends after two seconds, Seikō's own limit.*
- Code: GC:737-741 hands the commands over at once.
- Real player: "the navigation command is executed after display of the animations comes to an end"; with a sound,
  "after reproduction of the sound data comes to an end"; a single image "is displayed for a period of time of one
  frame" (S-993). P-690 also allows running the commands after the series has been displayed.
- Change: play the activated animation, at least one frame, and let the activated sound finish, then run the commands.

**C7. Moving to an invalid neighbour loses the selection.** *Confirmed for invalid targets. Built 2026-12-03, for
disabled buttons too.*
- Code: GC:725-754 selects the target without checking it.
- Real player: "If X is an invalid value, the PSR 10 remains unchanged and thus the currently held value is
  maintained" (P-580). For a disabled button only by implication: "When a Button is enabled it becomes visible and
  can be navigated to" (WP11); hardware needs the button enabled first while PowerDVD "doesn't care" (D9 t-152952).
- Change: accept a move only to an enabled button on the page.

**C8. SD menus and subtitles are drawn in their own pixel shape, with BT.709.** *Confirmed plane sizes; secondary matrix.
Built 2026-12-03 for menus and PG.*
- Code: NAV:918 and `nav/subtitles.ts:71, 523-524` build planes without `fitVideo` or a matrix;
  `packages/engine/src/render/compositor.ts:428-430`.
- Real player: "Plane size 1920x1080/1280x720/720x480/720x576" (WP11); "Y, Cr and Cb have the same color matrix as
  the associated video stream" (LB `overlay.h`); "Default to BT.709 colorspace. In case of <= 576 height use BT.601"
  (FF `pgssubdec.c`).
- Change: fit an SD plane to the video's display rectangle and convert with BT.601.

**C9. A composition is shown when its last segment is decoded.** *Confirmed. Built 2026-12-03.*
- Code: NAV:930 uses DTS.
- Real player: "The display timing for the first presentation of the DSn is shown by the value of PTS of the ICS"
  (P-711).
- Change: hold a completed set until the clock reaches the ICS's PTS.

**C10. Button sounds.** *Confirmed mixing; secondary setting.*
- Real player: sounds "are mixed with the underlying audio" (WP11). They are heard only when secondary-audio mixing
  is on: "Off (default) – ...you cannot hear the secondary audio or menu sounds" (OPPO p.56); "including the button
  click sound" (PANA p.31).
- Nothing to change now. Secondary audio is built (A3) and follows PSR14 alone; whether Seikō gets the players'
  setting, which would also gate these sounds, is the owner's call.

**C11. Smaller points.**
- `selected_complete_flag`: the selected animation plays to its end before the state changes; an object reference of
  0xFFFF means no image (S-993). *Confirmed.* Check both in GC.
- The user timeout removes pages with the out-effect shown in P-580's flowchart; Seikō closes at once (GC:993-994).
  *Confirmed for the timeout; a lead for the pop-up key.*
- Effect windows are parsed and not used for clipping (GC:573-590). *Lead* (windows are defined, P-580; no clipping
  wording found).
- Number keys match one digit (GC:718-720). *Lead*: the field is 16 bits (S-993); multi-digit entry was not found.
- A new button sound replacing the one playing. *Lead.*
- Pointer coordinates assume a 1920×1080 menu (`src/ui/pointer.ts:4-14`, PL:3105-3119). A plain bug, no source needed.

## D. Subtitles (PG and TextST)

**D1. Switching or enabling a PG stream restarts the pipeline.** *Self-evident; architecture confirmed. Built
2026-12-03 for streams in the main clip, by keeping every stream's segments instead of a side read (known issues).*
- Code: PL:3755-3761 calls `startAt`, which resets the video and audio decoders.
- Real player: separate decoders fed by PID (P-711); image, subtitle and buttons are "independently controlled"
  (WP11). No sentence states non-interruption outright.
- Change: switch the PG PID in the running pipeline and fetch the lead with a PG-only side read.

**D2. The PG decoder accepted a partial display set after a reset.** *Confirmed. Built 2026-12-03 for PG streams (off
under the decoder's `libbluray` option, which the golden comparisons set); the sub-path feed still starts at epoch
starts only.*
- Code: `packages/pg/src/pg-decoder.ts:212-226`.
- Real player: "when the immediately preceding DS does not exist in the Graphics Decoder 12, the functional Segments
  of the Normal Case DS are ignored" (P-394); "after the random access, the player restarts decoding to display the
  subtitles at the position of an acquisition point display set" (S-094).
- Change: drop Normal Case sets until an epoch start or acquisition point; let the sub-path feed
  (`nav/subpath-pg.ts:17, 115`) start at acquisition points too.

**D3. Epoch Continue was not implemented.** *Confirmed. Built 2026-12-03 for PG streams in the main clip (unit tests
only, no real disc); sub-path PG still resets at each play item, and treating connection condition 6 like 5 is a
reading, not a quote.*
- Code: `pg-decoder.ts:217` handles state 2 only; `nav/subtitles.ts:128-141, 496-499` clears at every play item.
- Real player: it "is handled as Acquisition Point when three predetermined conditions are satisfied. It is handled
  as Epoch Start when any of the three conditions is not satisfied" (P-744), at a seamless connection (P-460).
- Change: at a seamless join keep the plane and decoder when the next set is Epoch Continue with the same composition
  number; otherwise treat it as an epoch start.

**D4. Stream selection is libbluray's shortcut.** *Confirmed. Built 2026-12-03 (`nav/stream-procedures.ts`; unit tests, no real disc).*
- Code: `packages/engine/src/nav/stream-psrs.ts:29-36` matches the language only and rewrites the display flag.
- Real player, audio: "Condition (a) is that the playback apparatus has a capability of playing audio stream i",
  (b) the language "matches PSR 16", "(c) is that a channel attribute of audio stream i is surround and the playback
  apparatus has a surround output capability"; priority a+b+c, a+b, a+c, a; "If the judgment in step S 2 is YES, the
  value of PSR 1 is maintained"; run "when playback of a PlayList starts and each time the playback crosses a
  PlayItem boundary" (P-570). PG and TextST use (a), by PSR30 for text, and (b) against PSR17; nothing in the
  procedure touches the display flag.
- The display rule: showing no subtitles when their language is the audio's is a real player setting, not a libbluray
  invention: Panasonic's "Auto" shows a subtitle "only when the language other than [the audio language] is played
  back" (PANA p.32); Oppo's "Auto" leaves display to the disc (OPPO p.46).
- Change: run the two procedures as specified for the stream number; apply the display rule once at a playlist's
  start as the viewer's setting, never per play item.
- Decided 2026-12-03: build the display rule as a subtitle setting with an Auto choice, as the players have.
- Built: both procedures at a playlist's start and at each play item, and the **Show subtitles** preference (Auto,
  or as the disc sets). One departure: with no audio language set, surround does not rank streams. *Lead:* the same
  patent runs "Procedure when change is requested" for a button's command, ignoring a stream number the playing item
  lacks; Seikō writes a program's request as libbluray does. Check on a player what `SetStream` does for a stream
  the playing (menu) playlist lacks.

**D5. Sub-path streams ignore the SubPlayItem.** *Confirmed. Built 2026-12-11 for PG on a sub-path: every clip entry is
kept and `subPathPlace` resolves sub-path, SubPlayItem at the current time, clip entry and time; TextST and IG keep
libbluray's lookup.*
- Code: `mpls-parser.ts:128-131, 253-255` parses the sync fields and drops multi-clip entries; PL:2951 and NAV:1037
  look a clip up as `subPaths[id].items[subClipId]`.
- Real player: "The "sync_start_PTS_of_PlayItem" indicates the position of the start point of the SubPlayItem
  specified by the SubPlayItem_In_time, in the reproduction time axis of the PlayItem specified by the
  "sync_PlayItem_id"" (P-264); "when is_multi_clip_entries=1b, at least 2 clip entries exist, and in this case, a
  subclip_entry_id is assigned to each clip entry" (L-467).
- Sub-path type numbers 5 to 8 differ between early patents and libbluray; libbluray's are the final ones (P-511
  agrees on 8).
- Change: keep every clip entry; resolve a stream as sub-path, SubPlayItem at the current time, clip entry; map time
  through the sync fields.

**D6. Graphics on UHD discs.** *Confirmed.*
- Code: every plane defaults to BT.709 (`packages/pg/src/overlay-plane.ts`); `render/hdr-overlay.ts:82-88` decodes
  sRGB and applies a gain.
- Real player: "If a Primary video stream is HDR, the Graphics streams have CLUTs expressed in BT.2020 color space
  primaries and ST2084 EOTF. If a Primary video stream is SDR, the Graphics streams have CLUTs expressed in BT.709
  color space primaries and BT.1886 EOTF"; the player "upscales the 1920x1080 Graphics planes to 3840x2160"; "This
  format does not provide support for Text based subtitles" (WPUHD).
- Change: over HDR video on a UHD disc, read PG and IG palettes as BT.2020 with the PQ curve, on the HDR overlay
  route and when flattening to SDR.
  Built 2026-12-03; a disc's Java graphics are read the same way since 2026-12-27, on the evidence of one disc
  (known issues, HDR overlays).

**D7. Palette entry 0xFF.** *libbluray only. Built 2026-12-03 in the PG decoder's palettes; not forced for IG or
TextST.* "Entry 0xff is always transparent" (LB `overlay.h`; its maintainer on
LBD 2015-June/002105). Nothing in Seikō enforces it.

**D8. Leads.**
- TextST `forced_on_flag` per region with display off (`nav/textst-control.ts:327-330` filters whole dialogs). The
  flag is per region (LB decoder); the PG rule is confirmed (S-094); the text rule was not found.
- PG segments kept or dropped by their own PTS at IN and OUT (PL:3632).
- TextST outline widths and glyph anti-aliasing: three thicknesses exist (L-486); pixel sizes were not found.

## E. Playlists, clips and audio

**E1. A playlist ends 100 ms after its last picture.** *Lead, strong.*
- Code: PL:1209-1214; recorded in known issues.
- Known: PSR8 "represents presentation time in the playing interval from IN_time until OUT_time of the current
  PlayItem" (IGE); still_mode is about "a video image displayed lastly" (S-155).
- Not found: a sentence that the last picture is held to OUT time.
- Change: end at the timeline's duration with the last picture held; confirm on a real player with a single-picture
  item at a playlist's end.

**E2. No `BDMV/BACKUP` fallback.** *Confirmed purpose; libbluray only for the fallback. Built 2026-12-03 in the player:
index, MovieObject, playlists and clip info are read from `BDMV/BACKUP` when the file is missing, unreadable or
damaged, with a warning; the NAS's own readers and the encoder don't fall back yet.*
- Code: `packages/engine/src/disc/open-disc.ts:96-147`; only BDJO files and the disc id (`CERTIFICATE/BACKUP/ID.BDMV`)
  have one.
- Real player: "The BACKUP directory contains copies of the "index.bdmv" file, the "MovieObject.bdmv" file, all the
  files in the PLAYLIST directory and all files in the CLIPINF directory" (WP10). libbluray retries each from
  BACKUP.
- Change: retry index, MovieObject, playlists and clip info from `BDMV/BACKUP/`.

**E3. Video attributes are fixed from the first play item.** *Self-evident. Built 2026-12-11: the playlist opens again
at the item where the video's coding type, format or rate changes (`videoSpan`).*
- Code: PL:3554, 3608, 3658-3706; the audio decoder already follows a change.
- Each play item has its own stream table, and a connection condition of 1 guarantees nothing about the join (P-460).
- Change: take codec, size, rate and interlace per item and reconfigure when they change.

**E4. 20-bit LPCM was refused.** *Confirmed. Built 2026-12-03: code 2 is read as three bytes a sample; no real 20-bit
stream was to hand, so the alignment rests on tsMuxeR's.*
- Code: `packages/engine/src/decode/lpcm.ts` (it threw `UnsupportedCodecError` for sample size code 2).
- Real player: LPCM "bits/ sample 16, 20, 24" (WP10); stored in three bytes, `m_bitsPerSample == 20 ? 3 : …` (TSM).
  FFmpeg's `pcm-bluray.c` rejects it too, which is where the gap came from.
- Change: decode code 2 as 24-bit storage.

**E5. Audio on a sub-path can't be played.** *Confirmed that it exists. Built 2026-12-11 for a synchronous sub-path
(type 5): a second reader beside the main one; a browsable slideshow's audio (type 2) is left.*
- Code: `packages/engine/src/playback/stream-selection.ts:44`.
- Real player: a second read buffer "enables the supply of an Out-of-Mux audio, Presentation Graphics (PG) and
  Interactive Graphics (IG) stream" (WPUHD); type 2 is "a supplementary audio browsable slideshow" (L-467).
- Change: a second reader for the sub-clip, after D5.

**E6. Dolby dynamic range control.** *Confirmed as a setting; dialogue normalisation is a lead.*
- Code: `packages/engine/wasm/audio/shim.c:52-54` leaves FFmpeg's defaults.
- Real player: DRC "Auto (default) – Plays at the dynamic range specified by the disc" (OPPO p.62); "Auto" is
  effective only for Dolby TrueHD (PANA p.31).
- Change: a DRC setting whose default follows the stream. Night mode (2026-12-03) is Seikō's own compressor on the
  mixed sound and reads none of this data, so this entry stands.

**E7. `BDMV/META` is not read.** Cosmetic: the disc's own name and thumbnails.

**E8. HDR video was not converted for an SDR screen.** *Confirmed. Built 2026-12-03 for PQ video on the canvas path: a
WebGL2 pass before the shader stage (BT.2020 to BT.709, a BT.2390 roll-off with SDR white at 203 cd/m², peak from the
stream's MaxCLL or 1000 cd/m²), a fixed curve with no setting; HLG, the D6 palettes and a brightness adjustment are
not built, and it has not been watched on a real disc.*
- Code: on the canvas path HDR stays flat (known issues, "HDR on the canvas path stays flat"), and the canvas path is
  what a shader set, a `<video>` failure or an SDR-only route takes. Measured 2026-12-03 (macOS, Chrome 158 and
  Playwright's WebKit; a PQ BT.2020 test picture): WebGL2's `texImage2D` of the frame gives R'G'B' still PQ-coded in
  BT.2020 primaries, quantised to 8 bits, so "flat" holds only with a shader set on; with none, the 2D canvas draw
  is the browser's own conversion to sRGB, which puts 203-nit white at about half brightness. Firefox decodes no
  HEVC in WebCodecs, so HDR never reaches its canvas. Not measured: iPhone, Windows, Android, real Safari. The roadmap listed HDR tone mapping on SDR
  screens under "Not planned" until 2026-12-03.
- Real player: every manual read converts. "Off – Always outputs video without HDR. HDR content will be converted to
  SDR" (OPPO p.49); Dynamic Range Conversion when the TV lacks HDR, with an adjustment where a smaller value is more
  faithful but darker (PANA p.21, p.27); "[HDR Conversion]" to SDR, "more similar to HDR when larger value is
  selected, but lowers overall brightness" (SONY p.18, p.20).
- Change: one HDR-to-SDR pass on the canvas path (PQ to linear, a tone curve, BT.2020 to BT.709), which D6's
  BT.2020 PQ graphics palettes need as well. Check first what a
  browser hands WebGL2 when an HDR `VideoFrame` is uploaded: if it has already been converted to 8-bit sRGB there is
  nothing for the pass to work on.

## F. BD-J

**F1. Xlets never get `destroyXlet` when BD-J stops.** *Confirmed. Built 2026-12-03: the shutdown runs for at most 2 s before the saved data is written.*
- Code: `packages/bdj/src/bdj-worker.ts:484-495` halts Java where it is; `runtime.ts:346-365` (`BdjRuntime.stop`) is
  called by tests only. libbluray does run the shutdown.
- Real player: "In the case of the application being stopped due to a service selection operation, the stopping of
  the application shall be unconditional" (MHP 9.2); "In BD-J, the GEM concept of service is mapped to title"
  (WPBDJ). Players wait for it: title selection can go "non-responsive for periods of tens of seconds" (HDC). No time
  limit is published.
- Change: run the shutdown with a bound while the host still applies register writes, then take the storage
  snapshot. A disc that saves a bookmark or settings in `destroyXlet` loses them today.

**F2. The key interest table is ignored and playback keys never reach Java.** *Secondary, with GEM. Built 2026-12-03 for Play, Pause, Next, Previous and the secondary audio and video toggles, with no class-library patch; the player acts when no application receives the key.*
- Code: `packages/bdj/src/player-host.ts:130`; J/ `Libbluray.java` `processEventImpl` maps digits, arrows, Enter,
  pop-up and the colour keys only.
- Real player: "The navigator shall not act on input events which are delivered to MHP applications" (MHP 11.4.1.4).
  With the table's bit set, in a title declared a BD-J interactive title, Play, Stop, Fast forward, Rewind, Next,
  Previous, Pause, Still Off and the secondary audio, secondary video and subtitle toggles go to the application and
  are not subject to the masks; the Top Menu key is never delivered (URO, with the bit values).
- Change: keep the table; deliver a wanted key to Java (new key codes and a class-library patch) and otherwise
  perform the operation under the masks (B4).

**F3. A key arrives as pressed, typed and released at once; the colour keys can't be sent.** *Confirmed. Built 2026-12-04.*
- Code: `packages/bdj/src/input.ts:53-57`; `MenuKey` in `packages/engine/src/protocol.ts` has no colour keys.
- Real player: both pressed and released are generated (MHP A.7.5.3); "keys like the red key on a remote control,
  shall not generate KEY_TYPED events" (MHP `UserEvent`); the colour keys are in the minimum set (MHP G.5).
- Change: send press and release separately from the UI, no typed event for remote keys, and add the four colours.

**F4. `Player.stop()` closes the playlist.** *Confirmed at the JMF level. Built 2026-12-04 in the host: a start after a
stop reopens the playlist where it was.*
- Code: J/ `org/videolan/media/content/playlist/Handler.java:201-207`; `player-host.ts:213-222, 285`.
- Real player: "When a Started Controller stops, it returns to the Prefetched or Realized state"; start resumes from
  the current media time (JMF `Controller`, `Clock`).
- Not found: what a playlist player shows after `stop()`.
- Change: have the host remember the playlist and position and reopen on a start with none open.

**F5. Video scaling and positioning does nothing.** *Confirmed. Built 2026-12-04 (`natives/video.ts`; unit tests, no real disc): drawn at the
rectangle and clip region Java sets; on the element path only under HDR overlays, without the clip region.*
- Code: J/ `org/videolan/media/content/playlist/VideoControl.java:74-78`; the compositor always fits the frame.
- Real player: terminals "are required to support both displaying MPEG video without any scaling and with 1/2
  scaling" (MHP G.1.2); Blu-ray players scale to 1/2 or 1/4 with the position in pixels (URO).
- Change: draw the video into the requested rectangle at full, 1/2 and 1/4, and answer `checkSize` honestly.

**F6. `setRate` reports rates it does not play.** *Confirmed. Built 2026-12-04: the rate played is announced back.*
- Code: `player-host.ts:352-357`; J/ `org/videolan/media/content/BDHandler.java:431-435`.
- Real player: "The setRate method returns the actual rate set by the Clock. ... A Clock is only guaranteed to set
  its rate exactly to 1.0" (JMF `Clock`); on Blu-ray anything but 0 and 1 is not guaranteed (URO).
- Change: return and announce the rate really applied.

**F7. `HSound` and sounds from the JAR are silent.** *Confirmed. Built 2026-12-04 (`natives/sound.ts`; unit tests, no real disc).*
- Code: J/ `org/videolan/media/content/audio/Handler.java:69-71`.
- Real player: "BD-J can use LPCM encoded audio clips for usage by instances of HSound. The clips can come from the
  disc or from local storage" (WPBDJ 7.1.3.3), in the `sound.bdmv` data format (URO).
- Change: decode the clip and mix it as `bd://SOUND:` effects already are.

**F8. JPEG images can't be decoded in Java.** *Confirmed. Built 2026-12-04 (`natives/jpeg.ts`, the browser's decoder behind the JRE's
`JPEGImageDecoder`; unit tests, no real disc).*
- Code: `packages/bdj-classlib/classes.txt` has the PNG decoder only.
- Real player: "BD-J includes standard Java libraries for decoding and displaying images in JFIF (JPEG), PNG and
  other image formats" (WPBDJ 6.1.5). GIF is optional for packaged media (GEM table 7).
- Change: decode JPEG through the browser in a native.

**F9. `MediaTimeEventControl.notifyWhen` is unimplemented.** *Confirmed API. Built 2026-12-04 (`natives/media-time.ts`; unit tests, no
real disc): a listener is told once as playback passes its time; a time jumped over is not reached.*
- Code: J/ `org/videolan/media/content/playlist/MediaTimeEventControlImpl.java:33-39`.
- Real player: "This method allows the application to associate an event with the specified media time" (OCAP
  javadoc); on Blu-ray the time is in nanoseconds from the playlist's start, and behaviour differs between players
  (URO).
- Change: implement from presentation-time events.

**F10. Fidelity only.**
- No signature or permission checks. A player enforces them: unsigned applications "Have no access to the persistent
  storage" (MHP 12.6.2.7.1); permissions come from "a (signed) permission request file" (WPBDJ 6.1.6); one hardware
  player showed no menu text until the jars were re-signed (D9 t-152952). Not a safety matter in the browser, where
  the boundary is the virtual file system and the absent network.
- The virtual package always fails to update (J/ `org/bluray/vfs/VFSManager.java:73-88`). It is required from
  profile 1.1 (ORA; URO). Small while offline.
- The BDJO's required profile and version are not checked: a terminal "shall only launch applications if the
  following expression is true for at least one of the signalled profiles" (MHP 10.7.3).
- `FrameAccurateAnimation`: images "rendered in sync with the video played by the background player" (WPBDJ 7.2.4);
  libbluray's `SyncFrameAccurateAnimation` is unimplemented and the image form runs on a 40 ms sleep. Hardware is
  uneven here too: "not known to have been implemented well across all player implementations" (HDC).
- The class library is a traced subset: `SecureRandom` fails and `javax.crypto` has one class. Self-evident; seed
  `SecureRandom` from `crypto.getRandomValues`.
- HAVi stubs a disc can meet: `HStaticAnimation` and `HAnimation`, the background device's colour,
  `DVBTextLayoutManager.render`.

## Angles

Built on the same day by the multi-angle work, from the same patent family: PSR3 is kept when a multi-angle play item
has that many angles and set to 1 otherwise, kept unchanged through single-angle items, and a change to an angle the
item lacks is ignored (P-570: "If the number of angles in the current PlayItem is no smaller than PSR 3, the value of
PSR 3 is maintained (S 53). Otherwise, PSR 3 is set to an initial value "1""). See
`docs/superpowers/specs/2026-12-03-multi-angle-design.md`. The timing of BD-J's `AngleControl.selectAngle` was not
found in any public source.

## Checked and withdrawn

Claims from the first pass that the sources did not support:

- A disc with no First Playback: no source says a player goes to the Top Menu; libbluray cites section 5.2.3.3 for
  doing nothing, as Seikō does.
- `SetButtonPage`'s effect flag is `out_effect_off_flag` (S-993), so in-effects still play, as Seikō does.
- Storage directories for an organisation id: "no extra leading zeros (as would be produced by Integer.toHexString)"
  (MHP 14.5), as Seikō does.
- GIF as a mandatory BD-J image format (optional, GEM table 7).

## Found right, or closer to a player than libbluray

- A playlist that starts mid-clip enters through the EP map; libbluray's read from the clip's first packet is its own
  shortcut.
- EP map lookup, seek accuracy, 33-bit wrap, per-item time offsets; only the stream table's PIDs are read.
- HDMV command decoding; Call and Resume with the backup registers (map confirmed, IGE); movie object flags (P-036).
- Mask bit order and the ORing of playlist and play item masks (S-237); the pop-up key ignored on an always-on menu
  (IGE); `SetButtonPage` to the current page ignored, which hardware requires (D9 t-152952).
- Initial button selection and the user timeout (P-580); menus drawn above subtitles (KODI 30228).
- PG presented at the PCS's PTS, cropping, the per-object forced flag (S-094), an epoch start clearing the decoder.
- TextST palette-update dialogs using their palette for that dialog only (L-398).
- Disc-bound xlets across BD-J titles; marks reported at presentation time; background stills drawn.
- Resume: hardware often has none on BD-J discs ("On BD-Video discs including BD-J, the resume play function does
  not work", PANA p.19); Seikō's goes beyond a player.

## Checking against a real player

The leads above, and the confirmed items' exact timings, need a hardware player to settle. What the survey found:

- No software player on a Mac is confirmed as licensed, complete on BD-J and independent of libbluray. PowerDVD on
  Windows is what authors use, and it accepts menu authoring errors that hardware rejects (D9 t-152952).
- Authors treat a PlayStation 3 or a Sony player as the strict reference, with a Panasonic beside it (D9 t-161949).
- The Oppo UDP-203's manual documents RS-232 commands and an IP Control setting, and lists Ultra HD, Blu-ray 3D,
  Bonus View and BD-Live; the Panasonic DP-UB820 covers the same discs and is driven by IR or HDMI-CEC.
- None of the three manuals documents playing a disc folder with menus from USB, and consoles need a burned disc, so
  test discs go on BD-RE. Whether a player's HDMI output can be captured (HDCP) has to be tried per player.
- Seikō's synthetic discs (`fixtures/synthetic/`) are unencrypted and already cover menus, stills and angles; a test
  disc for this audit would add one case per lead.
