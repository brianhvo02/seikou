// SPDX-License-Identifier: LGPL-3.0-or-later
import { expect, test, type Page } from '@playwright/test';
import { setFolder, skipWithoutH264 } from './support';
import { collectWindows, expectInSync, telemetry } from './telemetry';

// fixtures/synthetic/disc-3d (scripts/make-3d-disc.ts): playlist 00000 is 3D, 4 s of 320x176. The left view is a test
// pattern; the right view is the same shifted 8 pixels right, with a white square at (40, 40), 16 pixels a side, that
// only the right view has. Playlist 00001 (title 2) plays the base view alone, with no 3D tables. The pictures are
// read off the page's canvas. ?wasmfast=1 makes the page's 3D speed check answer fast without measuring.

type Mode = 'off' | 'side-by-side' | 'top-bottom' | 'anaglyph';
interface StereoSample { stereo?: { mode: Mode; playing: boolean; pairs: number; off: string | null } | null }

/** The middle of the white square, as a share of a view's width and height. */
const SQUARE = { x: 48 / 320, y: 48 / 176 };

/**
 * The colour at a point of one eye's picture (given as a share of a view), read from a screenshot of the canvas.
 * `part` says where that eye's picture is: the whole canvas, or the half the split modes squeeze it into.
 */
async function pixel(page: Page, at: { x: number; y: number }, part: 'whole' | 'left' | 'right' | 'top' | 'bottom'): Promise<[number, number, number]> {
  const png = await page.locator('[data-testid="player"] canvas').first().screenshot();
  return page.evaluate(
    async ({ b64, at, part }) => {
      const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
      const c = new OffscreenCanvas(image.width, image.height);
      const ctx = c.getContext('2d')!;
      ctx.drawImage(image, 0, 0);
      // one view is fitted and centred in the canvas; a split mode squeezes that whole canvas into each half
      const scale = Math.min(image.width / 320, image.height / 176);
      let x = (image.width - 320 * scale) / 2 + at.x * 320 * scale;
      let y = (image.height - 176 * scale) / 2 + at.y * 176 * scale;
      if (part === 'left' || part === 'right') x = x / 2 + (part === 'right' ? image.width / 2 : 0);
      if (part === 'top' || part === 'bottom') y = y / 2 + (part === 'bottom' ? image.height / 2 : 0);
      const d = ctx.getImageData(Math.round(x) - 1, Math.round(y) - 1, 3, 3).data;
      const sum = [0, 0, 0];
      for (let i = 0; i < d.length; i += 4) for (let k = 0; k < 3; k++) sum[k]! += d[i + k]!;
      return sum.map((v) => v / 9) as [number, number, number];
    },
    { b64: png.toString('base64'), at, part },
  );
}

const isWhite = ([r, g, b]: [number, number, number]): boolean => r > 200 && g > 200 && b > 200;
const stereoOf = async (page: Page): Promise<NonNullable<StereoSample['stereo']> | null> => ((await telemetry(page)) as StereoSample | null)?.stereo ?? null;

/** Opens the 3D disc with `mode` saved as this device's 3D choice, and waits for its 3D playlist to play. */
async function open(page: Page, mode: Mode, flags = 'wasmfast=1'): Promise<void> {
  await page.addInitScript((m) => localStorage.setItem('bluray-web:stereo-output', m), mode);
  await page.goto(`/?telemetry=1&${flags}`);
  await skipWithoutH264(page);
  await setFolder(page.getByTestId('folder-input'), 'fixtures/synthetic/disc-3d');
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'playing', { timeout: 20_000 });
  await expect.poll(async () => (await telemetry(page))?.framesPresented ?? 0, { timeout: 15_000 }).toBeGreaterThan(3);
  // paused: the clip is four seconds long, and the picture is read at leisure
  await page.keyboard.press('Space');
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'paused');
}

/** Whether a worker in this browser gets WebGL2 on an OffscreenCanvas, which the anaglyph is mixed on (the engine draws in a worker). */
async function workerHasWebGl2(page: Page): Promise<boolean> {
  return page.evaluate(
    () =>
      new Promise<boolean>((resolve) => {
        const url = URL.createObjectURL(new Blob(["postMessage(new OffscreenCanvas(2, 2).getContext('webgl2') !== null)"], { type: 'text/javascript' }));
        const worker = new Worker(url);
        const done = (answer: boolean): void => {
          worker.terminate();
          URL.revokeObjectURL(url);
          resolve(answer);
        };
        worker.onmessage = (e) => done(e.data === true);
        worker.onerror = () => done(false);
      }),
  );
}

test('with 3D off a 3D disc plays its left view, with no 3D decoder fetched', async ({ page }) => {
  const fetched: string[] = [];
  page.on('request', (r) => {
    if (/\/assets\/(mvc|h264-1080p)-/.test(r.url())) fetched.push(r.url());
  });
  await open(page, 'off');
  expect(await stereoOf(page)).toMatchObject({ mode: 'off', playing: false, off: 'setting' });
  expect(isWhite(await pixel(page, SQUARE, 'whole'))).toBe(false);
  expect(fetched).toEqual([]);
});

