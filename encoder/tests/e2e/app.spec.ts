// SPDX-License-Identifier: LGPL-3.0-or-later
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { findTools } from '../../src/tools';

// The encoder app from the library to finished encodes, against `seikou-encode app` as playwright.encoder.config.ts
// starts it: a library of the speech disc, disc1 and the pair discs, recorded answers for the made-up show Lantern Harbor, and an
// output folder of the test's own. The tests run in order and share the app's queue.

/** The app's address with this run's token, from the server's output. */
function appUrl(): string {
  const url = process.env.APP_URL;
  if (!url) throw new Error('APP_URL is not set: run this spec through playwright.encoder.config.ts');
  return url;
}

/** The temporary folder the run's encodes go to, outside the library and the data directory. */
function outputRoot(): string {
  const out = process.env.SEIKOU_ENCODE_E2E_OUT;
  if (!out) throw new Error('SEIKOU_ENCODE_E2E_OUT is not set: run this spec through playwright.encoder.config.ts');
  return out;
}

const token = (): string => new URL(appUrl()).searchParams.get('t') ?? '';

/** An address on the app that keeps this run's token, as the app's own links do. */
const at = (path: string): string => new URL(`${path}${path.includes('?') ? '&' : '?'}t=${token()}`, appUrl()).href;

const headers = (): Record<string, string> => ({ Authorization: `Bearer ${token()}` });

interface JobView {
  id: string;
  state: string;
}

async function jobs(request: APIRequestContext): Promise<JobView[]> {
  const res = await request.get(new URL('/api/jobs', appUrl()).href, { headers: headers() });
  return ((await res.json()) as { jobs: JobView[] }).jobs;
}

/** The disc key of the library's disc named `name`, from its link on the Library page. */
async function discKey(page: Page, name: string): Promise<string> {
  await page.goto(at('/'));
  const href = await page.getByRole('link', { name: new RegExp(`^${name}`) }).getAttribute('href');
  const key = /^\/disc\/([^/?]+)/.exec(href ?? '')?.[1];
  expect(key).toBeDefined();
  return key ?? '';
}

const NO_TOOLS = 'needs VapourSynth with BestSource, SvtAv1EncApp and opusenc';

/** Whether a remux's tools (`vspipe` and `flac`) are here, looked up as the app looks them up. */
function remuxToolsReady(): boolean {
  try {
    findTools(process.env, { remux: true });
    return true;
  } catch {
    return false;
  }
}

/** Whether the app found the encoder's tools, as a helper session on the disc reports it. */
async function toolsReady(request: APIRequestContext, key: string): Promise<boolean> {
  const made = await request.post(new URL('/api/sessions', appUrl()).href, { headers: headers(), data: { discKey: key, playlistId: '00000', episodeSpec: '1-3,4-' } });
  const id = ((await made.json()) as { id: string }).id;
  const session = await request.get(new URL(`/api/sessions/${id}`, appUrl()).href, { headers: headers() });
  return ((await session.json()) as { toolsReady: boolean }).toolsReady;
}

