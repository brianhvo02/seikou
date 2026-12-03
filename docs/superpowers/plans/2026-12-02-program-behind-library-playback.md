# The Disc's Program Behind a Playlist Opened Directly: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A playlist opened from the library, a play link or a resume with no title plays with the disc's HDMV program parked behind it, so Top Menu and the pop-up menu work, while the playlist still ends in `ended` (Up next).

**Architecture:** `Navigator.launchPlaylist` finds a title whose program plays the playlist (`findPlayPlFrom`), parks the VM there and marks the navigator *launched*. A small state (`holding` / `menu`, null when over) decides whether the end of the playlist and the UO masks are the player's or the disc's. `Player.openAt` uses it for start points with `hdmv: null`. A saved place remembers the state through `ProgramPosition.launched`.

**Tech Stack:** TypeScript, Vitest, Playwright. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-02-program-behind-library-playback-design.md`

## Global Constraints

- Everything new in `navigator.ts` and `vm.ts` is "Not in libbluray" code: say so in its doc comment. Lines added inside ported functions (`menuCall`, `_update_uo_mask`, `_process_hdmv_vm_event`) carry a `// not in libbluray:` comment. `tests/vm-trace` goldens are not edited and must pass unchanged.
- A library start must never be more restricted than today: no UO mask is reported while the launch holds.
- While the launch holds, the end of the playlist never starts another playlist or a menu.
- Every export has a doc comment; no comment names planning history, task numbers or rulings.
- The repo is public: made-up names only; no real titles.
- After a change under `packages/*/src`, run `npm run devsite:model` before `npm test`. Root barrels equal `public-api.txt`.
- A user-facing change adds its line under `## Unreleased` in `CHANGELOG.md` in the same commit.
- Commits on `main`, no push. Commit messages end with the session's attribution lines.

## Review Focus

1. A launched playlist's pop-up button that jumps to another object without playing anything: the VM is no longer at the launch spot at the end, so the end must go to the program (Task 3 test "an end away from the launch spot").
2. A launched open whose playlist the port reports missing: the launch must end and the program resume, as `resumeTitle` does (Task 2 test "a missing playlist").
3. A menu call on a title object without the resume intention flag: the menu's RESUME has nothing to return to; the launch must not come back as holding (Task 3 test "no resume intention").
4. At a quality level, the program's PSR1 names the stream the level carries: a launch must not overwrite it from the start point or a language pick (Task 4 test "at a level").
5. `ended` followed by Play (restart from 0) under a holding launch: the second end must again leave `ended` (Task 4 test "plays again after ended").

---

### Task 1: `ProgramPosition.launched`

**Files:**
- Modify: `packages/engine/src/protocol.ts` (`ProgramPosition`), `packages/engine/src/hdmv/vm.ts` (`positionFits`)
- Modify: `packages/nas/src/nas-api.ts` (`ProgramPosition`), `server/src/playback-store.ts` (`isProgramPosition`)
- Test: `packages/engine/src/hdmv/vm.test.ts`, `server/src/playback-store.test.ts`

**Interfaces:**
- Produces: `ProgramPosition.launched?: boolean` in both declarations. Doc comment: "True when the playlist was opened directly and the program was parked behind it: its end is the player's (`ended`), not the program's. Left out otherwise."

- [ ] **Step 1: Failing tests.** In `vm.test.ts` (describe 'HdmvVm position and restore'), `it.each` over a fitting position plus `launched`: `undefined`, `true`, `false` → `positionFits` true; `'yes'`, `1`, `null` → false. In `playback-store.test.ts`, the same six values on a well-formed `program` through `isPlaybackPlace`.
- [ ] **Step 2: Run** `npx vitest run packages/engine/src/hdmv/vm.test.ts server/src/playback-store.test.ts`. Expected: the three refusals fail (accepted today), type errors for `launched`.
- [ ] **Step 3: Implement.** Add the field to both interfaces; in `positionFits` and `isProgramPosition` add `launched === undefined || typeof launched === 'boolean'`. `HdmvVm.position()` and `restore()` are unchanged.
- [ ] **Step 4: Run** the same command, then `npm run devsite:model && npx vitest run tests/public-api.test.ts tests/documentation.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(engine): a program position can say its playlist was opened directly`.

