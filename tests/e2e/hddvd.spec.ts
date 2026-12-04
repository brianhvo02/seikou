// SPDX-License-Identifier: LGPL-3.0-or-later
import { expect, test, type Page } from '@playwright/test';
import { skipWithoutH264, setFolder } from './support';
import { collectWindows, expectInSync, telemetry, type TelemetrySample } from './telemetry';

// fixtures/synthetic/disc-hddvd (scripts/make-hddvd-disc.ts, README there): an HD DVD with no menus. Title 1,
// "Starfall Wanderer" (T01), is 8.008 s of H.264 in two clips joined seamlessly at 4.004 s, with AC-3 stereo
// ("Stereo", audio 1) and AC-3 5.1 ("Surround", audio 2), one subtitle stream ("Captions") with a caption at 1 to 3 s
// and one at 5 to 7 s, and chapters at 0, 2.5 and 6 s. Title 2, "Lantern Road" (T02), is 3.003 s of MPEG-2.

const DISC = 'fixtures/synthetic/disc-hddvd';
const NOTICE = "This HD DVD's own menus can't be shown here yet, so its titles are listed instead.";

const sample = async (page: Page): Promise<TelemetrySample | null> => telemetry(page);

/** Why the A/V sync check is left out in Firefox on Linux (CI), as the DVD spec leaves it out there. */
const NO_FIREFOX_AUDIO = 'Firefox on Linux (CI) has no running audio output; the sync check runs in Firefox on macOS';
const skipsSync = (browserName: string): boolean => browserName === 'firefox' && process.platform === 'linux';

type Spu = { substream: number; decoded: number; shown: boolean } | null;

/** Opens the fixture: an HD DVD opens to the list of its titles. */
async function openDisc(page: Page, query = ''): Promise<void> {
  await page.goto(`/?telemetry=1&videopath=canvas${query}`);
  await setFolder(page.getByTestId('folder-input'), DISC);
  await expect(page.getByTestId('playlist-picker')).toBeVisible({ timeout: 15_000 });
}

/** Picks title `id` from the list and waits for its first presented picture. */
async function playTitle(page: Page, id: string): Promise<void> {
  await page.getByTestId(`playlist-${id}`).click();
  await expect(page.getByTestId('player')).toHaveAttribute('data-playlist', id, { timeout: 15_000 });
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'playing', { timeout: 15_000 });
  await expect.poll(async () => (await sample(page))?.framesPresented ?? 0, { timeout: 15_000 }).toBeGreaterThan(0);
}

test('an HD DVD opens to its two titles, named and timed, the longest marked, with the notice about its menus once', async ({ page }) => {
  await openDisc(page);
  const picker = page.getByTestId('playlist-picker');
  await expect(picker.locator('[data-testid^="playlist-"]')).toHaveCount(2);
  await expect(page.getByTestId('playlist-T01')).toContainText('Starfall Wanderer');
  await expect(page.getByTestId('playlist-T01')).toContainText('0:08');
  await expect(page.getByTestId('playlist-T01')).toContainText('3 chapters');
  await expect(page.getByTestId('playlist-T01')).toContainText('Main feature');
  await expect(page.getByTestId('playlist-T02')).toContainText('Lantern Road');
  await expect(page.getByTestId('playlist-T02')).toContainText('0:03');
  await expect(page.getByRole('status').filter({ hasText: NOTICE })).toHaveCount(1);
  await expect(page.getByTestId('error')).toHaveCount(0);
});

test('title 1 plays in sync across the join of its clips, with its three chapters, and the notice is gone', async ({ page, browserName }) => {
  await openDisc(page);
  await skipWithoutH264(page);
  await playTitle(page, 'T01');
  await expect(page.getByRole('status').filter({ hasText: NOTICE })).toHaveCount(0);
  await expect(page.getByTestId('player').locator('.chapter-tick')).toHaveCount(3);
  const said = async (): Promise<string> => (await page.getByRole('status').allInnerTexts()).join(' | ');
  if (!skipsSync(browserName)) {
    await expect
      .poll(async () => {
        const t = await sample(page);
        return t?.clockMode === 'audio' && t.clockUs > 0 ? 'audio' : `${t?.clockMode ?? 'no telemetry'}; notices: ${await said()}`;
      }, { timeout: 10_000 })
      .toBe('audio');
  }
  const windows = await collectWindows(page, 7_500_000);
  expect(windows.length).toBeGreaterThan(5);
  // pictures were presented on both sides of the join at 4.004 s
  expect(windows.some((w) => w.clockUs < 3_800_000)).toBe(true);
  expect(windows.some((w) => w.clockUs > 4_300_000)).toBe(true);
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
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'ended', { timeout: 10_000 });
});

