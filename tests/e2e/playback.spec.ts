import { expect, test, type Page } from '@playwright/test';
import { CHROME_ONLY, setFolder, skipWithoutH264 } from './support';
import { collectWindows, expectInSync, pausedClockUs, recordTelemetrySamples, telemetry, telemetrySamples, type TelemetrySample } from './telemetry';

const DISC = 'fixtures/synthetic/disc1';
async function openDisc(page: Page, folder = DISC): Promise<void> {
  await page.goto('/?telemetry=1');
  await setFolder(page.getByTestId('folder-input'), folder);
  await expect(page.getByTestId('playlist-00000')).toBeVisible();
}

async function startPlaylist(page: Page, id: string): Promise<void> {
  await skipWithoutH264(page);
  await page.getByTestId(`playlist-${id}`).click();
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'playing', { timeout: 10_000 });
}

test('lists playlists with the main feature first', async ({ page }) => {
  await openDisc(page);
  await expect(page.getByTestId('playlist-00000')).toContainText('Main feature');
  await expect(page.getByTestId('playlist-00000')).toContainText('0:08');
  await expect(page.getByTestId('playlist-00001')).toContainText('0:04');
});

test("the player names the disc's folder beside Back, with the controls", async ({ page }) => {
  await openDisc(page);
  await startPlaylist(page, '00000');
  await page.getByTestId('player').hover();
  await expect(page.getByTestId('player-title')).toHaveText('disc1');
  if (process.env.PLAYER_TITLE_SHOT) await page.screenshot({ path: process.env.PLAYER_TITLE_SHOT });
});

test('plays in sync with night mode on, and the menu shows it on', async ({ page, browserName, isMobile }) => {
  test.skip(browserName !== 'chromium' || isMobile, CHROME_ONLY);
  await page.addInitScript(() => localStorage.setItem('bluray-web:night-mode', 'on'));
  await openDisc(page);
  await startPlaylist(page, '00000');
  const windows = await collectWindows(page, 4_000_000);
  expect(windows.length).toBeGreaterThan(3);
  for (const w of windows) expect(w.clockMode).toBe('audio');
  expectInSync(windows);
  await page.getByTestId('player').hover();
  await page.getByTestId('video-output-menu').click();
  await expect(page.getByTestId('night-mode')).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('night-mode').click();
  expect(await page.evaluate(() => localStorage.getItem('bluray-web:night-mode'))).toBeNull();
});

test('plays in sync across the play-item boundary to the end', async ({ page, browserName, isMobile }) => {
  test.skip(browserName !== 'chromium' || isMobile, CHROME_ONLY);
  await openDisc(page);
  await startPlaylist(page, '00000');
  const windows = await collectWindows(page, 7_000_000);
  expect(windows.length).toBeGreaterThan(5);
  // 'wall' here means the browser has no running audio output (run headed or use a machine with audio).
  for (const w of windows) expect(w.clockMode).toBe('audio');
  expectInSync(windows);
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'ended', { timeout: 10_000 });
});

test('skips to the next chapter and is back in sync within a second', async ({ page, browserName, isMobile }) => {
  test.skip(browserName !== 'chromium' || isMobile, CHROME_ONLY);
  await openDisc(page);
  await startPlaylist(page, '00000');
  const before = await telemetry(page);
  expect(before).not.toBeNull();
  expect(before?.clockUs).toBeLessThan(1_500_000);
  await page.getByTestId('player').hover();
  await page.getByTestId('next-chapter').click();
  // Ordinary playback would need >1.5 s more to get here, so this proves a jump.
  await expect.poll(async () => (await telemetry(page))?.clockUs ?? 0, { timeout: 1000 }).toBeGreaterThanOrEqual(2_000_000);
  await page.waitForTimeout(1000);
  const windows = await collectWindows(page, 3_500_000);
  expect(windows.length).toBeGreaterThan(0);
  expectInSync(windows);
});

test('the folder input picks folders from its first render', async ({ page }) => {
  // Records whether the input ever reached the DOM without webkitdirectory: a folder chosen through it in that window
  // (or Playwright's setInputFiles(folder), which then throws) would not be read as a folder.
  await page.addInitScript(() => {
    const w = window as unknown as { __folderInputSeen?: boolean[] };
    w.__folderInputSeen = [];
    new MutationObserver(() => {
      const input = document.querySelector('[data-testid="folder-input"]');
      if (input && w.__folderInputSeen!.length === 0) w.__folderInputSeen!.push(input.hasAttribute('webkitdirectory'));
    }).observe(document, { childList: true, subtree: true });
  });
  await page.goto('/');
  await expect(page.getByTestId('folder-input')).toHaveAttribute('webkitdirectory', '');
  expect(await page.evaluate(() => (window as unknown as { __folderInputSeen: boolean[] }).__folderInputSeen)).toEqual([true]);
});

