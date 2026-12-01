// SPDX-License-Identifier: LGPL-3.0-or-later
import { expect, test, type Page } from '@playwright/test';
import { isLinuxWebKit, LINUX_WEBKIT_REALTIME, setFolder } from './support';
import { collectWindows, expectInSync, telemetry, type TelemetrySample } from './telemetry';

// fixtures/synthetic/disc-dvd (scripts/make-dvd-disc.ts, README there): NTSC 480i MPEG-2. Title 1 (T01) is about 7.97 s
// in 4 cells with chapters at 0, about 3 and about 6 s, the MPEG timestamps restarting at 4 s, with AC-3 (audio 1) and
// LPCM (audio 2) tracks and an `en` subpicture stream; title 2 (T02) is about 2.97 s with LPCM only. MPEG-2 decodes
// through the WASM decoder in every browser, so skipWithoutH264 doesn't apply.

const DISC = 'fixtures/synthetic/disc-dvd';

interface Sample extends TelemetrySample {
  videoDecoder: { kind: 'webcodecs' | 'wasm' } | null;
}

const sample = async (page: Page): Promise<Sample | null> => (await telemetry(page)) as Sample | null;

/** Why the A/V sync check is left out in Firefox on Linux (CI), as the MPEG-2 spec leaves it out there. */
const NO_FIREFOX_AUDIO = 'Firefox on Linux (CI) has no running audio output; the sync check runs in Firefox on macOS';
const skipsSync = (browserName: string): boolean => browserName === 'firefox' && process.platform === 'linux';

/** Opens the DVD fixture; a DVD opens to the title picker (its menus aren't played yet). */
async function openDvd(page: Page): Promise<void> {
  await page.goto('/?telemetry=1&videopath=canvas');
  await setFolder(page.getByTestId('folder-input'), DISC);
  await expect(page.getByTestId('playlist-picker')).toBeVisible({ timeout: 10_000 });
}

/** Picks title `id` and waits for its first presented picture. */
async function playTitle(page: Page, id: string): Promise<void> {
  await page.getByTestId(`playlist-${id}`).click();
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'playing', { timeout: 15_000 });
  await expect.poll(async () => (await sample(page))?.framesPresented ?? 0, { timeout: 15_000 }).toBeGreaterThan(0);
}

test('a DVD opens to the title picker, listing its two titles', async ({ page }) => {
  await openDvd(page);
  const picker = page.getByTestId('playlist-picker');
  await expect(picker.locator('[data-testid^="playlist-T"]')).toHaveCount(2);
  await expect(page.getByTestId('playlist-T01')).toContainText('0:07');
  await expect(page.getByTestId('playlist-T02')).toContainText('0:02');
  // nothing plays before a title is picked
  await page.waitForTimeout(1000);
  await expect(page.getByTestId('playlist-picker')).toBeVisible();
});

test('title 1 plays in sync across its cells and the timestamp restart, with its three chapters', async ({ page, browserName }) => {
  test.skip(isLinuxWebKit(browserName), LINUX_WEBKIT_REALTIME);
  await openDvd(page);
  await playTitle(page, 'T01');
  await expect(page.getByTestId('player').locator('.chapter-tick')).toHaveCount(3);
  const windows = await collectWindows(page, 7_500_000);
  expect(windows.length).toBeGreaterThan(5);
  if (skipsSync(browserName)) {
    test.info().annotations.push({ type: 'skipped check', description: NO_FIREFOX_AUDIO });
  } else {
    for (const w of windows) expect(w.clockMode).toBe('audio');
    expectInSync(windows);
  }
  const t = (await sample(page))!;
  expect(t.videoDecoder).toMatchObject({ kind: 'wasm' });
  expect(t.decoderErrors ?? 0).toBe(0);
  expect(t.audioCodec).toBe('Dolby Digital (AC-3)');
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'ended', { timeout: 10_000 });
});