### Task 2: `Navigator.launchPlaylist` and the holding state

**Files:**
- Modify: `packages/engine/src/nav/navigator.ts`
- Test: `packages/engine/src/nav/navigator.test.ts` (new `describe('Navigator launchPlaylist')`, after the resumeTitle blocks)

**Interfaces:**
- Consumes: `ProgramPosition.launched` (Task 1); `findPlayPlFrom`, `indexObjectOf`, `HdmvVm.resumeInto`.
- Produces:
  - `launchPlaylist(playlist: number, at: PlayAt): number | false`: the title number it parked under (0xFFFF for First Play), or false with nothing changed.
  - `private launch: { readonly playlist: number; readonly object: number; readonly pc: number; state: 'holding' | 'menu' } | null` (null: never launched, or over).
  - `private parkAt(title: number, playlist: number, at: PlayAt, spot: ProgramPosition | { object: number; pc: number }, launched: boolean): void`: the shared tail of `resumeTitle` and `launchPlaylist` (dropVm, titleType, PSR4, `title` event, createVm, `restore` or `resumeInto`, set `this.launch`, `updateHdmvUoMask`, `openPlaylist` with the same callback as `resumeTitle` today, which also calls `endLaunch()` when the open failed).
  - `private endLaunch(): void`: `launch = null`, then `updateUoMask()`; no-op when already null.
  - `private launchHolds(): boolean`: state is `holding` and `vm.position()?.playing` equals the launch spot.

Behaviour to implement:
- Search order: titles 1…n in index order, then First Play; never the Top Menu; only objects of kind `hdmv`; `findPlayPlFrom(movieObjects, object.movieObjectId, playlist)`; first hit wins.
- `dropVm()` sets `launch = null` (so `start`, `startTitle`, `stop` and a live lock clear it); `parkAt` sets it after `dropVm`.
- `finishPlaylist()`: when `launch?.state === 'holding'`: if `launchHolds()` return at once (before `ended = true`, so a replay ends the same way); otherwise `endLaunch()` and continue.
- `updateUoMask()`: `next` is `EMPTY_UO_MASK` while `launch?.state === 'holding'`.
- `programPosition()`: adds `launched: true` to the VM's position when `launchHolds()`.

- [ ] **Step 1: Failing tests** (objects are `[first play, top menu, title 1, title 2, …]` as in `setup`; `port.onOpen = (id, a) => nav.playlistStarted(id, a.item ?? 0)` in each; `at = { item: 0, clipTime45: 45000 }`):