test('opens another disc after closing the current one', async ({ page }) => {
  await openDisc(page);
  await startPlaylist(page, '00000');
  await page.getByTestId('player').hover();
  await page.getByRole('button', { name: 'Playlists' }).click();
  await page.getByRole('button', { name: 'Open another disc' }).click();
  await expect(page.getByTestId('landing')).toBeVisible();
  await page.waitForTimeout(500);
  await expect(page.getByTestId('landing')).toBeVisible(); // late events from the old disc must not bring the player back
  await setFolder(page.getByTestId('folder-input'), DISC);
  await startPlaylist(page, '00000');
  await expect.poll(async () => (await page.evaluate(() => (window as unknown as { __blurayTelemetry?: { clockUs: number } | null }).__blurayTelemetry?.clockUs)) ?? 0).toBeGreaterThan(1_000_000);
});

test('a key press brings the hidden controls back', async ({ page }) => {
  await openDisc(page);
  await startPlaylist(page, '00000');
  await page.mouse.move(5, 5);
  await expect(page.getByTestId('control-bar')).toHaveClass(/hidden/, { timeout: 6000 }); // auto-hides after 3 s
  await page.keyboard.press('ArrowUp');
  // Short window: the 8 s fixture ends soon after, and ending also reveals the controls.
  await expect(page.getByTestId('control-bar')).not.toHaveClass(/hidden/, { timeout: 500 });
});

test('pauses and resumes', async ({ page }) => {
  await recordTelemetrySamples(page);
  await openDisc(page);
  await startPlaylist(page, '00000');
  await expect.poll(async () => (await telemetry(page))?.clockUs ?? 0, { timeout: 5000 }).toBeGreaterThan(500_000);
  const beforePause = (await telemetrySamples(page)).length;
  await page.keyboard.press('Space');
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'paused');
  // Not the latest sample: up to 500 ms after the pause that is still one taken while playing.
  const paused = await pausedClockUs(page, beforePause);
  expect(paused).toBeGreaterThan(0);
  await page.waitForTimeout(1000);
  const after = await telemetry(page);
  expect(after).not.toBeNull();
  expect(Math.abs((after as TelemetrySample).clockUs - paused)).toBeLessThan(50_000);
  await page.keyboard.press('Space');
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'playing');
  await expect.poll(async () => (await telemetry(page))?.clockUs ?? 0, { timeout: 5000 }).toBeGreaterThan(paused + 200_000);
});

test('fast forward and reverse show pictures at speed, Space returns to normal play, and the next-frame key steps while paused', async ({ page }) => {
  await openDisc(page);
  await startPlaylist(page, '00000');
  await expect.poll(async () => (await telemetry(page))?.clockUs ?? 0, { timeout: 5000 }).toBeGreaterThan(300_000);
  await page.keyboard.press('>');
  await expect(page.getByTestId('scan-rate')).toContainText('×2');
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'paused');
  // the feature is 8 s: both scans are left well short of its ends, where a scan stops by itself and plays on
  await expect.poll(async () => (await telemetry(page))?.clockUs ?? 0, { timeout: 5000, intervals: [50] }).toBeGreaterThan(3_500_000);
  await page.getByTestId('rewind').click(); // Space below must still mean Play, not this button again
  await expect(page.getByTestId('scan-rate')).toContainText('⏪ ×2');
  const turned = (await telemetry(page))!.clockUs;
  await expect.poll(async () => (await telemetry(page))?.clockUs ?? Infinity, { timeout: 5000, intervals: [50] }).toBeLessThan(turned - 200_000);
  await page.keyboard.press('Space');
  await expect(page.getByTestId('scan-rate')).toHaveCount(0);
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'playing', { timeout: 10_000 });
  await page.keyboard.press('Space');
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'paused');
  await page.waitForTimeout(700); // past the last sample taken while playing
  const paused = (await telemetry(page))!.clockUs;
  await page.keyboard.press('.');
  // the step is a seek to just past the picture that was on screen, so the clock moves to there: within a frame of the
  // paused clock, on either side of it
  await expect.poll(async () => (await telemetry(page))?.clockUs ?? paused, { timeout: 5000 }).not.toBe(paused);
  const stepped = (await telemetry(page))!.clockUs;
  expect(Math.abs(stepped - paused)).toBeLessThan(200_000);
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'paused');
});