test.describe.serial('the app', () => {
  test('group a disc into episodes, choose subtitles, queue the encode and watch it finish', async ({ page, request }) => {
    test.setTimeout(420_000);
    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push(`page error: ${e.message}`));
    page.on('response', (r) => {
      if (r.status() >= 400 && !new URL(r.url()).pathname.endsWith('/events')) problems.push(`${r.status()} ${new URL(r.url()).pathname}`);
    });

    // Library
    await page.goto(at('/'));
    await expect(page.getByRole('heading', { name: 'Library', exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: /^disc-speech/ })).toBeVisible();
    await expect(page.getByRole('link', { name: /^disc1/ })).toBeVisible();
    await page.getByRole('link', { name: /^disc-speech/ }).click();

    // Disc
    await expect(page.getByRole('heading', { name: 'disc-speech' })).toBeVisible();
    await page.locator('.playlist-list li', { hasText: '00000' }).getByRole('link', { name: 'Episodes' }).click();

    // Episodes: chapter 4 moves the player, and a split after chapter 3 makes episodes 1-3 and 4-
    await expect(page.getByRole('heading', { name: 'disc-speech' })).toBeVisible();
    const time = page.locator('.player-time');
    await expect(time).toBeVisible();
    const before = (await time.textContent()) ?? '';
    await page.getByRole('button', { name: /^Chapter 4, starts at/ }).click();
    await expect(time).not.toHaveText(before, { timeout: 30_000 });
    await page.getByRole('checkbox', { name: 'Split after chapter 3' }).check();
    await expect(page.getByRole('textbox', { name: 'Episodes' })).toHaveValue('1-3,4-');
    await expect(page.getByRole('list', { name: 'Episodes made' }).getByRole('listitem')).toHaveCount(2);

    // Choose subtitles opens the helper on a session for this grouping; GroupA's release, then save
    await page.getByRole('button', { name: 'Choose subtitles' }).click();
    await expect(page).toHaveURL(/\/helper\/[0-9a-f]{16}/);
    const sessionId = /\/helper\/([0-9a-f]{16})/.exec(page.url())?.[1] ?? '';
    const session = (await (await request.get(new URL(`/api/sessions/${sessionId}`, appUrl()).href, { headers: headers() })).json()) as { toolsReady: boolean };
    const search = page.getByRole('searchbox', { name: 'Search AniList for the show' });
    await search.fill('lantern');
    await search.press('Enter');
    await page.getByRole('button', { name: /Lantern Harbor/ }).click();
    await page.getByRole('button', { name: /^GroupA/ }).click();
    await expect(page.getByRole('heading', { name: 'Releases in use' })).toBeVisible();
    await page.getByRole('button', { name: 'Next' }).click();
    await expect(page.getByRole('group', { name: 'Episode 1, Arrival' })).toBeVisible();
    await page.getByRole('button', { name: 'Next' }).click();
    test.skip(!session.toolsReady, NO_TOOLS);
    await page.getByRole('alertdialog', { name: "Line up the subtitles against the disc's audio?" }).getByRole('button', { name: 'Line up', exact: true }).click();
    await expect(page.locator('.lineup-status')).toContainText(/Shifted|Could not line up/, { timeout: 120_000 });
    await page.getByRole('button', { name: 'Save for encoding' }).click();
    await expect(page.getByRole('status').filter({ hasText: /^Saved at/ })).toBeVisible();

    // Queue encode from the helper, into a folder of this test's own
    const out = join(outputRoot(), 'first');
    await page.getByRole('button', { name: 'Queue encode' }).click();
    await expect(page.getByRole('heading', { name: 'Queue an encode' })).toBeVisible();
    await page.getByLabel('Output folder').fill(out);
    await page.getByRole('button', { name: 'Queue encode' }).click();
    await expect(page).toHaveURL(/\/queue(\/|$)/);

    // The progress line shows on the Library page while it runs (the encode is quick, so poll for it)
    await page.getByRole('link', { name: 'Library', exact: true }).first().click();
    await expect(page.getByRole('heading', { name: 'Library', exact: true })).toBeVisible();
    let sawProgress = false;
    await expect
      .poll(
        async () => {
          if ((await page.locator('.progress-line').count()) > 0) sawProgress = true;
          const all = await jobs(request);
          return all.length > 0 && all.every((j) => j.state === 'done' || j.state === 'failed');
        },
        { timeout: 360_000, intervals: [100] },
      )
      .toBe(true);
    expect(sawProgress).toBe(true);

    // Queue: both episodes done, and the MKVs on disk
    await page.getByRole('link', { name: 'Queue', exact: true }).first().click();
    await page.getByRole('link', { name: /disc-speech/ }).first().click();
    await expect(page.locator('.episode-row.episode-done')).toHaveCount(2);
    await expect(page.locator('progress[aria-label="Episode 1"]')).toHaveAttribute('value', '100');
    await expect(page.locator('progress[aria-label="Episode 2"]')).toHaveAttribute('value', '100');
    const files = readdirSync(out);
    expect(files.filter((f) => f.endsWith('.mkv')).sort()).toEqual(['episode-01.mkv', 'episode-02.mkv']);
    expect(files.filter((f) => f.endsWith('.partial'))).toEqual([]);
    expect(problems).toEqual([]);
  });

  test('cancel a running job: it stops, and no partial file is left', async ({ page, request }) => {
    test.setTimeout(180_000);
    const key = await discKey(page, 'disc-speech');
    test.skip(!(await toolsReady(request, key)), NO_TOOLS);
    const base = new URL('/api/', appUrl()).href;
    const created = await request.post(`${base}profiles`, {
      headers: headers(),
      data: { name: 'Slow', settings: { crf: 25, preset: 0, filmGrain: 4, extraSvtArgs: [], opusBitrate: null, pgs: false, web: false, namePattern: 'episode-{n}' } },
    });
    expect(created.status()).toBe(201);
    const profile = (await created.json()) as { settings: unknown };
    const out = join(outputRoot(), 'second');
    const made = await request.post(`${base}jobs`, {
      headers: headers(),
      data: { discKey: key, playlistId: '00000', episodeSpec: '1-3,4-', settings: profile.settings, outDir: out, noSubtitles: true },
    });
    expect(made.status()).toBeLessThan(300);
    const id = ((await made.json()) as { id: string }).id;

    await page.goto(at(`/queue/${id}`));
    await expect(page.locator('.episode-row.episode-running')).toBeVisible({ timeout: 60_000 });
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect.poll(async () => (await jobs(request)).find((j) => j.id === id)?.state, { timeout: 60_000 }).toBe('cancelled');
    await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
    const left = existsSync(out) ? readdirSync(out) : [];
    expect(left.filter((f) => f.endsWith('.partial'))).toEqual([]);
  });

  test('a test encode shows its samples side by side and plays them', async ({ page, request }) => {
    test.setTimeout(240_000);
    const key = await discKey(page, 'disc-speech');
    test.skip(!(await toolsReady(request, key)), NO_TOOLS);
    await page.goto(at(`/queue/new?disc=${key}&playlist=00000&spec=${encodeURIComponent('1-3,4-')}&noSubtitles=1`));
    await expect(page.getByRole('heading', { name: 'Queue an encode' })).toBeVisible();
    await page.getByRole('checkbox', { name: /^Default/ }).check();
    await page.getByRole('button', { name: 'Run test encode' }).click();
    await expect(page).toHaveURL(/\/test\/[^/]+/);
    await expect(page.getByRole('heading', { name: 'Test encode' })).toBeVisible();
    await expect(page.getByRole('group', { name: /^Sample at / }).first()).toBeVisible({ timeout: 200_000 });
    const video = page.locator('video').first();
    await expect(video).toBeAttached();
    await expect.poll(() => video.evaluate((v) => (v as unknown as { readyState: number }).readyState), { timeout: 30_000 }).toBeGreaterThanOrEqual(2);
  });

  test('remuxes a disc from the app', async ({ page, request }) => {
    test.setTimeout(240_000);
    // The app queues a remux only with vspipe and flac, as the command line runs one.
    test.skip(!remuxToolsReady(), 'needs vspipe and flac');
    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push(`page error: ${e.message}`));

    // Settings: a Remux profile with a group in its tail
    await page.goto(at('/settings'));
    await page.getByRole('button', { name: 'New profile' }).click();
    const form = page.locator('.profile-new');
    await form.getByLabel('Name', { exact: true }).fill('Remux');
    await form.getByRole('radio', { name: "Remuxes (the disc's streams)" }).check();
    await form.getByLabel('Release tail').fill('{res}.BluRay.Remux.{audio}.{video}-grp');
    await form.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('Remux · {res}.BluRay.Remux.{audio}.{video}-grp')).toBeVisible();

    // Episodes: disc1's chapters 1, 2 and 3-4 as three groups, numbered 1 to 3 from a made-up show, the third an extra
    const key = await discKey(page, 'disc1');
    await page.goto(at(`/disc/${key}/00000`));
    await page.getByRole('textbox', { name: 'Episodes' }).fill('1,2,3-');
    const made = page.getByRole('list', { name: 'Episodes made' }).getByRole('listitem');
    await expect(made).toHaveCount(3);
    await page.getByRole('button', { name: 'Choose the AniList entry of episode 1' }).click();
    const search = page.getByRole('searchbox', { name: 'Search AniList for episode 1' });
    await search.fill('lantern');
    await search.press('Enter');
    await page.getByRole('button', { name: /Lantern Harbor/ }).first().click();
    await expect(page.getByRole('spinbutton', { name: 'AniList episode number of episode 1' })).toHaveValue('1');
    await expect(page.getByRole('spinbutton', { name: 'AniList episode number of episode 2' })).toHaveValue('2');
    await page.getByRole('checkbox', { name: 'Episode 3 is an extra' }).check();
    await page.getByRole('textbox', { name: 'Extra label for episode 3' }).fill('NCOP1');
    await expect(page.getByRole('status').filter({ hasText: /^Saved$/ })).toBeVisible();

    // The queue dialog: the profile, the release, and the names it previews
    const out = join(outputRoot(), 'remux');
    await page.getByRole('button', { name: 'Queue encode' }).click();
    await page.getByLabel('Settings profile').selectOption({ label: 'Remux' });
    await expect(page.getByRole('heading', { name: 'Queue a remux' })).toBeVisible();
    await page.getByLabel('Output folder').fill(out);
    await page.getByLabel('Release').fill('Lantern.Road.S01');
    const folder = join(out, 'Lantern.Road.S01.1080p.BluRay.Remux.FLAC2.0.H.264-grp');
    const names = [
      'Lantern.Road.S01E01.1080p.BluRay.Remux.FLAC2.0.H.264-grp.mkv',
      'Lantern.Road.S01E02.1080p.BluRay.Remux.FLAC2.0.H.264-grp.mkv',
      'Extras/Lantern.Road.S01.NCOP1.1080p.BluRay.Remux.FLAC2.0.H.264-grp.mkv',
    ];
    await expect(page.locator('.remux-folder')).toHaveText(folder);
    await expect(page.getByRole('list', { name: 'Files the remux writes' }).getByRole('listitem')).toHaveText(names);

    // Queue it and wait for it to finish
    const before = new Set((await jobs(request)).map((j) => j.id));
    await page.getByRole('button', { name: 'Queue remux' }).click();
    await expect(page).toHaveURL(/\/queue(\/|$)/);
    await expect
      .poll(async () => (await jobs(request)).find((j) => !before.has(j.id))?.state, { timeout: 180_000, intervals: [250] })
      .toBe('done');
    await expect(page.locator('.episode-row.episode-done')).toHaveCount(3);
    await expect(page.getByText(`Remux to ${folder}`)).toBeVisible();
    await page.getByRole('link', { name: 'Queue', exact: true }).first().click();
    await expect(page.getByRole('link', { name: /disc1/ }).filter({ hasText: 'Remux · Playlist 00000, 3 episodes' })).toBeVisible();

    // The files are where the preview said
    for (const name of names) expect(existsSync(join(folder, name)), name).toBe(true);
    expect(readdirSync(folder, { recursive: true }).filter((f) => String(f).endsWith('.partial'))).toEqual([]);
    expect(problems).toEqual([]);
  });

  test('a remux takes the English dub and PGS of a second disc, lined up by picture', async ({ page, request }) => {
    test.setTimeout(300_000);
    test.skip(!remuxToolsReady(), 'needs vspipe and flac');
    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push(`page error: ${e.message}`));

    // Each disc: its release label, and its two episodes titled alike from the same made-up show (the Japanese disc's
    // playlist and the US disc's play-all playlist hold both episodes, chapters 1-2 and 3-4)
    for (const [name, label] of [['disc-pair-jp', 'JPBD'], ['disc-pair-us', 'USBD']] as const) {
      const key = await discKey(page, name);
      await page.goto(at(`/disc/${key}/00000`));
      await page.getByRole('textbox', { name: 'Episodes' }).fill('1-2,3-');
      await expect(page.getByRole('list', { name: 'Episodes made' }).getByRole('listitem')).toHaveCount(2);
      await page.getByRole('button', { name: 'Choose the AniList entry of episode 1' }).click();
      const search = page.getByRole('searchbox', { name: 'Search AniList for episode 1' });
      await search.fill('lantern');
      await search.press('Enter');
      await page.getByRole('button', { name: /Lantern Harbor/ }).first().click();
      await expect(page.getByRole('spinbutton', { name: 'AniList episode number of episode 2' })).toHaveValue('2');
      await page.getByLabel('Release label').fill(label);
      await expect(page.getByRole('status').filter({ hasText: /^Saved$/ })).toBeVisible();
      // The save is delayed a moment after typing, so wait for the label to reach the backend before leaving
      await expect.poll(async () => {
        await page.waitForTimeout(500);
        return page.getByRole('status').filter({ hasText: /^Saved$/ }).count();
      }).toBe(1);
    }

    // The queue dialog of the Japanese disc: the second release is found, and the names carry Dual-Audio
    const jp = await discKey(page, 'disc-pair-jp');
    await page.goto(at(`/disc/${jp}/00000`));
    // The page comes back with the groups it saved (the disc has no subtitle record to take them from)
    await expect(page.getByRole('textbox', { name: 'Episodes' })).toHaveValue('1-2,3-');
    await expect(page.getByRole('list', { name: 'Episodes made' }).getByRole('listitem')).toHaveCount(2);
    await page.getByRole('button', { name: 'Queue encode' }).click();
    await page.getByLabel('Settings profile').selectOption({ label: 'Remux' });
    await expect(page.getByRole('heading', { name: 'Queue a remux' })).toBeVisible();
    const out = join(outputRoot(), 'pair');
    await page.getByLabel('Output folder').fill(out);
    await page.getByLabel('Release').fill('Lantern.Road.S01');
    await expect(page.getByText('English tracks from disc-pair-us (USBD), episode 1')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('English tracks from disc-pair-us (USBD), episode 2')).toBeVisible();
    await expect(page.locator('.remux-folder')).toContainText('Dual-Audio');

    // Queue it and wait for it to finish
    const before = new Set((await jobs(request)).map((j) => j.id));
    await page.getByRole('button', { name: 'Queue remux' }).click();
    await expect(page).toHaveURL(/\/queue(\/|$)/);
    await expect
      .poll(async () => (await jobs(request)).find((j) => !before.has(j.id))?.state, { timeout: 240_000, intervals: [250] })
      .toBe('done');

    // The job page says how each episode was lined up, and the files are named Dual-Audio
    await expect(page.locator('.episode-row.episode-done')).toHaveCount(2);
    await expect(page.getByText(/^Lined up with USBD: /)).toHaveCount(2);
    const files = readdirSync(out, { recursive: true }).map(String);
    const mkvs = files.filter((f) => f.endsWith('.mkv'));
    expect(mkvs).toHaveLength(2);
    for (const f of mkvs) expect(f).toContain('Dual-Audio.');
    expect(files.filter((f) => f.endsWith('.partial'))).toEqual([]);
    expect(problems).toEqual([]);
  });
});
