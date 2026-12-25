// SPDX-License-Identifier: LGPL-3.0-or-later
import { expect, test, type Page } from '@playwright/test';
import { isLinuxWebKit, LINUX_WEBKIT_REALTIME } from './support';
import { pausedClockUs, recordTelemetrySamples, telemetry, telemetrySamples, type TelemetrySample } from './telemetry';

// fixtures/synthetic/disc-sacd (scripts/make-sacd-disc.ts, README there): one image, album "Starfall Wanderer", three
// tracks "Lantern Road I", "II" and "III" on an album time of 3.2667 s (chapters at 0, 1.2 s and 2.4667 s). Its
// stereo area plays 440 Hz at -12 dB in track 1 (0 to 1.2 s) and 1760 Hz at -24 dB in track 2 (1.2 to 2.4 s); after a
// pause of five frames track 3 is digital silence. A second area, "5.1 surround" (DST frames), lines up with it.
//
// An album needs no video decoder: it plays wherever the page plays sound, so every desktop project runs this file.
// The real-time tests skip in WebKit on Linux, as every spec's do; in Firefox on Linux (CI, no audio output) the clock
// runs on the wall, so the checks that need the audio clock are left out there, as vcd.spec.ts leaves them out.

const ISO = 'fixtures/synthetic/disc-sacd/disc-sacd.iso';

/** Why the audio clock and underrun checks are left out in Firefox on Linux. */
const NO_FIREFOX_AUDIO = 'Firefox on Linux (CI) has no running audio output, so the album plays with no sound decoded; these checks run in Firefox on macOS';
const skipsAudio = (browserName: string): boolean => browserName === 'firefox' && process.platform === 'linux';

/** A4 and A6 on the visualizer's 96 pitch bands (C2 to C7). */
const A4_BAND = 52;
const A6_BAND = 90;
const BANDS = 96;
/** What telemetry says is decoded: the stereo area's plain DSD, then the 5.1 area's DST frames, six channels. */
const STEREO_DECODING = 'DSD, stereo';
const SURROUND_DECODING = 'DSD (DST), 5.1';

interface Visualizer {
  readonly mode: 'beam' | 'score' | 'off';
  readonly step: number;
  readonly level: number;
  readonly peakBand: number;
}

type Sample = TelemetrySample & { visualizer?: Visualizer | null };

const sample = async (page: Page): Promise<Sample | null> => (await telemetry(page)) as Sample | null;

/** Loads the page (recording every telemetry sample) and picks the image: it opens to its one album. */
async function openAlbum(page: Page, query = ''): Promise<void> {
  await recordTelemetrySamples(page);
  await page.goto(`/?telemetry=1${query}`);
  await pickImage(page);
}

async function pickImage(page: Page): Promise<void> {
  await page.getByTestId('iso-input').setInputFiles(ISO);
  await expect(page.getByTestId('playlist-picker')).toBeVisible({ timeout: 15_000 });
}

/** Plays the album from its start and waits until its clock has moved. */
async function playAlbum(page: Page): Promise<void> {
  await page.getByTestId('playlist-A01').click();
  await expect(page.getByTestId('player')).toHaveAttribute('data-playlist', 'A01', { timeout: 15_000 });
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'playing', { timeout: 15_000 });
  await expect.poll(async () => (await sample(page))?.clockUs ?? 0, { timeout: 10_000 }).toBeGreaterThan(0);
}

async function seekTo(page: Page, us: number): Promise<void> {
  await page.getByTestId('seek').evaluate((el, value) => {
    const input = el as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, String(value));
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, us);
}

/**
 * Stops the album where it is, however short it is: a pause, or, if the album reached its end first, its end. Either
 * way a seek then leaves it paused at the time sought.
 */
async function holdPaused(page: Page): Promise<void> {
  const player = page.getByTestId('player');
  if ((await player.getAttribute('data-state')) === 'playing') await page.getByTestId('play-toggle').click();
  await expect(player).toHaveAttribute('data-state', /paused|ended/);
}