test('slow motion plays at half speed without sound and Space returns to normal speed; the previous-frame key steps back while paused', async ({ page, browserName }) => {
  await recordTelemetrySamples(page);
  await openDisc(page);
  await startPlaylist(page, '00000');
  await expect.poll(async () => (await telemetry(page))?.clockUs ?? 0, { timeout: 5000 }).toBeGreaterThan(300_000);
  await page.keyboard.press('/');
  await expect(page.getByTestId('scan-rate')).toContainText('×1/2');
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'playing', { timeout: 10_000 });
  await expect(page.getByTestId('play-toggle')).toHaveAttribute('aria-label', 'Play'); // Play returns to normal speed
  await page.waitForTimeout(700); // past the samples of the re-read
  const from = (await telemetry(page))!;
  await page.waitForTimeout(2000);
  const to = (await telemetry(page))!;
  expect(to.clockMode).toBe('wall');
  const gained = to.clockUs - from.clockUs;
  expect(gained).toBeGreaterThan(600_000);
  expect(gained).toBeLessThan(1_500_000);
  await page.keyboard.press('Space');
  await expect(page.getByTestId('scan-rate')).toHaveCount(0);
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'playing', { timeout: 10_000 });
  // the sound is back: the clock follows the audio output again (Firefox on CI has no running output and stays on the wall clock)
  if (browserName !== 'firefox') await expect.poll(async () => (await telemetry(page))?.clockMode, { timeout: 5000 }).toBe('audio');
  await page.keyboard.press('Space');
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'paused');
  await page.waitForTimeout(700);
  const paused = (await telemetry(page))!.clockUs;
  await page.keyboard.press(',');
  await expect.poll(async () => (await telemetry(page))?.clockUs ?? Infinity, { timeout: 5000 }).toBeLessThan(paused);
  expect(paused - (await telemetry(page))!.clockUs).toBeLessThan(200_000);
  await expect(page.getByTestId('frame-back')).toBeVisible();
  await expect(page.getByTestId('slow-motion')).toBeVisible();
});

test('plays a B-frame, open-GOP disc in sync and seeks without decoder errors', async ({ page, browserName, isMobile }) => {
  test.skip(browserName !== 'chromium' || isMobile, CHROME_ONLY);
  await openDisc(page, 'fixtures/synthetic/disc2');
  await startPlaylist(page, '00000');
  const windows = await collectWindows(page, 1_000_000);
  expect(windows.length).toBeGreaterThan(1);
  for (const w of windows) expect(w.clockMode).toBe('audio');
  expectInSync(windows);
  const plain = await telemetry(page);
  console.log(`disc2 telemetry (plain playback): ${JSON.stringify(plain)}`);
  expect(plain?.decoderErrors).toBe(0);

  // Seek to 3 s: the nearest earlier entry point is the 2 s open-GOP I-frame (non-IDR, recovery-point SEI).
  await page.getByTestId('player').hover();
  const bar = await page.getByTestId('seek').boundingBox();
  if (!bar) throw new Error('seek bar not found');
  const before = (await telemetry(page))?.clockUs ?? Infinity;
  expect(before).toBeLessThan(2_000_000);
  await page.mouse.click(bar.x + bar.width / 2, bar.y + bar.height / 2);
  // A jump, not ordinary playback: from < 2 s the clock must reach the ~3 s target within 0.7 s.
  await expect.poll(async () => (await telemetry(page))?.clockUs ?? 0, { timeout: 700, intervals: [50] }).toBeGreaterThanOrEqual(2_800_000);
  const after = await collectWindows(page, 3_500_000);
  expect(after.length).toBeGreaterThan(0);
  expectInSync(after);
  const seeked = await telemetry(page);
  console.log(`disc2 telemetry (after seek): ${JSON.stringify(seeked)}`);
  expect(seeked?.decoderErrors).toBe(0);
  expect(seeked?.openGopStarts).toBeGreaterThan(0); // the seek really started on the open-GOP I-frame
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'playing');
});

