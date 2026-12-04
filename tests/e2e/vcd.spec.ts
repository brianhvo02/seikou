// SPDX-License-Identifier: LGPL-3.0-or-later
import { expect, test, type Page } from '@playwright/test';
import { isLinuxWebKit, LINUX_WEBKIT_REALTIME, setFolder } from './support';
import { collectWindows, expectInSync, telemetry, type TelemetrySample } from './telemetry';

// fixtures/synthetic/disc-vcd and disc-svcd (scripts/make-vcd-disc.ts, READMEs there). The Video CD has no playback
// control: "Track 1" (T02) is 4 s of MPEG-1 with Layer II sound at 44.1 kHz; "Track 2" (T03) is 6 s with entry points
// near 2 s and 4 s and a second audio stream. The Super Video CD's one track (T02) is 3 s of interlaced MPEG-2.

const VCD = 'fixtures/synthetic/disc-vcd';
const SVCD = 'fixtures/synthetic/disc-svcd';
const VCD_FILES = ['Starfall Wanderer.cue', 'Starfall Wanderer (Track 1).bin', 'Starfall Wanderer (Track 2).bin', 'Starfall Wanderer (Track 3).bin'].map((name) => `${VCD}/${name}`);

const sample = async (page: Page): Promise<TelemetrySample | null> => telemetry(page);

/** Why the A/V sync check is left out in Firefox on Linux (CI), as the DVD spec leaves it out there. */
const NO_FIREFOX_AUDIO = 'Firefox on Linux (CI) has no running audio output; the sync check runs in Firefox on macOS';
const skipsSync = (browserName: string): boolean => browserName === 'firefox' && process.platform === 'linux';

/** Opens a fixture as a picked folder: a Video CD without playback control opens to the list of its tracks. */
async function openDisc(page: Page, disc = VCD, query = ''): Promise<void> {
  await page.goto(`/?telemetry=1&videopath=canvas${query}`);
  await setFolder(page.getByTestId('folder-input'), disc);
  await expect(page.getByTestId('playlist-picker')).toBeVisible({ timeout: 15_000 });
}

/** Picks track `id` from the list and waits for its first presented picture. */
async function playTrack(page: Page, id: string): Promise<void> {
  await page.getByTestId(`playlist-${id}`).click();
  await expect(page.getByTestId('player')).toHaveAttribute('data-playlist', id, { timeout: 15_000 });
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'playing', { timeout: 15_000 });
  await expect.poll(async () => (await sample(page))?.framesPresented ?? 0, { timeout: 15_000 }).toBeGreaterThan(0);
}

async function seekTo(page: Page, us: number): Promise<void> {
  await page.getByTestId('seek').evaluate((el, value) => {
    const input = el as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, String(value));
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, us);
}

test('a Video CD opens to its two tracks, named and timed, with no notice', async ({ page }) => {
  await openDisc(page);
  await expect(page.getByTestId('playlist-picker').locator('[data-testid^="playlist-"]')).toHaveCount(2);
  await expect(page.getByTestId('playlist-T02')).toContainText('Track 1');
  await expect(page.getByTestId('playlist-T02')).toContainText('0:04');
  await expect(page.getByTestId('playlist-T03')).toContainText('Track 2');
  await expect(page.getByTestId('playlist-T03')).toContainText('0:06');
  await expect(page.getByTestId('playlist-T03')).toContainText('3 chapters');
  await expect(page.getByRole('status').filter({ hasText: 'menus' })).toHaveCount(0);
  await expect(page.getByTestId('error')).toHaveCount(0);
});