/**
 * Plays from `fromUs` and pauses as soon as the page's time reaches `atUs`, then returns where the clock stopped and
 * the telemetry taken there. The page's time moves in steps of a quarter second, so the clock stops up to about that
 * much later; callers check it lies in the track they meant.
 */
async function pauseAt(page: Page, fromUs: number, atUs: number): Promise<{ clockUs: number; t: Sample }> {
  const player = page.getByTestId('player');
  await holdPaused(page);
  await seekTo(page, fromUs);
  await expect.poll(async () => Math.abs(Number(await page.getByTestId('seek').inputValue()) - fromUs), { timeout: 5_000 }).toBeLessThan(100_000);
  await expect(player).toHaveAttribute('data-state', 'paused');
  const start = (await telemetrySamples(page)).length;
  // played and watched in the page, so the pause follows the time without a round trip to the test
  await page.getByTestId('seek').evaluate(
    (el, at) =>
      new Promise<void>((resolve) => {
        const input = el as HTMLInputElement;
        const toggle = document.querySelector('[data-testid="play-toggle"]') as HTMLButtonElement;
        const look = (): void => {
          if (Number(input.value) >= at) {
            toggle.click();
            resolve();
          } else requestAnimationFrame(look);
        };
        toggle.click();
        requestAnimationFrame(look);
      }),
    atUs,
  );
  await expect(player).toHaveAttribute('data-state', 'paused');
  const clockUs = await pausedClockUs(page, start);
  const t = (await telemetrySamples(page, start)).reverse().find((s) => s.clockUs === clockUs) as Sample;
  return { clockUs, t };
}

/** Hidden while the canvas is read: everything the page draws over it. */
const OVERLAYS = '.control-bar, .notices, .album-caption, .picker-backdrop { visibility: hidden !important; }';
/** `--night-deep`, the visualizer's background. */
const BACKGROUND: readonly [number, number, number] = [7, 14, 38];
/** How far from the background a pixel must be to count as lit: more than Beam's glow ever reaches. */
const LIT = 64;

interface CanvasRead {
  readonly width: number;
  readonly height: number;
  /** Per column, the lit pixels more than `band` from the vertical centre. */
  readonly offCentre: number[];
  /** Per row, the lit pixels left of `leftOf`. */
  readonly rowLeft: number[];
  /** The farthest any lit pixel lies from the vertical centre, in pixels; -1 when none is lit. */
  readonly farthest: number;
  /** The greatest difference of any pixel from the background, in any channel. */
  readonly maxDelta: number;
}

/** Reads the player's canvas from a screenshot with the overlays hidden: what is lit, by column and by row. */
async function readCanvas(page: Page, band: number, leftOf: number): Promise<CanvasRead> {
  const png = await page.getByTestId('video-canvas').screenshot({ style: OVERLAYS, animations: 'disabled' });
  return page.evaluate(
    async ({ b64, band, leftOf, bg, lit }) => {
      const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
      const ctx = new OffscreenCanvas(image.width, image.height).getContext('2d')!;
      ctx.drawImage(image, 0, 0);
      const { width, height } = image;
      const d = ctx.getImageData(0, 0, width, height).data;
      const cy = height / 2;
      const offCentre = new Array<number>(width).fill(0);
      const rowLeft = new Array<number>(height).fill(0);
      let farthest = -1;
      let maxDelta = 0;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const i = (y * width + x) * 4;
          const delta = Math.max(Math.abs(d[i]! - bg[0]), Math.abs(d[i + 1]! - bg[1]), Math.abs(d[i + 2]! - bg[2]));
          maxDelta = Math.max(maxDelta, delta);
          if (delta <= lit) continue;
          const off = Math.abs(y + 0.5 - cy);
          farthest = Math.max(farthest, off);
          if (off > band * height) offCentre[x]!++;
          if (x < leftOf * width) rowLeft[y]!++;
        }
      }
      return { width, height, offCentre, rowLeft, farthest, maxDelta };
    },
    { b64: png.toString('base64'), band, leftOf, bg: BACKGROUND, lit: LIT },
  );
}

