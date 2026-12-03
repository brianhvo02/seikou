// SPDX-License-Identifier: LGPL-3.0-or-later
import { expect, test, type Page } from '@playwright/test';
import { isLinuxWebKit, setFolder } from './support';

// fixtures/synthetic/disc-hdr (scripts/make-hdr-disc.ts): one HEVC Main10 clip tagged BT.2020 and PQ, with a content
// light level of 1000 cd/m². Its picture is ffmpeg's testsrc2: bars of saturated colour at PQ's top code values, the
// third an orange (red at the top, green part way). On the canvas path the engine's tone mapper converts its frames
// to SDR (docs/superpowers/specs/2026-12-03-hdr-to-sdr-design.md), keeping the hue of a colour brighter than the
// peak, so the orange keeps its share of green; a browser's own conversion of the same frame, which the test-only
// capture reads, clips each channel by itself and leaves more green. The difference shows the player's conversion ran.

/** The orange bar in a 16:9 picture, as fractions of it, clear of the moving patterns most of the time. */
const ORANGE = { x: 0.37, y: 0.72, w: 0.09, h: 0.2 };

/** The mean red, green and blue of `ORANGE` in RGBA pixels of a picture `width` wide and `height` high at (`ox`, `oy`). */
const MEAN = `(d, stride, ox, oy, width, height, r) => {
  const sum = [0, 0, 0];
  let n = 0;
  for (let y = Math.round(oy + r.y * height); y < Math.round(oy + (r.y + r.h) * height); y++) {
    for (let x = Math.round(ox + r.x * width); x < Math.round(ox + (r.x + r.w) * width); x++) {
      for (let c = 0; c < 3; c++) sum[c] += d[(y * stride + x) * 4 + c];
      n++;
    }
  }
  return sum.map((v) => v / n);
}`;

/** The orange bar on the page's canvas, read from a screenshot. */
async function canvasOrange(page: Page): Promise<number[]> {
  const png = await page.getByTestId('video-canvas').screenshot({ style: '.control-bar, .notices { visibility: hidden !important; }', animations: 'disabled' });
  return page.evaluate(async ({ b64, mean, r }) => {
    const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
    const ctx = new OffscreenCanvas(image.width, image.height).getContext('2d')!;
    ctx.drawImage(image, 0, 0);
    // the picture is 16:9, fitted and centred
    const scale = Math.min(image.width / 16, image.height / 9);
    const d = ctx.getImageData(0, 0, image.width, image.height).data;
    return (new Function(`return ${mean}`)() as (...a: unknown[]) => number[])(d, image.width, (image.width - 16 * scale) / 2, (image.height - 9 * scale) / 2, 16 * scale, 9 * scale, r);
  }, { b64: png.toString('base64'), mean: MEAN, r: ORANGE });
}

/** The orange bar of the frame as the browser converts it by itself (the capture draws the decoded frame on a 2D canvas). */
async function browserOrange(page: Page): Promise<number[]> {
  return page.evaluate(async ({ mean, r }) => {
    const take = (window as unknown as { __blurayCaptureVideo: (atUs: number) => Promise<{ width: number; height: number; rgba: Uint8ClampedArray }> }).__blurayCaptureVideo;
    const { width, height, rgba } = await take(0);
    return (new Function(`return ${mean}`)() as (...a: unknown[]) => number[])(rgba, width, 0, 0, width, height, r);
  }, { mean: MEAN, r: ORANGE });
}

test('HDR video on the canvas is converted to SDR by the player, not left to the browser', async ({ page, browserName }) => {
  test.skip(browserName === 'firefox', 'Firefox has no HEVC in WebCodecs, so HDR never reaches its canvas');
  // measured on macOS only: WebKit on Linux hands over another picture for the same frame (seen on CI, 2026-12-03)
  test.skip(isLinuxWebKit(browserName), 'What WebKit on Linux hands WebGL2 for an HDR frame is not measured');
  await page.goto('/?telemetry=1&videopath=canvas');
  const supported = await page.evaluate(() =>
    typeof VideoDecoder === 'undefined' ? false : VideoDecoder.isConfigSupported({ codec: 'hvc1.2.4.L120.90' }).then((s) => s.supported === true).catch(() => false),
  );
  test.skip(!supported, 'WebCodecs in this browser does not decode HEVC Main10');
  await setFolder(page.getByTestId('folder-input'), 'fixtures/synthetic/disc-hdr');
  // the disc plays its one playlist from First Play as it opens
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'playing', { timeout: 10_000 });
  const browser = await browserOrange(page); // taken while playing: the capture waits for the next picture drawn
  await page.keyboard.press('Space');
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'paused');
  const canvas = await canvasOrange(page);
  console.log(`orange bar: canvas ${canvas.map(Math.round)} browser ${browser.map(Math.round)}`);
  expect(canvas[0]).toBeGreaterThan(240); // red at SDR white
  expect(canvas[2]).toBeLessThan(15);
  expect(canvas[1]!).toBeGreaterThan(110);
  expect(canvas[1]!).toBeLessThan(browser[1]! - 10);
});