test('opens and plays a disc image (.iso) picked from the landing screen', async ({ page }) => {
  await page.goto('/?telemetry=1');
  await page.getByTestId('iso-input').setInputFiles('fixtures/synthetic/disc1.iso');
  await expect(page.getByTestId('playlist-00000')).toContainText('Main feature', { timeout: 10_000 });
  await startPlaylist(page, '00000');
  await expect.poll(async () => (await telemetry(page))?.clockUs ?? 0, { timeout: 10_000 }).toBeGreaterThan(1_000_000);
  expect((await telemetry(page))?.decoderErrors).toBe(0);
});

test('an .iso picked through the file picker joins Recent discs and reopens from there', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'File System Access file handles are Chromium only');
  await page.goto('/?telemetry=1');
  // the native picker can't be driven: it is stood in for by a real file handle, disc1.iso written to the origin's private storage
  const iso = [...(await import('node:fs')).readFileSync('fixtures/synthetic/disc1.iso')];
  await page.evaluate(async (bytes) => {
    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle('disc1.iso', { create: true });
    const w = await handle.createWritable();
    await w.write(new Uint8Array(bytes));
    await w.close();
    (window as unknown as { showOpenFilePicker: () => Promise<FileSystemFileHandle[]> }).showOpenFilePicker = async () => [handle];
  }, iso);
  await page.getByTestId('open-iso').click();
  await expect(page.getByTestId('playlist-00000')).toContainText('Main feature', { timeout: 10_000 });
  await page.reload();
  const row = page.locator('.recent li button', { hasText: 'disc1.iso' });
  await expect(row).toBeVisible({ timeout: 10_000 });
  await row.click();
  await expect(page.getByTestId('playlist-00000')).toContainText('Main feature', { timeout: 10_000 });
});

test('says why an .iso that is not a disc image does not open', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('iso-input').setInputFiles({ name: 'blank.iso', mimeType: 'application/octet-stream', buffer: Buffer.alloc(1 << 20) });
  await expect(page.getByTestId('landing')).toContainText("\"blank.iso\" can't be read as a Blu-ray, DVD, HD DVD or Super Audio CD image");
});

test('a local disc remembers its place on this device', async ({ page }) => {
  await recordTelemetrySamples(page);
  await page.goto('/?telemetry=1&placemin=1');
  await setFolder(page.getByTestId('folder-input'), DISC);
  await expect(page.getByTestId('playlist-00000')).toBeVisible();
  await startPlaylist(page, '00000');
  await expect.poll(async () => (await telemetry(page))?.clockUs ?? 0, { timeout: 10_000 }).toBeGreaterThan(3_000_000);
  const beforePause = (await telemetrySamples(page)).length;
  await page.keyboard.press('Space'); // a pause saves at once
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'paused');
  // From the pause on: two samples at 0 during a slow start would otherwise count as paused at 0.
  const stoppedAt = await pausedClockUs(page, beforePause);
  expect(stoppedAt).toBeGreaterThanOrEqual(3_000_000);
  // the save is in IndexedDB before the page goes
  await page.waitForTimeout(500);
  await page.reload();
  await setFolder(page.getByTestId('folder-input'), DISC);
  await expect(page.getByTestId('resume-prompt')).toContainText('Stopped at 0:0', { timeout: 10_000 });
  const label = (await page.getByTestId('resume-at').textContent()) ?? '';
  const seconds = Number(/^Resume at 0:(\d\d)$/.exec(label)?.[1]);
  expect(Math.abs(seconds - stoppedAt / 1e6)).toBeLessThan(1);
  await expect(page.getByTestId('resume-at')).toBeVisible();
  await expect(page.getByTestId('resume-start-over')).toBeVisible();
  await page.getByTestId('resume-at').click();
  await expect(page.getByTestId('player')).toHaveAttribute('data-playlist', '00000', { timeout: 15_000 });
  await expect.poll(async () => (await telemetry(page))?.clockUs ?? 0, { timeout: 5_000 }).toBeGreaterThanOrEqual(3_000_000);
  // Start from beginning opens the disc as it starts (disc1 has no First Play: its title picker), not the place's playlist
  await page.reload();
  await setFolder(page.getByTestId('folder-input'), DISC);
  await page.getByTestId('resume-start-over').click({ timeout: 10_000 });
  await expect(page.getByTestId('playlist-00000')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('player')).not.toHaveAttribute('data-playlist', '00000');
  // and the place is forgotten: the next open asks nothing
  await page.waitForTimeout(500);
  await page.reload();
  await setFolder(page.getByTestId('folder-input'), DISC);
  await expect(page.getByTestId('playlist-00000')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('resume-prompt')).toHaveCount(0);
});