/** The index of the largest value. */
const argmax = (values: readonly number[]): number => values.reduce((best, v, i) => (v > values[best]! ? i : best), 0);

async function chooseVisualizer(page: Page, mode: 'beam' | 'score' | 'off'): Promise<void> {
  await page.getByTestId('player').hover();
  await page.getByTestId('video-output-menu').click();
  await page.getByTestId(`visualizer-${mode}`).click();
  await expect.poll(async () => (await sample(page))?.visualizer?.mode, { timeout: 5_000 }).toBe(mode);
}

async function menuChoice(page: Page): Promise<string | null> {
  await page.getByTestId('player').hover();
  await page.getByTestId('video-output-menu').click();
  const checked = page.locator('[data-testid^="visualizer-"][aria-checked="true"]');
  await expect(checked).toHaveCount(1);
  const id = await checked.getAttribute('data-testid');
  await page.keyboard.press('Escape');
  return id;
}

test('the image opens to the album, named, with its three tracks, and an album has no picture controls', async ({ page }) => {
  await openAlbum(page);
  const album = page.getByTestId('playlist-A01');
  await expect(page.getByTestId('playlist-picker').locator('[data-testid^="playlist-"]')).toHaveCount(1);
  await expect(album).toContainText('Starfall Wanderer');
  await expect(album).toContainText('0:03');
  await expect(album).toContainText('3 chapters');
  await expect(page.getByTestId('error')).toHaveCount(0);
  await album.click();
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'playing', { timeout: 15_000 });
  await holdPaused(page);
  await expect(page.getByTestId('album-title')).toHaveText('Starfall Wanderer');
  await expect(page.getByTestId('player').locator('.chapter-tick')).toHaveCount(3);
  // the caption names the track at the time, seeking while paused
  for (const [us, name] of [[600_000, 'Lantern Road I'], [1_800_000, 'Lantern Road II'], [2_900_000, 'Lantern Road III']] as const) {
    await seekTo(page, us);
    await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'paused');
    await expect(page.getByTestId('album-track')).toHaveText(name);
  }
  for (const id of ['fast-forward', 'rewind', 'subtitle-menu', 'shader-menu']) await expect(page.getByTestId(id), id).toHaveCount(0);
  await expect(page.getByTestId('audio-menu')).toBeVisible();
});

test('the album plays on the audio clock from track 1 into track 2 with no underrun', async ({ page, browserName }) => {
  test.skip(isLinuxWebKit(browserName), LINUX_WEBKIT_REALTIME);
  await openAlbum(page);
  await playAlbum(page);
  const { clockUs: early } = await pauseAt(page, 0, 300_000);
  await expect(page.getByTestId('album-track')).toHaveText('Lantern Road I');
  const before = (await sample(page))!;
  // played on from track 1 across the change into track 2
  const { clockUs, t: after } = await pauseAt(page, early, 1_600_000);
  expect(clockUs).toBeGreaterThan(1_500_000);
  expect(clockUs).toBeLessThan(2_400_000);
  await expect(page.getByTestId('album-track')).toHaveText('Lantern Road II');
  expect(after.audioDecodeErrors).toBe(0);
  if (skipsAudio(browserName)) {
    test.info().annotations.push({ type: 'skipped check', description: NO_FIREFOX_AUDIO });
  } else {
    expect(after.audioCodec).toBe('DSD');
    expect(after.clockMode).toBe('audio');
    expect(typeof before.audioUnderruns).toBe('number');
    expect(typeof after.audioUnderruns).toBe('number');
    expect(after.audioUnderruns).toBe(before.audioUnderruns);
  }
  await page.getByTestId('play-toggle').click();
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'ended', { timeout: 10_000 });
});