test('a seek past the join lands there and plays on', async ({ page }) => {
  await openDisc(page);
  await skipWithoutH264(page);
  await playTitle(page, 'T01');
  await page.keyboard.press('Space');
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'paused');
  await page.getByTestId('player').hover();
  const bar = await page.getByTestId('seek').boundingBox();
  if (!bar) throw new Error('seek bar not found');
  // 5.4 s of 8.008 s: in the second clip, well inside the 0:05 second
  await page.mouse.click(bar.x + (bar.width * 5.4) / 8.008, bar.y + bar.height / 2);
  await expect(page.getByTestId('time')).toContainText('0:05', { timeout: 5_000 });
  await expect.poll(async () => (await sample(page))?.clockUs ?? 0, { timeout: 5_000 }).toBeGreaterThan(4_900_000);
  expect((await sample(page))!.clockUs).toBeLessThan(5_900_000);
  await page.keyboard.press('Space');
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'playing');
  await expect.poll(async () => (await sample(page))?.clockUs ?? 0, { timeout: 5_000 }).toBeGreaterThan(5_900_000);
  expect((await sample(page))!.decoderErrors ?? 0).toBe(0);
});

test('the second audio track, under the disc’s name for it, is picked and plays', async ({ page, browserName }) => {
  await openDisc(page);
  await skipWithoutH264(page);
  await playTitle(page, 'T01');
  await page.getByTestId('player').hover();
  await page.getByTestId('audio-menu').click();
  await expect(page.getByTestId('audio-track-1')).toContainText('Stereo');
  await expect(page.getByTestId('audio-track-2')).toContainText('Surround');
  await expect(page.getByTestId('audio-track-2')).toBeEnabled();
  await page.getByTestId('audio-track-2').click();
  const at = (await sample(page))!.clockUs;
  await expect.poll(async () => (await sample(page))?.clockUs ?? 0, { timeout: 5_000 }).toBeGreaterThan(at + 1_000_000);
  const t = (await sample(page))!;
  if (skipsSync(browserName)) test.info().annotations.push({ type: 'skipped check', description: NO_FIREFOX_AUDIO });
  else expect(t.clockMode).toBe('audio');
  expect(t.audioDecodeErrors ?? 0).toBe(0);
  await expect(page.getByRole('status').filter({ hasText: "can't be played" })).toHaveCount(0);
});

test('turning the subtitles on draws the first caption at its time, and not after it', async ({ page }) => {
  await openDisc(page);
  await skipWithoutH264(page);
  await playTitle(page, 'T01');
  await page.keyboard.press('Space');
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'paused');
  await page.getByTestId('player').hover();
  await page.getByTestId('subtitle-menu').click();
  await expect(page.getByTestId('subtitle-pg-1')).toContainText('Captions');
  await page.getByTestId('subtitle-pg-1').click();
  // from the start, so the caption at 1 s is read with the stream on
  await page.getByTestId('seek').evaluate((el) => {
    const input = el as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '0');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await expect.poll(async () => (await sample(page))?.clockUs ?? -1, { timeout: 5_000 }).toBeLessThan(500_000);
  await page.getByTestId('player').hover();
  await page.getByTestId('play-toggle').click();
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'playing');
  const spu = async (): Promise<{ clockUs: number; spu: Spu }> => {
    const t = (await telemetry(page)) as (TelemetrySample & { dvdSubpicture: Spu }) | null;
    return { clockUs: t?.clockUs ?? 0, spu: t?.dvdSubpicture ?? null };
  };
  await expect.poll(async () => {
    const { clockUs, spu: s } = await spu();
    return clockUs > 1_200_000 && clockUs < 2_800_000 && s?.shown === true;
  }, { timeout: 10_000, intervals: [50] }).toBe(true);
  expect((await spu()).spu).toMatchObject({ substream: 0x20 });
  await expect.poll(async () => {
    const { clockUs, spu: s } = await spu();
    return clockUs > 3_200_000 && clockUs < 4_800_000 && s?.shown === false;
  }, { timeout: 10_000, intervals: [50] }).toBe(true);
});