```ts
it('parks under the title whose object plays the playlist, and opens it', async () => {
  const { nav, port, regs, events } = setup({ objects: [idle, idle, { cmds: [asm.playPl(imm(0))] }, { cmds: [asm.nop(), asm.playPl(imm(1)), asm.playPl(imm(0))] }] });
  expect(nav.launchPlaylist(1, at)).toBe(2);
  await flush();
  expect(port.calls).toEqual(['play 00001 0 -']);
  expect(port.lastAt).toEqual(at);
  expect(regs.psrRead(PSR.TITLE_NUMBER)).toBe(2);
  expect(events).toContainEqual({ type: 'title', title: 2 });
  expect(nav.programPosition()).toMatchObject({ playing: { object: 3, pc: 1 }, suspended: null, launched: true });
});
it('follows the title’s jumps', …);            // title 1 = [jumpObject(imm(4))], object 4 = [playPl(imm(1))] → 1, playing { object: 4, pc: 0 }
it('takes the first title in index order', …);  // titles 1 and 2 both play 00001 → 1
it('takes First Play only after the titles', …); // first play and title 2 play 00001 → 2; only first play → 0xffff and PSR4 0xffff
it('never uses the Top Menu, and changes nothing when no title plays it', …);
  // only object 1 plays 00001 → false; port.calls [], events [], programPosition() null, PSR4 as before the call
it('skips BD-J titles', …);                     // titles: [{ kind: 'bdj', name: '00000' }, { kind: 'hdmv', movieObjectId: 3 }], object 3 plays 00001 → 2
it('the end of the launched playlist leaves the program parked', async () => {
  // first test's disc; after launch + flush:
  nav.playlistEnded();
  await flush();
  expect(port.calls).toEqual(['play 00001 0 -']);
  expect(nav.programPosition()).toMatchObject({ playing: { object: 3, pc: 1 }, launched: true });
  nav.playlistEnded(); // a replay ends the same way
  await flush();
  expect(port.calls).toEqual(['play 00001 0 -']);
});
it('reports no UO mask while it holds', …);
  // title object with menuCallMask and titleSearchMask, playlist 00001 with a uoMask table (as 'applies the playlist and play item masks once'):
  // nav.isMasked('menuCall'), ('titleSearch') and the playlist's masked op are false; nav.uoMask.size 0; no `uoMask` event with a non-empty mask
it('a missing playlist ends the launch and resumes the program', …);
  // port.missing.add('00001'); title 2 = [playPl(imm(1)), playPl(imm(0))] → after flush port.calls ['play 00001 0 -', 'play 00000 - -'], programPosition()?.launched undefined
```

- [ ] **Step 2: Run** `npx vitest run packages/engine/src/nav/navigator.test.ts -t "launchPlaylist"`. Expected: FAIL, `launchPlaylist is not a function`.
- [ ] **Step 3: Implement** as above; `resumeTitle` now ends in `parkAt(title, playlist, at, saved ?? found!, false)` (Task 3 passes the flag).
- [ ] **Step 4: Run** `npx vitest run packages/engine/src/nav packages/engine/src/hdmv tests/vm-trace`. Expected: PASS, goldens untouched.
- [ ] **Step 5: Commit** `feat(engine): the navigator can park a title's program behind a playlist opened directly`.

### Task 3: Handing over to the disc, and coming back

**Files:**
- Modify: `packages/engine/src/nav/navigator.ts`
- Test: `packages/engine/src/nav/navigator.test.ts` (same describe)

**Interfaces:**
- Consumes: `launch`, `endLaunch`, `launchHolds`, `parkAt` (Task 2).
- Produces: `resumeTitle(…, program)` honours `program.launched === true`.