test('a seek lands on its frame and the caption follows; 5.1 surround keeps the time and goes on playing', async ({ page, browserName }) => {
  test.skip(isLinuxWebKit(browserName), LINUX_WEBKIT_REALTIME);
  await openAlbum(page);
  await playAlbum(page);
  await holdPaused(page);
  const start = (await telemetrySamples(page)).length;
  await seekTo(page, 2_000_000);
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'paused');
  // within two frames (1/75 s each) of the time asked
  const TWO_FRAMES_US = 2 * (1e6 / 75);
  await expect.poll(async () => Math.abs(((await sample(page))?.clockUs ?? 0) - 2_000_000), { timeout: 5_000 }).toBeLessThanOrEqual(TWO_FRAMES_US);
  expect(Math.abs((await pausedClockUs(page, start)) - 2_000_000)).toBeLessThanOrEqual(TWO_FRAMES_US);
  await expect(page.getByTestId('album-track')).toHaveText('Lantern Road II');

  // played in track 1 and paused there, then over to the 5.1 area while paused: nothing races the album's end
  const { clockUs: atSwitchUs, t: stereo } = await pauseAt(page, 300_000, 500_000);
  if (!skipsAudio(browserName)) expect(stereo.audioDecoding).toBe(STEREO_DECODING);
  await page.getByTestId('player').hover();
  await page.getByTestId('audio-menu').click();
  await expect(page.getByTestId('audio-track-2')).toContainText('5.1 surround');
  const switchedFrom = (await telemetrySamples(page)).length;
  await page.getByTestId('audio-track-2').click();
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'paused');
  // the time holds across the switch
  expect(Math.abs((await pausedClockUs(page, switchedFrom)) - atSwitchUs)).toBeLessThanOrEqual(200_000);
  // and the album plays on from there, from the 5.1 area
  await page.getByTestId('play-toggle').click();
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'playing');
  if (skipsAudio(browserName)) test.info().annotations.push({ type: 'skipped check', description: NO_FIREFOX_AUDIO });
  else await expect.poll(async () => (await sample(page))?.audioDecoding ?? null, { timeout: 5_000 }).toBe(SURROUND_DECODING);
  await expect.poll(async () => (await sample(page))?.clockUs ?? 0, { timeout: 5_000 }).toBeGreaterThan(atSwitchUs);
  const playing = (await sample(page))!;
  expect(playing.clockUs).toBeLessThan(atSwitchUs + 2_800_000);
  expect(playing.audioDecodeErrors).toBe(0);
  if (!skipsAudio(browserName)) expect(playing.clockMode).toBe('audio');
  // the clock went on from the switch's time, not from the start
  const after = await telemetrySamples(page, switchedFrom);
  expect(Math.min(...after.map((t) => t.clockUs))).toBeGreaterThanOrEqual(atSwitchUs - 200_000);
});

/** The time of the place this device keeps for the album (its `places` store in IndexedDB), or null while it has none. */
async function savedPlaceUs(page: Page): Promise<number | null> {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('bluray-web');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      const all = await new Promise<{ place: { playlistId: string; timeUs: number } }[]>((resolve, reject) => {
        const req = db.transaction('places').objectStore('places').getAll();
        req.onsuccess = () => resolve(req.result as { place: { playlistId: string; timeUs: number } }[]);
        req.onerror = () => reject(req.error);
      });
      return all.find((r) => r.place.playlistId === 'A01')?.place.timeUs ?? null;
    } catch {
      return null; // the store is made with the first place
    } finally {
      db.close();
    }
  });
}