test('track 1 plays in sync with its sound, and track 2 follows it', async ({ page, browserName }) => {
  test.skip(isLinuxWebKit(browserName), LINUX_WEBKIT_REALTIME);
  await openDisc(page);
  await playTrack(page, 'T02');
  const said = async (): Promise<string> => (await page.getByRole('status').allInnerTexts()).join(' | ');
  const windows = await collectWindows(page, 3_000_000);
  expect(windows.length).toBeGreaterThan(3);
  if (skipsSync(browserName)) {
    test.info().annotations.push({ type: 'skipped check', description: NO_FIREFOX_AUDIO });
  } else {
    const notices = await said();
    for (const w of windows) expect(w.clockMode, `at ${w.clockUs} us; notices: ${notices}`).toBe('audio');
    expectInSync(windows);
  }
  const t = (await sample(page))!;
  expect(t.decoderErrors ?? 0).toBe(0);
  expect(t.audioDecodeErrors ?? 0).toBe(0);
  // the disc plays through: the next track starts by itself
  await expect(page.getByTestId('player')).toHaveAttribute('data-playlist', 'T03', { timeout: 10_000 });
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'playing', { timeout: 10_000 });
  await expect.poll(async () => (await sample(page))?.clockUs ?? 0, { timeout: 10_000 }).toBeGreaterThan(500_000);
  await expect(page.getByRole('status').filter({ hasText: "can't be played" })).toHaveCount(0);
});

test('a seek and a chapter skip land in track 2, its second soundtrack plays, and the disc ends after it', async ({ page, browserName }) => {
  test.skip(isLinuxWebKit(browserName), LINUX_WEBKIT_REALTIME);
  await openDisc(page);
  await playTrack(page, 'T03');
  await expect(page.getByTestId('player').locator('.chapter-tick')).toHaveCount(3);
  await page.getByTestId('player').hover();
  await page.getByTestId('next-chapter').click();
  await expect.poll(async () => (await sample(page))?.clockUs ?? 0, { timeout: 5_000 }).toBeGreaterThan(1_900_000);
  expect((await sample(page))!.clockUs).toBeLessThan(3_500_000);
  await page.getByTestId('player').hover();
  await page.getByTestId('audio-menu').click();
  await expect(page.getByTestId('audio-track-1')).toHaveText(/MPEG-1 audio \(stereo\)/);
  await expect(page.getByTestId('audio-track-2')).toBeEnabled();
  await page.getByTestId('audio-track-2').click();
  await seekTo(page, 4_300_000);
  await expect.poll(async () => (await sample(page))?.clockUs ?? 0, { timeout: 5_000 }).toBeGreaterThan(4_300_000);
  const t = (await sample(page))!;
  expect(t.clockUs).toBeLessThan(5_600_000);
  if (skipsSync(browserName)) test.info().annotations.push({ type: 'skipped check', description: NO_FIREFOX_AUDIO });
  else expect(t.clockMode).toBe('audio');
  expect(t.decoderErrors ?? 0).toBe(0);
  expect(t.audioDecodeErrors ?? 0).toBe(0);
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'ended', { timeout: 10_000 });
  await expect(page.getByTestId('player')).toHaveAttribute('data-playlist', 'T03');
});

test('a Video CD track remembers its place on this device and resumes there', async ({ page, browserName }) => {
  test.skip(isLinuxWebKit(browserName), LINUX_WEBKIT_REALTIME);
  await openDisc(page, VCD, '&placemin=1');
  await playTrack(page, 'T03');
  await expect.poll(async () => (await sample(page))?.clockUs ?? 0, { timeout: 10_000 }).toBeGreaterThan(2_000_000);
  await page.keyboard.press('Space'); // a pause saves at once
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'paused');
  await page.waitForTimeout(500);
  await page.reload();
  await setFolder(page.getByTestId('folder-input'), VCD);
  await expect(page.getByTestId('resume-prompt')).toBeVisible({ timeout: 10_000 });
  await page.getByTestId('resume-at').click();
  await expect(page.getByTestId('player')).toHaveAttribute('data-playlist', 'T03', { timeout: 15_000 });
  await expect.poll(async () => (await sample(page))?.clockUs ?? 0, { timeout: 5_000 }).toBeGreaterThanOrEqual(2_000_000);
});

/**
 * How combed the picture on screen at `atUs` is: the difference between neighbouring rows over the difference
 * between rows two apart. Two moments woven into one frame put every other row in another place, so neighbours
 * differ far more than rows of the same field; a whole picture's rows differ about as much either way.
 */
