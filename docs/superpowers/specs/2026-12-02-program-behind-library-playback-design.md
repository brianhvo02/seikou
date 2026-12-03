# The disc's program behind a playlist opened directly

Status: built, 2026-12-02 (approved by the owner). Differences found while building: the start point's PSR 1 and 2 are carried, not the angle (a playlist's open resets PSR3); with no start PSRs the audio stream is the preferred language's; at a quality level PSR1 stays the level's stream; a second menu call while the menu runs, or the menu's program playing the launched playlist itself, ends the launch; a pop-up button's CALL_TITLE 0 is a menu call; a still on the last play item is skipped while launched. `docs/known-issues.md` has the current behaviour.

## Why

Choosing an episode in the library (or following a play link, or resuming such a place) opens the disc straight at
its playlist: `Player.openAt` plays it with no menu program (`StartPoint.hdmv` is null, `src/ui/nas/Preflight.tsx`).
That is how the owner watches. On an HDMV disc it means there is no pop-up menu during the episode, and Top Menu
starts the disc's menu on fresh registers: the menu doesn't know the audio and subtitle in use, and its own resume
has nothing to go back to. The owner wants the disc "loaded" behind the episode, so its menus work as if the disc had
started the episode itself.

## What exists today

- `Navigator.resumeTitle` can park the HDMV VM at the command that plays a playlist, found by a search of a title's
  movie objects across JUMP_OBJECT and CALL_OBJECT (`findPlayPlFrom`), and open the playlist with the program behind
  it (`2026-12-02-exact-hdmv-resume-design.md`). It needs a title number.
- A place saved under a running HDMV program holds `mode: 'hdmv'`, the title, the registers and the program's
  position (`ProgramPosition`), and a resume restores them.
- A playlist that ends under a navigator hands over to the program (`Player` tick → `navigator.playlistEnded()`);
  with no navigator the player goes to `ended`, the place is finished, and the library shows Up next.
- Under a navigator the disc's UO masks (title, playlist, menu page) disable the player's controls.

## Goals

1. An `open` with a start point and no HDMV title (`start.hdmv` null) on a disc with HDMV titles plays the playlist
   with the disc's program parked behind it, when a title's program can be found that plays it: Top Menu and the
   pop-up menu work, the menu sees the audio, subtitle and angle in use, and a menu's RESUME returns to the playlist.
2. The playlist still ends the way it does today (`ended`, Up next in the library), not the way the disc's program
   would continue, for as long as the viewer has not handed over to the disc (below).
3. A place saved in that state resumes into the same state.
4. Where no title's program is found, everything is as today (direct playback; Top Menu starts the menu fresh).

## Non-goals

- Running First Play or the menu to initialise the disc's variables. The registers start at their defaults; a menu
  that shows state from earlier in a session (a "continue" entry, watched marks) shows its fresh state.
- BD-J titles and DVDs. A disc whose titles are all BD-J is unchanged; on a mixed disc only an HDMV title is used.
- The player's own playlist picker (`playPlaylist`): a pick stays a raw pick with no program. (My call: the request is
  about library starts; the picker can follow if wanted.)
- Any change to the UI's start points or screens: the engine does this for the start points it already receives.

## Anti-goals

- A library start must never become more restricted than today. The disc's UO masks are not enforced on the player's
  controls while the launched playlist plays under the parked program (Design, "Controls").
- The end of an episode must not surprise: it never jumps to another playlist or a menu on its own while launched.
- No libbluray-ported function changes behaviour; this is "not in libbluray" code beside the port.

## Approaches

1. **Park the program by search (chosen).** Find a title whose program plays the playlist, park the VM there on
   fresh registers with PSR 1–3 carried in, and keep the player's own ending. Reuses the search and the position
   code that exist. Limits: the disc's variables are at their defaults, and a playlist the search cannot find (a
   PLAY_PL that reads a register the menu would have set) stays as today.
2. **Run the disc from First Play with playback skipped** until its program reaches the playlist. Would initialise the
   variables, but the program stops at menus that wait for a choice; choosing for the viewer is guesswork, per disc.
   Rejected.
3. **Only fix Top Menu's fresh start** (carry PSR 1–3 into the menu's registers, remember the playlist to return to).
   Smaller, but no pop-up menu during the episode and no real RESUME path. Rejected as half of what was asked.

The owner asked for a recommendation on the ending and accepted: keep Seikou's ending, the disc's program for its
menus only.

## Design

### Parking

`Navigator.launchPlaylist(playlist: number, at: PlayAt): number | false` (not in libbluray): looks for a title whose
program plays `playlist`, in index order (title 1, 2, …), then First Play; the Top Menu is never used. Only titles
whose index object is HDMV are searched. The search is `findPlayPlFrom` on each title's object, against the registers
as they are (fresh). The first hit wins. It then does what `resumeTitle` does for a search hit (PSR4, the `title`
event, the VM parked by `resumeInto`, the playlist opened at `at`, INIT_MENU), marks the navigator as **launched**
(below), and returns the title number. False, changing nothing, when no title is found.

`Player.openAt`, when `start.hdmv` is null, the disc is a Blu-ray with movie objects and at least one HDMV title:
builds program registers (`newProgramRegs`), writes `start.playback`'s PSR 1–3 into them when given, creates the
navigator and calls `launchPlaylist`. On false it drops the navigator and plays directly as today. It logs which
happened (`deps.log`). This applies to every such start: a library episode, a play link, Start from beginning for a
playlist, and the resume of a place saved with no program.

### Launched: who decides the ending

The navigator remembers the launch: the playlist and the parked spot (object, pc). It is in one of three states:

- **holding**: the launched playlist is open and the VM is parked at the launch spot, with no menu call pending.
- **menu**: the viewer called the Top Menu from holding (`menuCall` succeeded); the menu's title runs and may play
  any playlists of its own.
- **over**: the disc is in charge. This is final for the open disc.

Transitions:

- holding → menu: a successful menu call.
- menu → holding: the menu's RESUME restores the launched playlist (the PSR `restore` path that reopens it, with the
  VM parked at the launch spot again).
- menu → over: the menu's title is left any other way (a `title` change to anything else, the program ending).
- holding → over: the program starts a playlist or changes title while the launched playlist plays (a pop-up button
  whose commands play something or jump), or the VM is no longer parked at the launch spot when the playlist ends.

So choosing something in the disc's menu hands over to the disc, even when the choice is the same episode: the
program then reaches the same PLAY_PL by its own path, and the launch stays over (the owner's rule: "if you choose
something there, the disc is in charge from that point"). Pop-up button commands that stay in the playlist (audio,
subtitle, chapter links) keep it holding.

While the launch is holding:

- **The ending is the player's.** `Navigator.playlistEnded()` does not resume the VM; the player goes to `ended` as
  it does with no navigator. The navigator stays, so Top Menu still works from the ended state.
- **Controls.** The navigator reports no UO mask to the player (`uoMask` event with none, `isMasked` false), so
  seeking, chapters and the Audio and Subtitles menus are as free as today. (My call. In the menu and over states the
  masks are the disc's as usual.)

### Places

`ProgramPosition` gains an optional `launched?: boolean` (true only; left out otherwise), in both declarations
(`packages/engine/src/protocol.ts`, `packages/nas/src/nas-api.ts`). `HdmvVm.position()` does not know about it;
`Navigator.programPosition()` adds it while the launch is holding. `Navigator.resumeTitle`, given a position whose
`launched` is `true`, marks the launch again (holding) with the resumed playlist and the spot it parks at: the saved
spot when the position is restored, or the search's spot when the position doesn't fit the disc but the search finds
the playlist (the flag is read before the fit check, so the ending stays the player's either way). When neither
finds it, the playlist plays directly, which ends as the player's anyway. `positionFits` and the NAS's
`isProgramPosition` accept an absent or boolean `launched` and refuse anything else.

So a place saved during a launched episode is `mode: 'hdmv'` with its title, registers and position, and resuming it
gives the same state, ending included. A NAS or player from before this change ignores the flag: the resume is then
an ordinary exact resume, and the episode's end goes to the disc's program. Accepted.

### What does not change

- A place saved before this change with no program (`mode: 'none'`) resumes through the same `openAt` path and is
  parked too.
- `resumeTitle` with a title (places with `mode: 'hdmv'`) is as built; held registers remain the last fallback there.
- Quality levels, the element path, text subtitles, places' qualifying rules.

## Risks to check while building

- Synthetic fixture discs with movie objects are opened at a playlist by existing unit and E2E tests
  (`tests/e2e/nas.spec.ts`, `permalinks`, `menus`); they now run under a navigator. Expectations that say "no
  navigator events" for an HDMV fixture change; ones for discs without movie objects (`disc1`) must not.
- A launched playlist with an in-mux pop-up menu now decodes IG; check the constrained memory profile path is the one
  a navigator-driven playlist already uses.
- `readPlace` during a launch is `mode: 'hdmv'`; anything in the UI that treats `mode: 'none'` specially for NAS
  discs (search for it) needs a look.

## Testing

- `navigator.test.ts`: `launchPlaylist` finds the title (own object, across jumps, title order, First Play last, never
  the Top Menu, BD-J titles skipped), returns false with nothing changed when none plays it; while launched,
  `playlistEnded()` leaves the VM parked and nothing is played; no UO mask is reported for a masked title and
  playlist; a menu call then RESUME keeps the launch, and the mask is the disc's while the menu's title runs; a button
  command that plays another playlist ends the launch, after which `playlistEnded()` resumes the program and masks
  apply; choosing the same episode from the menu (JUMP_TITLE to its title, which parks at the same spot) leaves the
  launch over; a `launched` position that doesn't fit resumes by search with the launch holding; `programPosition()` carries `launched: true` only while it holds; `resumeTitle` with such a position
  restores the launch.
- `player.test.ts`: an open at a playlist with `hdmv: null` on a disc with a matching title emits the `title` and
  menu events, plays at the time, reads back `mode: 'hdmv'` with `program.launched`, carries `playback` PSR 1–3 into
  the program's registers, and ends in `ended` with no further playlist; Top Menu then plays the menu's playlist; the
  same open on a disc with no matching title plays directly as today; the picker's `playPlaylist` is unchanged; a
  disc with no movie objects is unchanged.
- `vm.test.ts` / `playback-store.test.ts`: `launched` accepted as absent, true or false; refused as anything else.
- E2E: the NAS and menu specs pass (with updated expectations where a fixture now runs under its program); one new
  NAS E2E on a fixture with a menu: open an episode from the library, Top Menu shows the menu, the episode's end
  leaves the player ended.

## Documentation

`docs/known-issues.md` (a new entry: what is and isn't restored for a playlist opened directly; the default
variables; playlists the search cannot find), `docs/playing-discs.md` and `docs/nas.md` where they describe opening
an episode and the menus, `CHANGELOG.md` Unreleased, and a pointer from the resume spec §6.3.

## Left to the builder

- How the navigator stores the launch and where the "holds" check lives.
- Whether `launchPlaylist` and `resumeTitle` share a private helper.
- The exact log lines.