test('arrow keys on a focused seek bar seek by 10 s instead of stepping the slider', async ({ page }) => {
  await openDisc(page);
  await startPlaylist(page, '00000');
  await page.getByTestId('player').hover();
  const bar = await page.getByTestId('seek').boundingBox();
  if (!bar) throw new Error('seek bar not found');
  await page.mouse.click(bar.x + bar.width / 2, bar.y + bar.height / 2);
  await expect.poll(async () => (await telemetry(page))?.clockUs ?? 0, { timeout: 3000 }).toBeGreaterThanOrEqual(3_900_000);
  await page.keyboard.press('ArrowLeft'); // a native step would land near 3.8 s; the 10 s seek clamps to the start
  await expect.poll(async () => (await telemetry(page))?.clockUs ?? 0, { timeout: 3000 }).toBeLessThan(1_500_000);
});

test('stays in sync for ten minutes (nightly)', async ({ page, browserName, isMobile }) => {
  test.skip(browserName !== 'chromium' || isMobile, CHROME_ONLY);
  test.skip(!process.env.NIGHTLY, 'Set NIGHTLY=1 after generating fixtures/local/long-disc (see the README "Nightly sync test" section).');
  test.setTimeout(13 * 60_000);
  await page.goto('/?telemetry=1');
  await setFolder(page.getByTestId('folder-input'), 'fixtures/local/long-disc');
  await startPlaylist(page, '00000');
  const windows = await collectWindows(page, 590_000_000, 12 * 60_000);
  expectInSync(windows);
  const mean = (ws: TelemetrySample[]): number => ws.reduce((a, w) => a + (w.avOffsetMeanUs ?? 0), 0) / ws.length;
  expect(Math.abs(mean(windows.slice(-20)) - mean(windows.slice(0, 20)))).toBeLessThan(5_000); // no drift
});

test('holding and slowly dragging the seek bar seeks to where it is released', async ({ page }) => {
  await recordTelemetrySamples(page);
  await openDisc(page);
  await startPlaylist(page, '00000');
  await page.getByTestId('player').hover();
  const bar = await page.getByTestId('seek').boundingBox();
  if (!bar) throw new Error('seek bar not found');
  const y = bar.y + bar.height / 2;
  const clockUs = async (): Promise<number> => (await telemetry(page))?.clockUs ?? -1;
  await page.mouse.move(bar.x + bar.width * 0.1, y);
  await page.mouse.down();
  await page.waitForTimeout(3500); // longer than the controls' hide delay
  await expect(page.getByTestId('control-bar')).not.toHaveClass(/hidden/);
  // Pause while still holding, so from here on only a seek moves the clock: how far the 8 s playlist got while a slow
  // browser ran the steps above no longer matters.
  const beforePause = (await telemetrySamples(page)).length;
  await page.keyboard.press('Space');
  await expect(page.getByTestId('player')).toHaveAttribute('data-state', 'paused');
  const paused = await pausedClockUs(page, beforePause);
  const target = paused < 4_000_000 ? 0.75 : 0.25; // a release point at least 2 s away from the paused time
  for (let i = 1; i <= 20; i++) {
    await page.mouse.move(bar.x + bar.width * (0.1 + ((target - 0.1) * i) / 20), y);
    await page.waitForTimeout(50); // slow enough for Chrome to fire a trailing `change` on release
  }
  const afterDrag = (await telemetrySamples(page)).length;
  await expect.poll(async () => (await telemetrySamples(page, afterDrag)).length, { timeout: 5_000, intervals: [50] }).toBeGreaterThan(0);
  // the drag itself did not seek (a paused clock can still settle by a few ms, as in "pauses and resumes")
  expect(Math.abs((await clockUs()) - paused)).toBeLessThan(50_000);
  await page.mouse.up();
  // The clock must reach the release point and stay there, not snap back to the old time.
  const near = (us: number): boolean => Math.abs(us - target * 8_000_000) < 500_000;
  await expect.poll(async () => near(await clockUs()), { timeout: 5_000, intervals: [50] }).toBe(true);
  await page.waitForTimeout(500);
  expect(near(await clockUs())).toBe(true);
});