test('a seek to about 5 s lands there and shows the time', async ({ page, browserName }) => {
  test.skip(isLinuxWebKit(browserName), LINUX_WEBKIT_REALTIME);
  await openDvd(page);
  await playTitle(page, 'T01');
  await page.keyboard.press('Space');
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'paused');
  await page.getByTestId('player').hover();
  const bar = await page.getByTestId('seek').boundingBox();
  if (!bar) throw new Error('seek bar not found');
  // 5.4 s of about 7.97 s: well inside the 0:05 second
  await page.mouse.click(bar.x + (bar.width * 5.4) / 7.975, bar.y + bar.height / 2);
  await expect(page.getByTestId('time')).toContainText('0:05', { timeout: 5_000 });
  await expect.poll(async () => (await sample(page))?.clockUs ?? 0, { timeout: 5_000 }).toBeGreaterThan(4_900_000);
  expect((await sample(page))!.clockUs).toBeLessThan(5_900_000);
  await page.keyboard.press('Space');
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'playing');
  await expect.poll(async () => (await sample(page))?.clockUs ?? 0, { timeout: 5_000 }).toBeGreaterThan(5_900_000);
  expect((await sample(page))!.decoderErrors ?? 0).toBe(0);
});

test('switching title 1 to its LPCM track keeps playing with sound', async ({ page, browserName }) => {
  test.skip(isLinuxWebKit(browserName), LINUX_WEBKIT_REALTIME);
  await openDvd(page);
  await playTitle(page, 'T01');
  await page.getByTestId('player').hover();
  await page.getByTestId('audio-menu').click();
  await expect(page.getByTestId('audio-track-1')).toHaveText(/Dolby Digital \(AC-3\)/);
  await expect(page.getByTestId('audio-track-2')).toHaveText(/LPCM \(stereo\)/);
  await expect(page.getByTestId('audio-track-2')).toBeEnabled();
  await page.getByTestId('audio-track-2').click();
  await expect.poll(async () => (await sample(page))?.audioCodec, { timeout: 5_000 }).toBe('LPCM');
  const at = (await sample(page))!.clockUs;
  await expect.poll(async () => (await sample(page))?.clockUs ?? 0, { timeout: 5_000 }).toBeGreaterThan(at + 1_000_000);
  const t = (await sample(page))!;
  if (!skipsSync(browserName)) expect(t.clockMode).toBe('audio');
  expect(t.audioDecodeErrors ?? 0).toBe(0);
  await expect(page.getByRole('status').filter({ hasText: "can't be played" })).toHaveCount(0);
});

test('a DVD title remembers its place on this device and resumes there', async ({ page, browserName }) => {
  test.skip(isLinuxWebKit(browserName), LINUX_WEBKIT_REALTIME);
  await page.goto('/?telemetry=1&videopath=canvas&placemin=1');
  await setFolder(page.getByTestId('folder-input'), DISC);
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
  // the saved registers are the DVD's
  const mode = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('bluray-web');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const all = await new Promise<unknown[]>((resolve, reject) => {
      const req = db.transaction('places').objectStore('places').getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return JSON.stringify(all);
  });
  expect(mode).toContain('"mode":"dvd"');
});

test('turning title 1’s subtitles on shows its subpicture at its time, and not after it', async ({ page, browserName }) => {
  test.skip(isLinuxWebKit(browserName), LINUX_WEBKIT_REALTIME);
  await openDvd(page);
  await playTitle(page, 'T01');
  await page.keyboard.press('Space');
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'paused');
  await page.getByTestId('player').hover();
  await page.getByTestId('subtitle-menu').click();
  await page.getByTestId('subtitle-pg-1').click();
  await page.getByTestId('subtitle-menu').click();
  await expect(page.getByTestId('subtitle-pg-1')).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('subtitle-menu').click();
  // from the start, so the subpicture unit at about 1 s is read with the stream on
  await page.getByTestId('seek').evaluate((el) => {
    const input = el as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '0');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await expect.poll(async () => (await sample(page))?.clockUs ?? -1, { timeout: 5_000 }).toBeLessThan(500_000);
  await page.getByTestId('player').hover();
  await page.getByTestId('play-toggle').click();
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'playing');
  type Spu = { substream: number; decoded: number; shown: boolean } | null;
  const spu = async (): Promise<{ clockUs: number; spu: Spu }> => {
    const t = (await telemetry(page)) as (Sample & { dvdSubpicture: Spu }) | null;
    return { clockUs: t?.clockUs ?? 0, spu: t?.dvdSubpicture ?? null };
  };
  // shown from about 1 s to about 3 s: a sample inside shows it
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
