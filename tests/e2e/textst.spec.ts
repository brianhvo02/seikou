import { createHash } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { setFolder, skipWithoutH264 } from './support';

// fixtures/synthetic/disc-textst (scripts/make-textst-disc.ts): a 30 s feature. PG list: 1 PG eng (main mux), 2 PG eng
// (sub-path, the same display sets), 3 TextST eng, 4 TextST fra (two user styles: larger text, higher), 5 and 6 more
// TextST. Clip 00011's dialogs: 1.0-3.0 s plain text, 10.5-13.5 s forced, 16.0-19.0 s a long two-line dialog.
const DISC = 'fixtures/synthetic/disc-textst';
const HIDE_OVERLAYS = '.control-bar, .notices { visibility: hidden !important; }';

interface TextStTelemetry {
  clockUs: number;
  textst: { clip: string; dialogs: number; fonts: number; shown: number; errors: number; userStyles: number; userStyle: number | null } | null;
}

async function telemetry(page: Page): Promise<TextStTelemetry | null> {
  return page.evaluate(() => (window as unknown as { __blurayTelemetry?: TextStTelemetry | null }).__blurayTelemetry ?? null);
}

async function open(page: Page): Promise<void> {
  await page.goto('/?telemetry=1');
  await skipWithoutH264(page);
  await setFolder(page.getByTestId('folder-input'), DISC);
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'playing', { timeout: 15_000 });
}

async function openMenu(page: Page): Promise<void> {
  await page.getByTestId('player').hover();
  await page.getByTestId('subtitle-menu').click();
}

async function pick(page: Page, testId: string): Promise<void> {
  await openMenu(page);
  await page.getByTestId(testId).click();
}

async function seekTo(page: Page, us: number): Promise<void> {
  await page.getByTestId('seek').evaluate((el, value) => {
    const input = el as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, String(value));
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, us);
}

async function pause(page: Page): Promise<void> {
  await page.getByTestId('player').hover();
  await page.getByTestId('play-toggle').click();
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'paused');
}

/** Pauses, goes to `us` by way of 0 (so a repeated target still seeks) and waits for the clock to sit there. */
async function pausedAt(page: Page, us: number): Promise<void> {
  for (const target of [0, us]) {
    await seekTo(page, target);
    await expect.poll(async () => (await telemetry(page))?.clockUs ?? -1, { timeout: 5_000, intervals: [50] }).toBe(target);
  }
}

/** A hash of the video canvas once two shots in a row agree (the picture and its subtitles have settled). */
async function settledHash(page: Page): Promise<string> {
  const shot = async (): Promise<string> =>
    createHash('sha256').update(await page.getByTestId('video-canvas').screenshot({ style: HIDE_OVERLAYS, animations: 'disabled' })).digest('hex');
  let last = '';
  let stable = '';
  await expect
    .poll(async () => {
      const now = await shot();
      if (now === last) stable = now;
      last = now;
      return stable;
    }, { timeout: 10_000, intervals: [150] })
    .not.toBe('');
  return stable;
}

test('shows a picked TextST stream at its time and clears it', async ({ page }) => {
  await open(page);
  await pause(page);
  await pick(page, 'subtitle-off');
  await page.keyboard.press('Escape');
  await pausedAt(page, 1_500_000);
  const off = await settledHash(page);
  await pausedAt(page, 3_200_000);
  const offLater = await settledHash(page);

  await pick(page, 'subtitle-pg-3');
  await page.keyboard.press('Escape');
  await pausedAt(page, 1_500_000);
  expect(await settledHash(page)).not.toBe(off);
  expect((await telemetry(page))!.textst?.shown).toBeGreaterThanOrEqual(1);
  expect((await telemetry(page))!.textst?.errors).toBe(0);
  await pausedAt(page, 3_200_000);
  expect(await settledHash(page)).toBe(offLater); // the plane has cleared
});

test('with subtitles off shows the forced dialog only', async ({ page }) => {
  await open(page);
  await pause(page);
  // no PG display set is on at 11 s, so PG stream 1 there is the bare frame
  await pick(page, 'subtitle-pg-1');
  await page.keyboard.press('Escape');
  await pausedAt(page, 11_000_000);
  const bare11 = await settledHash(page);
  await pick(page, 'subtitle-pg-3');
  await page.keyboard.press('Escape');
  await pausedAt(page, 11_000_000);
  const on11 = await settledHash(page);
  await pausedAt(page, 1_500_000);
  const on1 = await settledHash(page);
  expect(on11).not.toBe(bare11); // the forced dialog is drawn
  await pick(page, 'subtitle-off');
  await page.keyboard.press('Escape');
  await pausedAt(page, 11_000_000);
  expect(await settledHash(page)).toBe(on11); // and stays with subtitles off
  await pausedAt(page, 1_500_000);
  expect(await settledHash(page)).not.toBe(on1); // the unforced dialog goes
});

test('a seek into the long dialog shows it', async ({ page }) => {
  await open(page);
  await pause(page);
  await pick(page, 'subtitle-off');
  await page.keyboard.press('Escape');
  await pausedAt(page, 17_000_000);
  const off = await settledHash(page);
  await pick(page, 'subtitle-pg-3');
  await page.keyboard.press('Escape');
  await pausedAt(page, 17_000_000);
  expect(await settledHash(page)).not.toBe(off);
  expect((await telemetry(page))!.textst?.shown).toBeGreaterThanOrEqual(1);
});

test('the Text style group changes the drawing', async ({ page }) => {
  await open(page);
  await pause(page);
  await pick(page, 'subtitle-pg-4');
  await page.keyboard.press('Escape');
  await pausedAt(page, 1_500_000);
  const plain = await settledHash(page);
  await openMenu(page);
  await expect(page.getByTestId('textst-style-default')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('textst-style-0')).toHaveText('Larger text');
  await expect(page.getByTestId('textst-style-1')).toHaveText('Higher');
  await page.getByTestId('textst-style-0').click();
  await pausedAt(page, 1_500_000);
  expect(await settledHash(page)).not.toBe(plain);
  expect((await telemetry(page))!.textst?.userStyle).toBe(0);
  await openMenu(page);
  await expect(page.getByTestId('textst-style-0')).toHaveAttribute('aria-checked', 'true');
});

test('sub-path PG draws what the main-mux PG draws', async ({ page }) => {
  await open(page);
  await pause(page);
  await pick(page, 'subtitle-off');
  await page.keyboard.press('Escape');
  await pausedAt(page, 1_500_000);
  const off = await settledHash(page);
  await pick(page, 'subtitle-pg-1');
  await page.keyboard.press('Escape');
  await pausedAt(page, 1_500_000);
  const main = await settledHash(page);
  expect(main).not.toBe(off); // PG draws something
  await pick(page, 'subtitle-pg-2');
  await page.keyboard.press('Escape');
  await pausedAt(page, 1_500_000);
  expect(await settledHash(page)).toBe(main);
});