test('the caption is drawn on the picture: white where its box is, the picture elsewhere', async ({ page }) => {
  await openDisc(page);
  // the check stands inside the caption's two seconds by playing up to them, so it needs playback in real time
  await skipWithoutH264(page);
  await playTitle(page, 'T01');
  await page.keyboard.press('Space');
  await page.getByTestId('player').hover();
  await page.getByTestId('subtitle-menu').click();
  await page.getByTestId('subtitle-pg-1').click();
  const seekTo = async (seconds: number): Promise<void> => {
    await page.getByTestId('seek').evaluate((el, value) => {
      const input = el as HTMLInputElement;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }, String(seconds * 1e6));
  };
  // read from the start so the caption's unit (at 1 s) is decoded, then stand inside its two seconds
  // (a slow machine can pause after the caption has gone, at 3 s: then go round again)
  for (let attempt = 0; attempt < 4; attempt++) {
    await seekTo(0);
    await page.getByTestId('play-toggle').click();
    await expect.poll(async () => (await sample(page))?.clockUs ?? 0, { timeout: 10_000, intervals: [50] }).toBeGreaterThan(1_500_000);
    await page.keyboard.press('Space');
    await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'paused');
    if (((await sample(page))?.clockUs ?? 0) < 2_800_000) break;
  }
  // the sample read right after the pause can be one from before the caption's time: wait for one that shows it
  await expect
    .poll(async () => ((await telemetry(page)) as (TelemetrySample & { dvdSubpicture: Spu }) | null)?.dvdSubpicture?.shown, { timeout: 5_000 })
    .toBe(true);
  // the caption is a white box with a black edge at x 220 to 419, y 300 to 323 of the 640x360 picture
  const pixel = async (x: number, y: number): Promise<number[]> =>
    page.getByTestId('player').locator('canvas.player-canvas').evaluate(async (el, [px, py]) => {
      const canvas = el as HTMLCanvasElement;
      const bitmap = await createImageBitmap(canvas);
      const probe = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = probe.getContext('2d')!;
      context.drawImage(bitmap, 0, 0);
      const scale = Math.min(bitmap.width / 640, bitmap.height / 360);
      const left = (bitmap.width - 640 * scale) / 2;
      const top = (bitmap.height - 360 * scale) / 2;
      return [...context.getImageData(Math.round(left + px! * scale), Math.round(top + py! * scale), 1, 1).data];
    }, [x, y]);
  const inside = await pixel(320, 312);
  expect(inside[0]).toBeGreaterThan(225);
  expect(inside[1]).toBeGreaterThan(225);
  expect(inside[2]).toBeGreaterThan(225);
  const edge = await pixel(320, 300.6);
  expect(Math.max(edge[0]!, edge[1]!, edge[2]!)).toBeLessThan(40);
});

test('a title remembers its place on this device and resumes there', async ({ page }) => {
  await openDisc(page, '&placemin=1');
  await skipWithoutH264(page);
  await playTitle(page, 'T01');
  await expect.poll(async () => (await sample(page))?.clockUs ?? 0, { timeout: 10_000 }).toBeGreaterThan(2_000_000);
  await page.keyboard.press('Space'); // a pause saves at once
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'paused');
  await page.waitForTimeout(500);
  await page.reload();
  await setFolder(page.getByTestId('folder-input'), DISC);
  await expect(page.getByTestId('resume-prompt')).toBeVisible({ timeout: 10_000 });
  await page.getByTestId('resume-at').click();
  await expect(page.getByTestId('player')).toHaveAttribute('data-playlist', 'T01', { timeout: 15_000 });
  await expect.poll(async () => (await sample(page))?.clockUs ?? 0, { timeout: 5_000 }).toBeGreaterThanOrEqual(2_000_000);
  // a disc opened at a saved place plays at once: there is no list for the notice to explain
  await expect(page.getByRole('status').filter({ hasText: NOTICE })).toHaveCount(0);
});

test('title 2, MPEG-2, plays with a picture to its end', async ({ page, browserName }) => {
  test.skip(browserName === 'webkit' && process.platform === 'linux', "Linux WebKit (CI, no GPU) can't sustain real-time playback");
  await openDisc(page);
  await playTitle(page, 'T02');
  await expect.poll(async () => (await sample(page))?.framesPresented ?? 0, { timeout: 15_000 }).toBeGreaterThan(20);
  expect((await sample(page))!.decoderErrors ?? 0).toBe(0);
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'ended', { timeout: 15_000 });
});
