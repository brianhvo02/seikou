import { expect, test, type Page } from '@playwright/test';
import { setFolder, skipWithoutH264 } from './support';
import { telemetry } from './telemetry';

// fixtures/synthetic/disc-angle (scripts/make-angle-disc.ts): First Play plays 00000, whose middle play item (2 s to
// 8 s) has two angles with a seamless change and an angle change point every second. Angle 2 is angle 1 without its
// colour. Title 2 plays 00001, the same with the change not seamless. The pictures are read back by the engine (the test-only captureVideo, ?telemetry=1), taken while playing.

/** How far the first picture drawn at or after `atUs` is from grey: the mean of |R−G| + |G−B| over a grid of its pixels. */
async function colourfulness(page: Page, atUs: number): Promise<{ timestampUs: number; colour: number }> {
  return page.evaluate(async (atUs) => {
    const take = (window as unknown as { __blurayCaptureVideo: (atUs: number) => Promise<{ timestampUs: number; width: number; height: number; rgba: Uint8ClampedArray }> }).__blurayCaptureVideo;
    const c = await take(atUs);
    let sum = 0;
    let n = 0;
    for (let y = 8; y < c.height; y += 16) {
      for (let x = 8; x < c.width; x += 16) {
        const i = (y * c.width + x) * 4;
        sum += Math.abs(c.rgba[i]! - c.rgba[i + 1]!) + Math.abs(c.rgba[i + 1]! - c.rgba[i + 2]!);
        n++;
      }
    }
    return { timestampUs: c.timestampUs, colour: sum / n };
  }, atUs);
}

const clockUs = async (page: Page): Promise<number> => (await telemetry(page))?.clockUs ?? 0;

test('the Angle button shows in the multi-angle part and changes the picture without a break', async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto('/?telemetry=1');
  await skipWithoutH264(page);
  await setFolder(page.getByTestId('folder-input'), 'fixtures/synthetic/disc-angle');
  const player = page.getByTestId('player');
  await expect(player).toHaveAttribute('data-state', 'playing', { timeout: 15_000 });
  const angle = page.locator('[data-role="angle"]');
  await expect(angle).toHaveCount(0); // the first play item has one angle

  await expect(angle).toHaveText('Angle 1/2', { timeout: 10_000 });
  const before = await colourfulness(page, await clockUs(page));
  expect(before.colour).toBeGreaterThan(20);

  const states: string[] = [];
  await page.evaluate(() => {
    const el = document.querySelector('[data-testid="player"]')!;
    const seen = ((window as unknown as { __angleStates: string[] }).__angleStates = [el.getAttribute('data-state') ?? '']);
    new MutationObserver(() => seen.push(el.getAttribute('data-state') ?? '')).observe(el, { attributes: true, attributeFilter: ['data-state'] });
  });
  await player.hover();
  await angle.click();
  await expect(angle).toHaveText('Angle 2/2');
  // the change is made at an angle change point ahead of the picture: grey pictures follow, within the multi-angle part
  // (the picture that is grey is the one whose time is checked: a second capture would be of a later picture, on a
  // slow machine one past the multi-angle part)
  let after = { timestampUs: 0, colour: Infinity };
  await expect
    .poll(async () => {
      after = await colourfulness(page, await clockUs(page));
      return after.colour;
    }, { timeout: 8_000 })
    .toBeLessThan(4);
  expect(after.timestampUs).toBeLessThan(8_000_000);
  states.push(...(await page.evaluate(() => (window as unknown as { __angleStates: string[] }).__angleStates)));
  expect(new Set(states)).toEqual(new Set(['playing'])); // no refill: the change was seamless

  // the last play item has one angle again, in colour whatever is selected
  await expect(angle).toHaveCount(0, { timeout: 10_000 });
  expect((await colourfulness(page, await clockUs(page))).colour).toBeGreaterThan(20);
});

test('G goes to the next angle and back, and playback goes on', async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto('/?telemetry=1');
  await skipWithoutH264(page);
  await setFolder(page.getByTestId('folder-input'), 'fixtures/synthetic/disc-angle');
  const player = page.getByTestId('player');
  await expect(player).toHaveAttribute('data-state', 'playing', { timeout: 15_000 });
  const angle = page.locator('[data-role="angle"]');
  await expect(angle).toHaveText('Angle 1/2', { timeout: 10_000 });
  const at = await clockUs(page);
  await page.keyboard.press('g');
  await expect(angle).toHaveText('Angle 2/2');
  await expect(player).toHaveAttribute('data-state', 'playing', { timeout: 10_000 });
  await expect
    .poll(async () => (await colourfulness(page, await clockUs(page))).colour, { timeout: 8_000 })
    .toBeLessThan(4);
  await expect.poll(() => clockUs(page), { timeout: 5_000 }).toBeGreaterThan(at + 500_000);
  await page.keyboard.press('g');
  await expect(angle).toHaveText('Angle 1/2');
  await expect
    .poll(async () => (await colourfulness(page, await clockUs(page))).colour, { timeout: 8_000 })
    .toBeGreaterThan(20);
});

test('where the disc does not make the change seamless, the picture changes after a brief refill and playback goes on', async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto('/?telemetry=1');
  await skipWithoutH264(page);
  await setFolder(page.getByTestId('folder-input'), 'fixtures/synthetic/disc-angle');
  const player = page.getByTestId('player');
  await expect(player).toHaveAttribute('data-state', 'playing', { timeout: 15_000 });
  await player.hover();
  await page.getByTestId('titles').click();
  await page.getByTestId('title-2').click();
  const angle = page.locator('[data-role="angle"]');
  await expect(angle).toHaveText('Angle 1/2', { timeout: 15_000 });
  const at = await clockUs(page);
  await player.hover();
  await angle.click();
  await expect(angle).toHaveText('Angle 2/2');
  // re-read at the place it was: the next picture drawn is angle 2's, not one from seconds later
  const next = await colourfulness(page, at);
  expect(next.colour).toBeLessThan(4);
  expect(next.timestampUs).toBeLessThan(at + 2_000_000);
  await expect(player).toHaveAttribute('data-state', 'playing', { timeout: 10_000 });
  await expect.poll(() => clockUs(page), { timeout: 5_000 }).toBeGreaterThan(at + 1_000_000);
});