test('side by side shows the left view in the left half and the right view in the right half', async ({ page }) => {
  await open(page, 'side-by-side');
  expect(await stereoOf(page)).toMatchObject({ mode: 'side-by-side', playing: true, off: null });
  expect(isWhite(await pixel(page, SQUARE, 'right'))).toBe(true);
  expect(isWhite(await pixel(page, SQUARE, 'left'))).toBe(false);
});

test('top and bottom shows the left view on top and the right view below', async ({ page }) => {
  await open(page, 'top-bottom');
  expect(await stereoOf(page)).toMatchObject({ mode: 'top-bottom', playing: true });
  expect(isWhite(await pixel(page, SQUARE, 'bottom'))).toBe(true);
  expect(isWhite(await pixel(page, SQUARE, 'top'))).toBe(false);
});

test('anaglyph takes red from the left view and green and blue from the right view', async ({ page }) => {
  // the same paused picture three ways: each eye's view from the two halves, then the anaglyph of them
  await open(page, 'side-by-side');
  test.skip(!(await workerHasWebGl2(page)), 'a worker gets no WebGL2 here (Firefox on CI’s Linux), so the left view is drawn in place of the anaglyph');
  const spots = [SQUARE, { x: 20 / 320, y: 100 / 176 }, { x: 200 / 320, y: 120 / 176 }];
  const left = await Promise.all(spots.map((at) => pixel(page, at, 'left')));
  const right = await Promise.all(spots.map((at) => pixel(page, at, 'right')));
  expect(isWhite(right[0]!)).toBe(true);
  await page.getByTestId('player').hover();
  await page.getByTestId('video-output-menu').click();
  await page.getByTestId('stereo-anaglyph').click();
  await expect.poll(async () => (await stereoOf(page))?.mode ?? null, { timeout: 10_000 }).toBe('anaglyph');
  const near = (a: number, b: number): boolean => Math.abs(a - b) <= 40;
  await expect
    .poll(async () => {
      const mixed = await Promise.all(spots.map((at) => pixel(page, at, 'whole')));
      return mixed.every((m, i) => near(m[0], left[i]![0]) && near(m[1], right[i]![1]) && near(m[2], right[i]![2]));
    }, { timeout: 10_000 })
    .toBe(true);
  expect((await stereoOf(page))?.playing).toBe(true);
});

test('the 3D menu changes the mode at once, and Off goes back to the left view', async ({ page }) => {
  await open(page, 'side-by-side');
  const pick = async (mode: Mode): Promise<void> => {
    await page.getByTestId('player').hover();
    await page.getByTestId('video-output-menu').click();
    await page.getByTestId(`stereo-${mode}`).click();
  };
  await pick('top-bottom');
  await expect.poll(async () => isWhite(await pixel(page, SQUARE, 'bottom')), { timeout: 10_000 }).toBe(true);
  expect((await stereoOf(page))?.playing).toBe(true);
  await pick('off');
  await expect.poll(async () => (await stereoOf(page))?.off ?? null, { timeout: 15_000 }).toBe('setting');
  await expect.poll(async () => (await telemetry(page))?.framesPresented ?? 0, { timeout: 15_000 }).toBeGreaterThan(0);
  expect(isWhite(await pixel(page, SQUARE, 'whole'))).toBe(false);
  expect(await page.evaluate(() => localStorage.getItem('bluray-web:stereo-output'))).toBe('off');
});

test('a 3D film plays in sync', async ({ page, browserName }) => {
  test.skip(browserName === 'firefox', 'A/V sync is checked in Chrome and WebKit, as the element path does');
  await page.addInitScript(() => localStorage.setItem('bluray-web:stereo-output', 'side-by-side'));
  await page.goto('/?telemetry=1&wasmfast=1');
  await skipWithoutH264(page);
  await setFolder(page.getByTestId('folder-input'), 'fixtures/synthetic/disc-3d');
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'playing', { timeout: 20_000 });
  const windows = await collectWindows(page, 3_300_000);
  expect((await stereoOf(page))?.playing).toBe(true);
  expectInSync(windows.slice(1));
  expect(windows.at(-1)!.decoderErrors).toBe(0);
});

test('without the 3D decoder a 3D film plays in 2D and says why', async ({ page }) => {
  await open(page, 'side-by-side', 'nomvc=1');
  expect(await stereoOf(page)).toMatchObject({ playing: false, off: 'slow' });
  await expect(page.getByText(/can't decode both views of a 3D film/)).toBeVisible();
  expect(isWhite(await pixel(page, SQUARE, 'right'))).toBe(false); // the left view, in both halves
});
