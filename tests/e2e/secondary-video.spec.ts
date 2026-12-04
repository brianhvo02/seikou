// SPDX-License-Identifier: LGPL-3.0-or-later
import { expect, test, type Page } from '@playwright/test';
import { setFolder, skipWithoutH264 } from './support';
import { telemetry } from './telemetry';

// fixtures/synthetic/disc-pip (scripts/make-pip-disc.ts): the main video (640x360) has no colour; its secondary video
// (160x90, in colour, its left half at luma 0) has a window from 2 s to 6 s at (440, 240) with a luma key, so the
// window's right half is in colour and its left half shows the main video. First Play starts with the window off;
// title 2's program turns it on. The pictures are read off the page's canvas.
// The clip also carries a secondary audio stream (Dolby Digital Plus), off until the viewer turns it on.

/**
 * The mean colour (|R−G| + |G−B|) and brightness of a part of the picture, given in main video pixels (640x360), read
 * from a screenshot of the player's canvas.
 */
async function region(page: Page, x: number, y: number, w: number, h: number): Promise<{ colour: number; light: number }> {
  const canvas = page.locator('[data-testid="player"] canvas').first();
  const png = await canvas.screenshot();
  return page.evaluate(
    async ({ b64, x, y, w, h }) => {
      const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
      const c = new OffscreenCanvas(image.width, image.height);
      const ctx = c.getContext('2d')!;
      ctx.drawImage(image, 0, 0);
      // the picture is 16:9, fitted and centred in the canvas
      const scale = Math.min(image.width / 640, image.height / 360);
      const ox = (image.width - 640 * scale) / 2;
      const oy = (image.height - 360 * scale) / 2;
      const d = ctx.getImageData(Math.round(ox + x * scale), Math.round(oy + y * scale), Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale))).data;
      let colour = 0;
      let light = 0;
      for (let i = 0; i < d.length; i += 4) {
        colour += Math.abs(d[i]! - d[i + 1]!) + Math.abs(d[i + 1]! - d[i + 2]!);
        light += (d[i]! + d[i + 1]! + d[i + 2]!) / 3;
      }
      return { colour: colour / (d.length / 4), light: light / (d.length / 4) };
    },
    { b64: png.toString('base64'), x, y, w, h },
  );
}

const clockUs = async (page: Page): Promise<number> => (await telemetry(page))?.clockUs ?? 0;
// inside the window's right (colour) half and its left (keyed) half, clear of their edges
const RIGHT = [530, 250, 60, 70] as const;
const LEFT = [450, 250, 60, 70] as const;

test('the PiP button shows while the disc has a window, and turns the picture-in-picture video on and off', async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto('/?telemetry=1');
  await skipWithoutH264(page);
  await setFolder(page.getByTestId('folder-input'), 'fixtures/synthetic/disc-pip');
  const player = page.getByTestId('player');
  await expect(player).toHaveAttribute('data-state', 'playing', { timeout: 15_000 });
  const pip = page.locator('[data-role="pip"]');
  await expect(pip).toHaveCount(0); // no window before 2 s
  await expect(pip).toHaveText('PiP off', { timeout: 10_000 });
  // paused while the window is up: it lasts four seconds, and a slow machine would click after it had gone
  await page.keyboard.press('Space');
  await expect(player).toHaveAttribute('data-state', 'paused');
  expect((await region(page, ...RIGHT)).colour).toBeLessThan(6); // the main video has no colour

  await player.hover();
  await pip.click();
  await expect(pip).toHaveText('PiP on');
  await expect.poll(async () => (await region(page, ...RIGHT)).colour, { timeout: 5_000 }).toBeGreaterThan(15);
  expect(await clockUs(page)).toBeLessThan(6_000_000);

  await page.keyboard.press('i');
  await expect(pip).toHaveText('PiP off');
  await expect.poll(async () => (await region(page, ...RIGHT)).colour, { timeout: 5_000 }).toBeLessThan(6);

  // past 6 s the window is gone, and the button with it
  await player.hover();
  await page.getByTestId('play-toggle').click();
  await expect(player).toHaveAttribute('data-state', 'playing');
  await expect(pip).toHaveCount(0, { timeout: 10_000 });
});

test("the disc's program turns the window on, and its luma key lets the main video through", async ({ page, browserName }) => {
  test.setTimeout(60_000);
  await page.goto('/?telemetry=1');
  await skipWithoutH264(page);
  await setFolder(page.getByTestId('folder-input'), 'fixtures/synthetic/disc-pip');
  const player = page.getByTestId('player');
  await expect(player).toHaveAttribute('data-state', 'playing', { timeout: 15_000 });
  await player.hover();
  await page.getByTestId('titles').click();
  await page.getByTestId('title-2').click();
  const pip = page.locator('[data-role="pip"]');
  await expect(pip).toHaveText('PiP on', { timeout: 15_000 });
  await expect.poll(async () => (await region(page, ...RIGHT)).colour, { timeout: 5_000 }).toBeGreaterThan(15);
  // the keyed half: the main video's picture (grey, not black) where the browser lets the frame's planes be read
  const left = await region(page, ...LEFT);
  expect(left.colour).toBeLessThan(6);
  // Firefox hands WebCodecs frames over already converted to RGB, where luma under black is lost: it draws the window whole
  if (browserName !== 'firefox') expect(left.light).toBeGreaterThan(40);
});

test('the 2nd audio button and O mix the secondary audio in and out, and playback goes on', async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto('/?telemetry=1');
  await skipWithoutH264(page);
  await setFolder(page.getByTestId('folder-input'), 'fixtures/synthetic/disc-pip');
  const player = page.getByTestId('player');
  await expect(player).toHaveAttribute('data-state', 'playing', { timeout: 15_000 });
  const clockUs = async (): Promise<number> => (await telemetry(page))?.clockUs ?? 0;
  // secondary audio is offered only where the sound plays: without an audio output (the clock then runs on wall time,
  // as in CI's Firefox) there is nothing to mix into
  await expect.poll(clockUs, { timeout: 5_000 }).toBeGreaterThan(300_000);
  test.skip((await telemetry(page))?.clockMode !== 'audio', 'no audio output in this browser');
  const second = page.locator('[data-role="secondary-audio"]');
  await expect(second).toHaveText('2nd audio off', { timeout: 10_000 });

  await player.hover();
  await second.click();
  await expect(second).toHaveText('2nd audio on');
  // a brief refill at the place it was, then on with the sound's own clock
  await expect(player).toHaveAttribute('data-state', 'playing', { timeout: 10_000 });
  const at = await clockUs();
  await expect.poll(clockUs, { timeout: 5_000 }).toBeGreaterThan(at + 500_000);
  expect((await telemetry(page))?.clockMode).toBe('audio');

  await page.keyboard.press('o');
  await expect(second).toHaveText('2nd audio off');
  await expect(player).toHaveAttribute('data-state', 'playing', { timeout: 10_000 });
  const then = await clockUs();
  await expect.poll(clockUs, { timeout: 5_000 }).toBeGreaterThan(then + 500_000);
});