async function combing(page: Page, atUs: number): Promise<{ ratio: number; deinterlaced: boolean; width: number; height: number }> {
  return page.evaluate(async (atUs) => {
    const take = (window as unknown as { __blurayCaptureVideo: (atUs: number) => Promise<{ width: number; height: number; rgba: Uint8ClampedArray; deinterlaced: boolean }> }).__blurayCaptureVideo;
    const c = await take(atUs);
    const luma = (x: number, y: number): number => {
      const i = (y * c.width + x) * 4;
      return 0.2126 * c.rgba[i]! + 0.7152 * c.rgba[i + 1]! + 0.0722 * c.rgba[i + 2]!;
    };
    let near = 0;
    let apart = 0;
    for (let y = 0; y + 2 < c.height; y++) {
      for (let x = 0; x < c.width; x += 2) {
        near += Math.abs(luma(x, y) - luma(x, y + 1));
        apart += Math.abs(luma(x, y) - luma(x, y + 2));
      }
    }
    return { ratio: near / Math.max(1, apart), deinterlaced: c.deinterlaced, width: c.width, height: c.height };
  }, atUs);
}

test('a Super Video CD plays with a picture and sound, deinterlaced: less combed than with deinterlacing off', async ({ page, browserName }) => {
  test.skip(isLinuxWebKit(browserName), LINUX_WEBKIT_REALTIME);
  await openDisc(page, SVCD);
  await expect(page.getByTestId('playlist-picker').locator('[data-testid^="playlist-"]')).toHaveCount(1);
  await playTrack(page, 'T02');
  const t = (await sample(page))!;
  expect(t.decoderErrors ?? 0).toBe(0);
  const d = (await page.evaluate(() => (window as unknown as { __blurayTelemetry?: { deinterlace?: { woven: string | null; cpu: string | null } | null } }).__blurayTelemetry?.deinterlace)) ?? null;
  const woven = d?.woven ?? null;
  test.skip(woven !== null && /^(The browser decodes to |WebGL2 is unavailable)/.test(woven), `no deinterlacer here: ${woven}`);
  // as the deinterlacing suite does: on a software WebGL renderer (CI's machines without a GPU) the fields are made
  // whole on the CPU, which that suite's own software renderer test checks
  test.skip(d?.cpu != null, `a software WebGL renderer (${d?.cpu}): fields made whole on the CPU`);
  const auto = await combing(page, 1_000_000);
  expect([auto.width, auto.height]).toEqual([480, 480]);
  expect(auto.deinterlaced).toBe(true);

  await page.getByTestId('player').hover();
  await page.getByTestId('video-output-menu').click();
  await page.getByTestId('deinterlace-off').click();
  await seekTo(page, 300_000);
  await expect.poll(async () => (await sample(page))?.clockUs ?? Infinity, { timeout: 5_000 }).toBeLessThan(1_000_000);
  const off = await combing(page, 1_000_000);
  expect(off.deinterlaced).toBe(false);
  expect(auto.ratio).toBeLessThan(off.ratio * 0.9);
  if (!skipsSync(browserName)) expect((await sample(page))!.clockMode).toBe('audio');
  await page.evaluate(() => localStorage.removeItem('bluray-web:deinterlace'));
});

test('a cue sheet picked with its track files opens the disc, and a cue sheet picked alone says what it needs', async ({ page }) => {
  await page.goto('/?telemetry=1&videopath=canvas');
  await expect(page.getByTestId('open-iso')).toHaveText('Open disc image');
  await page.getByTestId('iso-input').setInputFiles([VCD_FILES[0]!]);
  await expect(page.getByTestId('landing')).toContainText('"Starfall Wanderer.cue" was picked without all of its track files. Pick it together with "Starfall Wanderer (Track 1).bin"');
  await page.getByTestId('iso-input').setInputFiles([VCD_FILES[2]!]);
  await expect(page.getByTestId('landing')).toContainText('A .bin disc image needs its cue sheet: pick the .cue file together with every .bin file.');
  await page.getByTestId('iso-input').setInputFiles(VCD_FILES);
  await expect(page.getByTestId('playlist-picker')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('playlist-T02')).toContainText('Track 1');
  await expect(page.getByTestId('playlist-T03')).toContainText('Track 2');
});