test('the album remembers its place on this device and resumes there', async ({ page, browserName }) => {
  test.skip(isLinuxWebKit(browserName), LINUX_WEBKIT_REALTIME);
  await openAlbum(page, '&placemin=1');
  await playAlbum(page);
  const { clockUs } = await pauseAt(page, 1_500_000, 2_000_000);
  expect(clockUs).toBeGreaterThan(1_900_000);
  // a pause saves at once: the place is in the store before the reload
  await expect.poll(() => savedPlaceUs(page), { timeout: 5_000 }).toBeGreaterThan(clockUs - 300_000);
  const saved = (await savedPlaceUs(page))!;
  await page.reload();
  await page.getByTestId('iso-input').setInputFiles(ISO);
  await expect(page.getByTestId('resume-prompt')).toBeVisible({ timeout: 10_000 });
  // Resume is pressed in the page, which then notes the seek bar's time on every frame the player says it plays
  const seen = await page.evaluate(
    () =>
      new Promise<number[]>((resolve) => {
        const times: number[] = [];
        let ticks = 0;
        const timer = setInterval(() => {
          // the player is drawn once the disc opens: looked for on every tick
          const player = document.querySelector('[data-testid="player"]');
          const seek = document.querySelector<HTMLInputElement>('[data-testid="seek"]');
          if (player?.getAttribute('data-state') === 'playing' && player.getAttribute('data-playlist') === 'A01' && seek) times.push(Number(seek.value));
          if (++ticks >= 150) {
            clearInterval(timer);
            resolve(times);
          }
        }, 10);
        document.querySelector<HTMLButtonElement>('[data-testid="resume-at"]')!.click();
      }),
  );
  expect(seen.length, 'frames seen playing within 1.5 s of Resume').toBeGreaterThan(0);
  // from the first frame it plays, the album is at the place: it never starts from the top and seeks there after
  expect(Math.min(...seen), `times while playing: ${seen.slice(0, 5).join(', ')}…`).toBeGreaterThanOrEqual(saved - 300_000);
  await expect.poll(async () => (await sample(page))?.clockUs ?? 0, { timeout: 5_000 }).toBeGreaterThanOrEqual(saved - 300_000);
});

test('Beam lights the band of the tone that sounds, and only the line in silence', async ({ page, browserName }) => {
  test.skip(isLinuxWebKit(browserName), LINUX_WEBKIT_REALTIME);
  test.skip(skipsAudio(browserName), NO_FIREFOX_AUDIO);
  await openAlbum(page);
  await playAlbum(page);
  expect((await sample(page))!.visualizer?.mode).toBe('beam');

  const one = await pauseAt(page, 0, 500_000);
  expect(one.clockUs).toBeGreaterThan(400_000);
  expect(one.clockUs).toBeLessThan(1_100_000);
  expect(Math.abs(one.t.visualizer!.peakBand - A4_BAND)).toBeLessThanOrEqual(1);
  const lit = await readCanvas(page, 0.05, 0);
  const column = argmax(lit.offCentre);
  const bandX = (0.06 + (A4_BAND / (BANDS - 1)) * 0.88) * lit.width;
  const bandWidth = (0.88 * lit.width) / (BANDS - 1);
  test.info().annotations.push({ type: 'beam', description: `paused at ${one.clockUs} us; brightest column ${column}, A4 at ${bandX.toFixed(1)}` });
  expect(lit.offCentre[column]).toBeGreaterThan(0.05 * lit.height);
  expect(Math.abs(column - bandX), `brightest column ${column}, A4 at ${bandX.toFixed(1)}`).toBeLessThanOrEqual(1.5 * bandWidth);
  // and nothing lifted out of the line further than eight bands from it: the tone is not smeared over the spectrum
  const far = lit.offCentre.flatMap((n, x) => (n > 0 && Math.abs(x - bandX) > 8 * bandWidth ? [x] : []));
  expect(far, 'columns lit off the line far from A4').toEqual([]);

  const two = await pauseAt(page, 1_400_000, 1_700_000);
  expect(two.clockUs).toBeGreaterThan(1_500_000);
  expect(two.clockUs).toBeLessThan(2_300_000);
  expect(Math.abs(two.t.visualizer!.peakBand - A6_BAND)).toBeLessThanOrEqual(1);

  const three = await pauseAt(page, 2_550_000, 2_800_000);
  expect(three.clockUs).toBeGreaterThan(2_750_000);
  expect(three.t.visualizer!.peakBand).toBe(-1);
  const quiet = await readCanvas(page, 0.04, 0);
  expect(quiet.farthest, 'lit pixels away from the line').toBeLessThanOrEqual(0.04 * quiet.height);
  expect(quiet.farthest).toBeGreaterThanOrEqual(0); // the line itself is drawn
});