Transitions to implement (spec, "Launched: who decides the ending"):
- `menuCall()`: after `playTitleInternal(TITLE_TOP_MENU)` returned true and before `runVm()`, `holding` → `menu`, then `updateUoMask()`.
- `onPsrEvent`, case `PSR.TIME`, before `openPlaylist`: in state `menu`, when the restored playlist is the launch's and `vm.position()?.playing` is the launch spot → `holding`; otherwise `endLaunch()`.
- `processHdmvVmEvent`: `TITLE` → `endLaunch()` in any state; `PLAY_PL`, `PLAY_PL_PI`, `PLAY_PL_PM` and `PLAY_STOP` → `endLaunch()` when the state is `holding` (a menu's own playlists leave `menu` alone). `PLAY_PI`, `PLAY_PM` and the button events change nothing.
- `playTitle(title)` for a title other than the Top Menu: `endLaunch()` once the checks passed, before `playTitleInternal`.
- `resumeTitle`: `const launched = (program as { launched?: unknown } | null | undefined)?.launched === true`, read before the fit check, passed to `parkAt` for the saved position and for a search hit alike.

- [ ] **Step 1: Failing tests:**

```ts
it('a menu call and the menu’s RESUME keep the launch; the mask is the disc’s while the menu runs', async () => {
  const { nav, port } = setup({ objects: [idle, { cmds: [asm.playPl(imm(0)), asm.resume()], titleSearchMask: true }, { cmds: [asm.playPl(imm(1)), asm.playPl(imm(0))], resumeIntention: true }, idle] });
  port.onOpen = (id, a) => nav.playlistStarted(id, a.item ?? 0);
  expect(nav.launchPlaylist(1, at)).toBe(1);
  await flush();
  expect(nav.menuCall()).toBe(true);
  await flush();
  expect(port.calls).toEqual(['play 00001 0 -', 'stop', 'play 00000 - -']);
  expect(nav.isMasked('titleSearch')).toBe(true);
  expect(nav.programPosition()?.launched).toBeUndefined();
  nav.playlistEnded(); // the menu's playlist ends: its program RESUMEs
  await flush();
  expect(port.calls.at(-1)).toBe('play 00001 0 -');
  expect(nav.programPosition()).toMatchObject({ playing: { object: 2, pc: 0 }, launched: true });
  expect(nav.isMasked('titleSearch')).toBe(false);
  const before = port.calls.length;
  nav.playlistEnded();
  await flush();
  expect(port.calls).toHaveLength(before);
});
it('choosing the same episode from the menu hands over to the disc', …);
  // top menu = [jumpTitle(imm(1))], title 1 = [playPl(imm(1)), playPl(imm(0))]; launch, menuCall, flush →
  // programPosition() playing { object: 2, pc: 0 } with launched undefined; playlistEnded → port.calls.at(-1) 'play 00000 - -'
it('no resume intention: the menu cannot return, and the launch does not come back', …);
  // as the first test without resumeIntention: after the menu's playlist ends, no 'play 00001' follows and launched stays undefined
it('a title picked by the viewer ends the launch', …);
  // launch under title 1, nav.playTitle(2) true (title 2 = [playPl(imm(0)), playPl(imm(1))]); playlistEnded → the program goes on ('play 00001 - -')
it('a button that plays another playlist ends the launch', …);
  // as menuSetup in 'Navigator user input': 00001 has an IG stream, launch it, push simpleMenuSegments({ cmds: [asm.playPl(imm(0))] }),
  // tick, ENTER, settle → port.calls contains 'play 00000 - -'; programPosition()?.launched undefined
it('an end away from the launch spot goes to the program', …);
  // same IG set-up with button cmds [asm.jumpObject(imm(3))], object 3 = [asm.playPl(imm(0))] → after ENTER + settle the launch is over (PLAY_STOP),
  // and port.calls contains 'play 00000 - -'
it('a button that stays in the playlist keeps the launch', …);
  // button cmds [asm.set('move', reg(5), imm(42)), asm.linkMk(imm(0))] or a plain SET: launched stays true, playlistEnded changes nothing
it('resumeTitle with a launched position restores the launch', async () => {
  const { nav, port } = setup({ objects: jumping }); // from the resumeTitle describe: move `jumping` and `position` to module scope
  port.onOpen = (id, a) => nav.playlistStarted(id, a.item ?? 0);
  const saved = position(3, 2, { launched: true });
  expect(nav.resumeTitle(1, 1, at, saved)).toBe('position');
  await flush();
  expect(nav.programPosition()).toEqual(saved);
  nav.playlistEnded();
  await flush();
  expect(port.calls).toEqual(['play 00001 0 -']);
});
it('a launched position that does not fit resumes by search, still launched', …);
  // position(9, 0, { launched: true }) → 'search'; programPosition() playing { object: 3, pc: 1 }, launched true; playlistEnded changes nothing
it('a position without the flag resumes under the program as before', …);
  // position(3, 2) → playlistEnded plays 'play 00000 - -' (already covered above; assert launched undefined here)
```

- [ ] **Step 2: Run** `npx vitest run packages/engine/src/nav/navigator.test.ts -t "launchPlaylist"`. Expected: the new tests FAIL (the menu test at the last `toHaveLength`, the handover tests on `launched`).
- [ ] **Step 3: Implement** the transitions.
- [ ] **Step 4: Run** `npx vitest run packages/engine/src/nav packages/engine/src/hdmv tests/vm-trace`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(engine): a launched playlist hands over to the disc on a menu choice and comes back on the menu's resume`.

### Task 4: `Player.openAt` launches

**Files:**
- Modify: `packages/engine/src/player.ts` (`openAt`, its doc comment, `preferredAudio`)
- Test: `packages/engine/src/player.test.ts` (describe 'Player opening at a place (resume)')
- Modify as the suite requires: other tests that open a disc with movie objects at a playlist with `hdmv: null`.

**Interfaces:**
- Consumes: `Navigator.launchPlaylist(playlist, at): number | false`.
- Produces: log lines `Playlist <id> plays under title <n>'s program` and `No title's program plays playlist <id>: playing it directly`.

Behaviour: in `openAt`, after the DVD and `hdmv` branches and before the direct path, when `!hdmv && disc.format !== 'dvd' && disc.movieObjects`:
1. `setState('idle')`; `regs = newProgramRegs(disc.index, disc.usesBdj)`.
2. With `start.playback`: write PSR2 and PSR3, and PSR1 unless `levelAudioOf(this.discSpec) !== null`. Without it, and not at a level: PSR1 = `preferredAudio(item, regs)` when it names a stream (the language pick direct playback makes; `preferredAudio` gains a `regs` parameter defaulting to `this.pgRegs`).
3. `nav = createNavigator(disc, regs)`; `this.navigator = nav`; `nav.launchPlaylist(Number(start.playlistId), at)`; on a title: log and return. On false: `stopNavigator()`, log, and fall through to the direct path unchanged.

- [ ] **Step 1: Failing tests** (with `indirectTitle`, `readPlace`, `chapterIds`, `times` of that describe):

```ts
it('an open at a playlist with no title parks the program of the title that plays it', async () => {
  const logs: string[] = [];
  const h = await indirectTitle(true, (m) => logs.push(m));
  await h.player.handle({ type: 'open', disc: { kind: 'files', entries: h.entries }, start: { playlistId: '00001', timeUs: 1e6, hdmv: null, playback: null } });
  await untilPlaying(h);
  expect(chapterIds(h)).toEqual(['00001']);
  expect(times(h)[0]).toBeGreaterThanOrEqual(0.9e6);
  expect(h.events).toContainEqual({ type: 'title', title: 1 });
  const place = await readPlace(h);
  expect(place).toMatchObject({ mode: 'hdmv', title: 1 });
  expect(place.program).toMatchObject({ playing: { object: 3, pc: 0 }, launched: true });
  expect(logs).toContain("Playlist 00001 plays under title 1's program");
});
it('the launched playlist ends in ended, and plays again after ended', …);
  // open near the end (the playlist's duration from its `chapters`/`duration` event minus 0.5 s); step until lastState 'ended';
  // chapterIds still ['00001']; then { type: 'play' }, step until 'ended' again; chapterIds unchanged
it('Top Menu during a launched playlist runs the menu on the registers in use', …);
  // menuKey topMenu → chapterIds ['00001', '00000']; place.psrs[4] 0
it('a launched open carries the start point’s audio, subtitle and angle into the program’s registers', …);
  // indirectTitle's objects with audioStreams jpn/eng and two PG streams (as 'plays directly with the saved audio stream');
  // playback { psr1: 2, psr2: 0x80000002, psr3: 1 } → tracks selectedAudio [2], subtitles selected { pg: 2 }, place.psrs.slice(1, 3) [2, 0x80000002]
it('a launched open with no saved streams starts on the preferred audio language', …);
  // the same disc with the audio language preference set as the suite's existing language tests set it → selectedAudio is that stream
it('at a level, a launched open leaves the program’s PSR1 at the stream the level carries', …);
  // with the NAS-level harness of "Player switching a NAS disc's quality level" if it can carry movie objects; else assert through the
  // regs: PSR1 after the open equals levelAudioOf's stream although playback.psr1 names another
it('an open at a playlist no title plays is direct, as before', …);
  // indirectTitle(false): place mode 'none', log "No title's program plays playlist 00001: playing it directly"
it('a picked playlist stays a raw pick', …);
  // indirectTitle(true), normal open (First Play), playPlaylist '00000' → place mode 'none'
```

- [ ] **Step 2: Run** `npx vitest run packages/engine/src/player.test.ts -t "resume"`. Expected: the launch tests FAIL (`mode: 'none'`, no `title` event).
- [ ] **Step 3: Implement.** Update `openAt`'s doc comment to describe the three ways a start point opens.
- [ ] **Step 4: Run** `npm run devsite:model && npx vitest run packages/engine` and fix what the launch changes in existing tests: an expectation that an HDMV disc opened at a playlist emits no navigator events or reads back `mode: 'none'` becomes the launched expectation when a title plays that playlist; expectations on discs without movie objects (`disc1`) must not change. Each changed expectation gets one line in the ledger.
- [ ] **Step 5: Run** `npm run typecheck && npm test`. Expected: PASS (known load flakes named in the ledger with a single-file rerun).
- [ ] **Step 6: Commit** `feat(engine): a playlist opened directly plays with the disc's program behind it`.

### Task 5: End to end, and the documentation

**Files:**
- Modify: `tests/e2e/nas.spec.ts` (beside 'a play link starts at its time even when First Play plays something first')
- Modify: `CHANGELOG.md`, `docs/known-issues.md`, `docs/playing-discs.md`, `docs/nas.md`, `docs/superpowers/specs/2026-10-20-permalinks-resume-design.md` (§6.3 pointer)

- [ ] **Step 1: Failing E2E** `test('an episode opened by a play link has the disc’s menu behind it, and still ends on its own', …)`: on `disc-menu` (title 1 plays 00000; the top menu is 00001), open `/nas/play/<key>?pl=00000&t=2&telemetry=1`, wait for playing on 00000, press the Top Menu control the menu specs use, expect `data-playlist` `00001`. Then open the same link with `t` one second before the feature's end and expect the player's state to become `ended` with `data-playlist` still `00000`.
- [ ] **Step 2: Run** `npm run build && npx playwright test tests/e2e/nas.spec.ts --project=chromium -g "menu behind it"`. Expected before Task 4: FAIL; now PASS.
- [ ] **Step 3: Run** `npx playwright test tests/e2e/nas.spec.ts tests/e2e/menus.spec.ts tests/e2e/permalinks.spec.ts --project=chromium` (one checkout's NAS E2E at a time). Fix expectations the launch changes, as in Task 4.
- [ ] **Step 4: Documentation.**
  - `CHANGELOG.md`, Unreleased, Changed: "An episode opened from the library, a play link or a resume now has the disc's own menus behind it on HDMV discs: Top Menu and the pop-up menu work and know the audio and subtitles in use. The episode still ends with Up next."
  - `docs/known-issues.md`: a new entry: what a directly opened playlist gets (the program of the first title that plays it; default variables, since First Play and the menu never ran; no disc restrictions and the player's own ending until something is chosen in a menu) and what it doesn't (playlists no title's program names outright or through its jumps; BD-J and DVD; the player's own picker). *Revisit if* a disc's menu needs First Play's variables.
  - `docs/playing-discs.md` and `docs/nas.md`: where they describe opening an episode and the menus, say the menus are available and that choosing something in the disc's menu hands the ending to the disc.
  - Resume spec §6.3: a pointer to the design.
- [ ] **Step 5: Run** `npx vitest run tests/documentation.test.ts src/ui/help`. Expected: PASS.
- [ ] **Step 6: Commit** `feat: episodes opened from the library keep the disc's menus (E2E, docs)`.