test('Score keeps track 1 as a streak at its pitch, left of the now line', async ({ page, browserName }) => {
  test.skip(isLinuxWebKit(browserName), LINUX_WEBKIT_REALTIME);
  test.skip(skipsAudio(browserName), NO_FIREFOX_AUDIO);
  await openAlbum(page);
  await playAlbum(page);
  await chooseVisualizer(page, 'score');
  // from the start again (a seek starts the history afresh), through track 1, paused early in track 2
  const { clockUs, t } = await pauseAt(page, 0, 1_600_000);
  expect(clockUs).toBeGreaterThan(1_500_000);
  expect(clockUs).toBeLessThan(2_300_000);
  expect(t.visualizer!.mode).toBe('score');
  // left of the now line (86 %) and clear of its glow (at most about 4 % of the width at full level)
  const read = await readCanvas(page, 0, 0.81);
  const pitchY = (band: number): number => (0.92 - (band * 0.84) / (BANDS - 1)) * read.height;
  const bandHeight = (0.84 * read.height) / (BANDS - 1);
  const near = (band: number): number => {
    let n = 0;
    for (let y = Math.floor(pitchY(band) - 1.5 * bandHeight); y <= Math.ceil(pitchY(band) + 1.5 * bandHeight); y++) n += read.rowLeft[y] ?? 0;
    return n;
  };
  // track 1 lasted 1.2 s of the 12 s across the history: a streak about a tenth of its width long
  const streak = Math.max(...read.rowLeft.slice(Math.floor(pitchY(A4_BAND) - 1.5 * bandHeight), Math.ceil(pitchY(A4_BAND) + 1.5 * bandHeight) + 1));
  test.info().annotations.push({ type: 'score', description: `paused at ${clockUs} us; A4 streak ${streak} px of ${read.width}` });
  expect(streak, 'the longest row of the A4 streak').toBeGreaterThan(0.04 * read.width);
  // and nothing far from the two tones' pitches
  expect(near(20), 'lit pixels at band 20').toBe(0);
  expect(near(70), 'lit pixels at band 70').toBe(0);
  expect(near(A4_BAND)).toBeGreaterThan(0);
});

test('Off draws the background alone under the caption, and the choice survives a reload', async ({ page, browserName }) => {
  test.skip(isLinuxWebKit(browserName), LINUX_WEBKIT_REALTIME);
  await openAlbum(page);
  await playAlbum(page);
  await chooseVisualizer(page, 'off');
  const { t } = await pauseAt(page, 0, 600_000);
  expect(t.visualizer!.mode).toBe('off');
  expect(t.visualizer!.peakBand).toBe(-1);
  await expect(page.getByTestId('album-caption')).toBeVisible();
  await expect(page.getByTestId('album-title')).toHaveText('Starfall Wanderer');
  const read = await readCanvas(page, 0, 0);
  expect(read.maxDelta, 'the most any pixel differs from the background').toBeLessThanOrEqual(6);

  await page.reload();
  await pickImage(page);
  await playAlbum(page);
  expect(await menuChoice(page)).toBe('visualizer-off');
  await expect.poll(async () => (await sample(page))?.visualizer?.mode, { timeout: 5_000 }).toBe('off');
});

test('with reduced motion asked for and nothing saved, the visualizer starts Off', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openAlbum(page);
  expect(await page.evaluate(() => localStorage.getItem('bluray-web:visualizer'))).toBeNull();
  await page.getByTestId('playlist-A01').click();
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'playing', { timeout: 15_000 });
  expect(await menuChoice(page)).toBe('visualizer-off');
  await expect.poll(async () => (await sample(page))?.visualizer?.mode, { timeout: 5_000 }).toBe('off');
});
