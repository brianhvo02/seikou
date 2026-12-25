import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import SevenZip from '7z-wasm';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type {
  DiscSlot, EpisodeRef, FansubBatch, FansubChosenRun, FansubPick, FansubPickStatus, FansubTitleState, StoredSubtitle, TitleDetail, TitleSummary, ToshoReleaseFiles, ToshoSearchResult,
} from '@seikou/nas/nas-api';
import { SPEECH_BURSTS } from '../../../tests/helpers/speech-bursts';
import { appHandlers } from '../app';
import { Auth } from '../auth';
import { BdjStore } from '../bdj-store';
import { DiscActivity } from '../disc-activity';
import { libraryFansubDiscs } from '../fansubs/disc-lookup';
import { FetchCache } from '@seikou/fansubs/fetch-cache';
import { ffmpegAudioDecoder } from '../fansubs/ffmpeg-decoder';
import { fixtureFansubSources } from '@seikou/fansubs/fixture-sources';
import { FansubBatches } from '../fansubs/batches';
import type { BatchPicks } from '../fansubs/batches';
import { FansubPicks } from '../fansubs/picks';
import type { SeaDexEntry } from '@seikou/fansubs/seadex';
import { FansubService } from '../fansubs/service';
import { FansubState } from '../fansubs/state';
import type { ToshoRelease } from '@seikou/fansubs/tosho';
import { createServer } from '../http';
import { folderDiscSource } from '../levels/level-discs';
import type { Library } from '../library';
import { Store } from '../store';
import { SubtitleStore } from '../subtitle-store';
import type { Catalogue } from '@seikou/titles/catalogue';
import type { DiscEvidence } from '../titles/evidence';
import { batchTargets } from './fansubs';
import type { TitleLibrary } from './titles';

// Every name here is made up.

const hasAc3 = spawnSync('ffmpeg', ['-hide_banner', '-decoders'], { encoding: 'utf8' }).stdout?.includes(' ac3 ') ?? false;
/** CI installs ffmpeg: there, a missing AC-3 decoder fails these tests instead of skipping them. */
const runFfmpegTests = hasAc3 || Boolean(process.env.CI);

const TITLE = 'anilist:900001';
const SEASON = 'anilist:900001#season';
const FP = 'D'.repeat(32);
const KEY = `f.${FP}`;
const HASH_A = 'a'.repeat(40);
const HASH_B = 'b'.repeat(40);

const HEAD = `[Script Info]
ScriptType: v4.00+

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,20,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,2,2,10,10,10,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
function time(ms: number): string {
  const cs = Math.round(ms / 10);
  const p2 = (n: number): string => String(n).padStart(2, '0');
  return `${Math.floor(cs / 360000)}:${p2(Math.floor(cs / 6000) % 60)}:${p2(Math.floor(cs / 100) % 60)}.${p2(cs % 100)}`;
}
/** The speech disc's bursts, 800 ms late. */
const FULL = HEAD + SPEECH_BURSTS.map((b, i) => `Dialogue: 0,${time(b.fromMs + 800)},${time(b.toMs + 800)},Default,,0,0,0,,Line ${i}\n`).join('');
const SIGNS = HEAD + [10_000, 50_000].map((at, i) => `Dialogue: 0,${time(at)},${time(at + 3000)},Default,,0,0,0,,{\\pos(100,100)}Sign ${i}\n`).join('');

async function xz(data: Buffer): Promise<Buffer> {
  const wasm = readFileSync(new URL('../../../node_modules/7z-wasm/7zz.wasm', import.meta.url));
  const sz = await SevenZip({ wasmBinary: wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength) as ArrayBuffer, print: () => {}, printErr: () => {}, stdout: () => {} });
  sz.FS.writeFile('t.ass', data);
  sz.callMain(['a', '-txz', '-mx1', 't.ass.xz', 't.ass']);
  return Buffer.from(sz.FS.readFile('t.ass.xz'));
}
let fullXz: Buffer;
let signsXz: Buffer;
beforeAll(async () => {
  fullXz = await xz(Buffer.from(FULL));
  signsXz = await xz(Buffer.from(SIGNS));
}, 60_000);

const trackUrl = (fileId: number, track: number): string => `https://animetosho.net/storage/attach/0/${fileId}-${track}.ass.xz`;
const file = (id: number, name: string): ToshoRelease['files'][number] => ({
  id, name, size: 1000,
  tracks: [
    { track: 0, language: 'eng', name: 'Full', format: 'ASS', url: trackUrl(id, 0), isDefault: true, forced: false },
    { track: 1, language: 'eng', name: 'Signs', format: 'ASS', url: trackUrl(id, 1), isDefault: false, forced: false },
    { track: 2, language: 'spa', name: 'Completo', format: 'ASS', url: trackUrl(id, 0), isDefault: false, forced: false },
  ],
});
const SEADEX: Record<string, SeaDexEntry> = {
  900001: {
    alId: 900001, incomplete: false, notes: '', comparison: '',
    releases: [
      { tracker: 'Nyaa', infoHash: HASH_A, isBest: true, dualAudio: false, group: 'GroupA', tags: [], files: [] },
      { tracker: 'Nyaa', infoHash: HASH_B, isBest: false, dualAudio: false, group: 'GroupB', tags: ['WEB'], files: [] },
    ],
  },
};
const TOSHO: ToshoRelease[] = [
  {
    id: 1, title: '[GroupA] Starfall Wanderer (BD 1080p)', infoHash: HASH_A, status: 'complete', isSeadex: true, date: 1_700_000_000,
    files: [file(101, '[GroupA] Starfall Wanderer - 01 (BD 1080p).mkv'), file(102, '[GroupA] Starfall Wanderer - 02 (BD 1080p).mkv')],
  },
  { id: 2, title: '[GroupB] Starfall Wanderer (WEB 1080p)', infoHash: HASH_B, status: 'complete', isSeadex: true, date: 1_600_000_000, files: [file(201, '[GroupB] Starfall Wanderer - 01 (WEB 1080p).mkv')] },
];

const summary: TitleSummary = {
  id: TITLE, kind: 'series', names: { english: 'Starfall Wanderer', romaji: null, native: null, synonyms: [], display: 'Starfall Wanderer' },
  poster: null, year: 2020, seasons: 1, discs: 1, addedAt: 0, own: false,
};
const slot: DiscSlot = { number: 1, label: 'Disc 1', copies: [{ discId: 'speech', root: 'r', folder: 'Starfall Wanderer', displayName: null }], rereadReason: null, episodes: null };
const episodes: EpisodeRef[] = [
  { number: 1, name: null, runtimeMin: null, discId: 'speech', playlistId: '00000' },
  { number: 2, name: null, runtimeMin: null, discId: 'speech', playlistId: '00001' },
];
const detail: TitleDetail = {
  title: summary, banner: null, related: [], extras: [], seriesId: summary.id, splitFrom: null, joinedWith: null,
  seasons: [{ id: SEASON, label: 'Starfall Wanderer', number: 1, seasonNumber: 1, part: null, joins: null, prequelId: null, seriesId: summary.id, discs: [slot], episodes, extras: [], editions: [] }],
};
const catalogue = { titles: [summary], detail: (id: string) => (id === TITLE ? detail : null), unsorted: [], hidden: [], art: () => null, provisional: [] } as unknown as Catalogue;

let tmp: string;
let base = '';
let stop: (() => void) | undefined;
let auth: Auth;
let gate: 'owners' | 'everyone';
let service: FansubService;
/** While set, the runs' Anime Tosho lookups wait for it. */
let hold: Promise<void> | null = null;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'fansub-routes-'));
  const data = join(tmp, 'data');
  const fix = join(tmp, 'fix');
  const discDir = join(tmp, 'disc');
  cpSync(join(import.meta.dirname, '../../../fixtures/synthetic/disc-speech'), discDir, { recursive: true });
  cpSync(join(discDir, 'BDMV/PLAYLIST/00000.mpls'), join(discDir, 'BDMV/PLAYLIST/00001.mpls'));
  mkdirSync(join(fix, 'files'), { recursive: true });
  writeFileSync(join(fix, 'seadex.json'), JSON.stringify(SEADEX));
  writeFileSync(join(fix, 'tosho.json'), JSON.stringify({ releases: TOSHO }));
  for (const id of [101, 102, 201]) {
    writeFileSync(join(fix, 'files', `${id}-0.ass.xz`), fullXz);
    writeFileSync(join(fix, 'files', `${id}-1.ass.xz`), signsXz);
  }
  writeFileSync(join(fix, 'files', 'pack-101.7z'), readFileSync(new URL('../../../packages/fansubs/src/__fixtures__/pack.7z', import.meta.url)));

  auth = new Auth(new Store(data), Date.now);
  gate = 'everyone';
  const evidence = [{ discId: 'speech', fingerprint: FP, playlists: ['00000', '00001'].map((id) => ({ id, durationS: 150, chapters: 1, clips: ['00000'] })) }] as unknown as DiscEvidence[];
  const library = { evidence: () => evidence } as unknown as Library;
  const titles = { service: { gate: () => gate, catalogue: () => catalogue }, owner: {} } as unknown as TitleLibrary;
  const lookup = libraryFansubDiscs(library);
  const discs = async (id: string) => (id === 'speech' ? folderDiscSource(discDir, { id: 'speech', name: 'Speech' }) : null);
  const { seadex, tosho } = fixtureFansubSources(fix);
  const cache = new FetchCache(join(data, 'fansubs', 'cache'), 1 << 30);
  const store = new SubtitleStore(data);
  const state = new FansubState(data);
  hold = null;
  const heldTosho = { ...tosho, byHash: async (...a: Parameters<typeof tosho.byHash>) => { await hold; return tosho.byHash(...a); } };
  service = new FansubService({
    store, state, seadex, tosho: heldTosho, cache, titles: { catalogue: () => catalogue }, discs, discKey: lookup.discKey,
    // runs here line nothing up (no ffmpeg); the picks do, through the library's playlists
    durationMs: () => null,
    decoder: ffmpegAudioDecoder('ffmpeg'), activity: new DiscActivity(), encoding: () => false, log: () => {},
  });
  const picks = new FansubPicks({ dataDir: data, tosho, cache, discs, lookup, decoder: ffmpegAudioDecoder('ffmpeg'), log: () => {} });
  // a batch's items wait here until it is stopped, so no test lines one up
  const held: BatchPicks = {
    pick: (person, req, o) => new Promise((_, reject) => o?.signal?.addEventListener('abort', () => reject(o.signal!.reason), { once: true })).then(() => picks.pick(person, req, o)),
    status: (req) => picks.status(req),
    whenNoInteractive: () => picks.whenNoInteractive(),
    countPick: (person) => picks.countPick(person),
    noteRelease: (release) => picks.noteRelease(release),
  };
  const batches = new FansubBatches({ picks: held, tosho, targets: batchTargets(() => catalogue, lookup), log: () => {} });
  const server = createServer(appHandlers({
    auth, library, bdjStore: new BdjStore(data), subtitleStore: store, publicBase: 'https://nas.example/bluray/api/', titles,
    fansubs: { service, state, seadex, tosho, picks, batches, lookup },
  }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  stop = () => { server.close(); server.closeAllConnections(); };
});
afterEach(() => {
  stop?.();
  service.close();
  rmSync(tmp, { recursive: true, force: true });
});

async function tokenFor(name: string, owner: boolean): Promise<string> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const { code } = auth.createCode({ newPerson: { name, owner } });
  const device = auth.redeem(code, `${name}'s phone`, jwk)!;
  const challenge = auth.challenge(device.id)!;
  const signature = Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, new TextEncoder().encode(challenge))).toString('base64url');
  return auth.startSession(device.id, challenge, signature)!.token;
}

const call = (method: string, path: string, token: string | null, body?: object): Promise<Response> => fetch(`${base}${path}`, {
  method,
  headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
  body: body === undefined ? undefined : JSON.stringify(body),
});

/** Runs the title and waits for the run to end. */
async function runTitle(owner: string): Promise<FansubTitleState> {
  const started = await call('POST', `/api/fansubs/titles/${encodeURIComponent(TITLE)}/run`, owner);
  expect(started.status).toBe(202);
  expect(await started.json()).toMatchObject({ titleId: TITLE, running: true });
  return ended(owner);
}

async function ended(owner: string): Promise<FansubTitleState> {
  for (;;) {
    const state = (await (await call('GET', `/api/fansubs/titles/${encodeURIComponent(TITLE)}`, owner)).json()) as FansubTitleState;
    if (!state.running) return state;
    await new Promise((r) => setTimeout(r, 20));
  }
}

const listed = async (token: string): Promise<StoredSubtitle[]> =>
  (await (await call('GET', `/api/subtitles?titleId=${encodeURIComponent(TITLE)}`, token)).json()) as StoredSubtitle[];

describe('fansub routes', () => {
  it('answers 401 without a token, and 403 to a guest on the owner routes', async () => {
    expect((await call('GET', '/api/fansubs/languages', null)).status).toBe(401);
    const guest = await tokenFor('Noor', false);
    expect((await call('POST', `/api/fansubs/titles/${encodeURIComponent(TITLE)}/run`, guest)).status).toBe(403);
    expect((await call('GET', `/api/fansubs/titles/${encodeURIComponent(TITLE)}`, guest)).status).toBe(403);
    expect((await call('PUT', '/api/fansubs/languages', guest, { languages: ['spa'] })).status).toBe(403);
  });

  it('takes a release the owner chose, file by file, and says how far it has got', async () => {
    const owner = await tokenFor('Hana', true);
    const guest = await tokenFor('Noor', false);
    const path = `/api/fansubs/titles/${encodeURIComponent(TITLE)}/chosen`;
    const body = { releaseId: 1, timing: { kind: 'own', offsetMs: -250 }, items: [{ fileId: 102, tracks: [0], seasonId: SEASON, episode: 1 }] };
    expect((await call('GET', path, owner)).status).toBe(404);
    expect((await call('POST', path, guest, body)).status).toBe(403);
    expect((await call('PUT', path, owner, body)).status).toBe(405);
    for (const bad of [
      {}, { ...body, extra: 1 }, { ...body, items: [] }, { ...body, timing: { kind: 'sideways' } },
      { ...body, items: [{ ...body.items[0], tracks: [] }] }, { ...body, items: [body.items[0], body.items[0]] },
    ]) expect((await call('POST', path, owner, bad)).status).toBe(400);
    const missing = await call('POST', path, owner, { ...body, items: [{ ...body.items[0], fileId: 999 }] });
    expect([missing.status, await missing.json()]).toEqual([409, { error: 'chosen-refused', reason: 'file' }]);
    // the listing an owner's sheet reads names no disc: every file, none matched
    const files = (await (await call('GET', '/api/fansubs/releases/1', owner)).json()) as ToshoReleaseFiles;
    expect([files.files.map((f) => f.id), files.matchedFileId]).toEqual([[101, 102], null]);

    const started = await call('POST', path, owner, body);
    expect(started.status).toBe(202);
    expect(await started.json()).toMatchObject({ state: 'running', items: [{ fileId: 102, seasonId: SEASON, episode: 1 }] });
    let run = { state: 'running' } as FansubChosenRun;
    for (let i = 0; i < 200 && run.state === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 25));
      run = (await (await call('GET', path, owner)).json()) as FansubChosenRun;
    }
    expect(run).toMatchObject({ state: 'done', items: [{ state: 'attached' }] });
    const ep1 = (await listed(owner)).filter((s) => s.attachment.kind === 'episode' && s.attachment.episode === 1);
    expect(ep1).toMatchObject([{ name: 'GroupA · Full', offsetMs: -250, source: { toshoFileId: 102, chosen: true, alignment: { kind: 'original' } } }]);
  }, 20_000);

  it('gives a never-run title blank, runs it, lists the tracks with their source, and remembers a deleted one', async () => {
    const owner = await tokenFor('Hana', true);
    expect(await (await call('GET', `/api/fansubs/titles/${encodeURIComponent(TITLE)}`, owner)).json())
      .toEqual({ titleId: TITLE, lastRunAt: null, running: false, nothingFound: false, seasons: {}, episodes: {}, takesChosen: true });
    const done = await runTitle(owner);
    expect(done.episodes).toEqual({ [`${SEASON}#1`]: { status: 'attached' }, [`${SEASON}#2`]: { status: 'attached' } });

    const subs = await listed(owner);
    const ep1 = subs.filter((s) => s.attachment.kind === 'episode' && s.attachment.episode === 1).sort((a, b) => a.source!.track - b.source!.track);
    expect(ep1.map((s) => s.name)).toEqual(['GroupA · Full', 'GroupA · Signs']);
    expect(ep1[0]!.source).toMatchObject({ kind: 'fansub', group: 'GroupA', rank: 'best', toshoFileId: 101, track: 0 });
    expect(ep1[0]!.stale).toBeUndefined();
    const original = await call('POST', `/api/fansubs/subtitles/${ep1[1]!.id}/original`, owner);
    expect(original.status).toBe(200);
    expect(((await original.json()) as StoredSubtitle).source?.alignment).toEqual({ kind: 'original' });
    expect((await call('POST', `/api/fansubs/subtitles/${ep1[1]!.id}/original`, await tokenFor('Noor', false))).status).toBe(403);

    expect((await call('DELETE', `/api/subtitles/${ep1[0]!.id}`, owner)).status).toBe(204);
    await runTitle(owner);
    const again = (await listed(owner)).filter((s) => s.attachment.kind === 'episode' && s.attachment.episode === 1);
    expect(again.map((s) => s.source!.track)).toEqual([1]);

    expect((await call('POST', `/api/fansubs/titles/${encodeURIComponent(TITLE)}/undelete`, owner)).status).toBe(204);
    await runTitle(owner);
    expect((await listed(owner)).filter((s) => s.attachment.kind === 'episode' && s.attachment.episode === 1)).toHaveLength(2);
    // three whole runs, each polled to its end: more than the default 5 s when the machine is busy
  }, 20_000);

  it('hurries a title that already runs with 202, and answers 404 for a title the catalogue lacks', async () => {
    const owner = await tokenFor('Hana', true);
    let release!: () => void;
    hold = new Promise((r) => { release = r; });
    expect((await call('POST', `/api/fansubs/titles/${encodeURIComponent(TITLE)}/run`, owner)).status).toBe(202);
    const second = await call('POST', `/api/fansubs/titles/${encodeURIComponent(TITLE)}/run`, owner);
    expect(second.status).toBe(202);
    expect(await second.json()).toMatchObject({ titleId: TITLE, running: true });
    release();
    expect((await ended(owner)).episodes[`${SEASON}#1`]).toEqual({ status: 'attached' });
    expect((await call('POST', '/api/fansubs/titles/anilist%3A1/run', owner)).status).toBe(404);
  });

  it('keeps English when the languages are set, and refuses a bad list', async () => {
    const owner = await tokenFor('Hana', true);
    expect(await (await call('GET', '/api/fansubs/languages', owner)).json()).toEqual({ languages: ['eng'] });
    const put = await call('PUT', '/api/fansubs/languages', owner, { languages: ['spa'] });
    expect(put.status).toBe(200);
    expect(await put.json()).toEqual({ languages: ['eng', 'spa'] });
    expect(await (await call('GET', '/api/fansubs/languages', owner)).json()).toEqual({ languages: ['eng', 'spa'] });
    expect((await call('PUT', '/api/fansubs/languages', owner, { languages: [] })).status).toBe(400);
    expect((await call('PUT', '/api/fansubs/languages', owner, { languages: ['english'] })).status).toBe(400);
    expect((await call('PUT', '/api/fansubs/languages', owner, { languages: Array.from({ length: 21 }, () => 'spa') })).status).toBe(400);
  });

  it("lets a guest search, with SeaDex's ranks for the title named only while the gate is open", async () => {
    const guest = await tokenFor('Noor', false);
    const plain = await call('GET', '/api/fansubs/search?q=starfall', guest);
    expect(plain.status).toBe(200);
    expect(await plain.json()).toEqual([
      { id: 1, title: '[GroupA] Starfall Wanderer (BD 1080p)', date: 1_700_000_000, seadex: null },
      { id: 2, title: '[GroupB] Starfall Wanderer (WEB 1080p)', date: 1_600_000_000, seadex: null },
    ] satisfies ToshoSearchResult[]);
    const ranked = (await (await call('GET', `/api/fansubs/search?q=starfall&titleId=${encodeURIComponent(TITLE)}`, guest)).json()) as ToshoSearchResult[];
    expect(ranked.map((r) => r.seadex)).toEqual(['best', 'web']);
    expect((await call('GET', '/api/fansubs/search', guest)).status).toBe(400);
    // behind a closed gate a guest learns nothing of the catalogue: no ranks for a title, no file matched to an episode
    gate = 'owners';
    const closed = (await (await call('GET', `/api/fansubs/search?q=starfall&titleId=${encodeURIComponent(TITLE)}`, guest)).json()) as ToshoSearchResult[];
    expect(closed.map((r) => r.seadex)).toEqual([null, null]);
    expect(((await (await call('GET', `/api/fansubs/releases/1?discKey=${KEY}&playlistId=00000`, guest)).json()) as ToshoReleaseFiles).matchedFileId).toBeNull();
    const owner = await tokenFor('Hana', true);
    const asOwner = (await (await call('GET', `/api/fansubs/search?q=starfall&titleId=${encodeURIComponent(TITLE)}`, owner)).json()) as ToshoSearchResult[];
    expect(asOwner.map((r) => r.seadex)).toEqual(['best', 'web']);
    expect(((await (await call('GET', `/api/fansubs/releases/1?discKey=${KEY}&playlistId=00000`, owner)).json()) as ToshoReleaseFiles).matchedFileId).toBe(101);
  });

  it("gives a release's files with the file of the playing episode", async () => {
    const guest = await tokenFor('Noor', false);
    const res = await call('GET', `/api/fansubs/releases/1?discKey=${KEY}&playlistId=00000`, guest);
    expect(res.status).toBe(200);
    const body = (await res.json()) as ToshoReleaseFiles;
    expect(body.release).toEqual({ id: 1, title: '[GroupA] Starfall Wanderer (BD 1080p)', date: 1_700_000_000, seadex: null });
    expect(body.files.map((f) => [f.id, f.episode])).toEqual([[101, 1], [102, 2]]);
    expect(body.files[0]!.tracks).toEqual([
      { track: 0, language: 'eng', name: 'Full' }, { track: 1, language: 'eng', name: 'Signs' }, { track: 2, language: 'spa', name: 'Completo' },
    ]);
    expect(body.matchedFileId).toBe(101);
    expect(((await (await call('GET', `/api/fansubs/releases/1?discKey=${KEY}&playlistId=00001`, guest)).json()) as ToshoReleaseFiles).matchedFileId).toBe(102);
    expect(((await (await call('GET', '/api/fansubs/releases/1', guest)).json()) as ToshoReleaseFiles).matchedFileId).toBeNull();
    // a playlist that is no episode's own: the disc's play-all when it plays as many episodes as the disc holds
    const playAll = async (parts: string): Promise<number | null> =>
      ((await (await call('GET', `/api/fansubs/releases/1?discKey=${KEY}&playlistId=00099${parts}`, guest)).json()) as ToshoReleaseFiles).matchedFileId;
    expect(await playAll('')).toBeNull();
    expect(await playAll('&parts=2')).toBe(101);
    expect(await playAll('&parts=3')).toBeNull();
    expect(await playAll('&parts=x')).toBeNull();
    expect((await call('GET', '/api/fansubs/releases/99', guest)).status).toBe(404);
  });

  it.skipIf(!runFfmpegTests)("lines a guest's pick up with the episode and serves its file and fonts", async () => {
    const guest = await tokenFor('Noor', false);
    await call('GET', `/api/fansubs/releases/1?discKey=${KEY}&playlistId=00000`, guest);
    const res = await call('POST', '/api/fansubs/picks', guest, { fileId: 101, track: 0, discKey: KEY, playlistId: '00000' });
    expect(res.status).toBe(200);
    const pick = (await res.json()) as FansubPick;
    expect(pick).toMatchObject({
      pick: true, name: 'GroupA · Full', language: 'en', offsetMs: 0, fileName: '101-0.ass',
      attachment: { kind: 'chapter', discKey: KEY, playlistId: '00000', chapter: 0 },
      source: { kind: 'fansub', group: 'GroupA', toshoFileId: 101, track: 0, trackName: 'Full', linedUpOn: { discKey: KEY, playlistId: '00000' } },
    });
    expect(pick.id).toMatch(/^[0-9a-f]{16}$/);
    const a = pick.source.alignment;
    expect(a.kind).toBe('offset');
    if (a.kind === 'offset') expect(Math.abs(a.offsetMs + 800)).toBeLessThanOrEqual(20);

    const text = await (await call('GET', `/api/fansubs/picks/${pick.id}/file`, guest)).text();
    expect(text.length).toBe(pick.fileSize);
    const firstStart = /^Dialogue: 0,([^,]+),/m.exec(text)![1]!;
    expect(Math.abs(Number(firstStart.split(':')[2]) * 1000 - SPEECH_BURSTS[0]!.fromMs)).toBeLessThanOrEqual(20);
    expect(pick.fonts.map((f) => f.name)).toEqual(['Default.ttf']);
    const font = await call('GET', `/api/fansubs/picks/${pick.id}/fonts/Default.ttf`, guest);
    expect((await font.arrayBuffer()).byteLength).toBe(pick.fonts[0]!.size);
    expect((await call('GET', `/api/fansubs/picks/${pick.id}/fonts/Missing.ttf`, guest)).status).toBe(404);

    // the same pick again comes from what the NAS keeps
    const again = (await (await call('POST', '/api/fansubs/picks', guest, { fileId: 101, track: 0, discKey: KEY, playlistId: '00000' })).json()) as FansubPick;
    expect(again).toEqual(pick);
  }, 60_000);

  it('takes a pick for one part of a playlist as its own pick, and refuses a part that is none', async () => {
    const guest = await tokenFor('Noor', false);
    await call('GET', '/api/fansubs/releases/1', guest);
    const elsewhere = `f.${'9'.repeat(32)}`;
    const whole = { fileId: 101, track: 1, discKey: elsewhere, playlistId: '00007' };
    const first = (await (await call('POST', '/api/fansubs/picks', guest, whole)).json()) as FansubPick;
    const part = (await (await call('POST', '/api/fansubs/picks', guest, { ...whole, part: { fromMs: 1_440_000, toMs: 2_880_000 } })).json()) as FansubPick;
    expect(part.id).not.toBe(first.id);
    expect(part.source.linedUpOn).toEqual({ discKey: elsewhere, playlistId: '00007', fromMs: 1_440_000 });
    expect(first.source.linedUpOn).toEqual({ discKey: elsewhere, playlistId: '00007' });
    for (const bad of [{ fromMs: 0, toMs: 30_000 }, { fromMs: 5, toMs: 1.5 }, { fromMs: -1, toMs: 90_000 }, { toMs: 90_000 }, 'all']) {
      expect((await call('POST', '/api/fansubs/picks', guest, { ...whole, part: bad })).status).toBe(400);
    }
    expect((await call('GET', `/api/fansubs/picks/status?fileId=101&track=1&discKey=${elsewhere}&playlistId=00007&fromMs=1440000&toMs=2880000`, guest)).status).toBe(200);
    expect((await call('GET', `/api/fansubs/picks/status?fileId=101&track=1&discKey=${elsewhere}&playlistId=00007&fromMs=1440000`, guest)).status).toBe(400);
  });

  it('refuses the 21st pick a person starts in an hour, and a file it never listed', async () => {
    const guest = await tokenFor('Noor', false);
    const other = await tokenFor('Kai', false);
    await call('GET', '/api/fansubs/releases/1', guest);
    const elsewhere = 'd.0123456789abcdef';
    expect((await call('POST', '/api/fansubs/picks', guest, { fileId: 999, track: 0, discKey: elsewhere, playlistId: '00000' })).status).toBe(404);
    for (let i = 0; i < 20; i++) {
      const res = await call('POST', '/api/fansubs/picks', guest, { fileId: 101, track: 1, discKey: elsewhere, playlistId: String(i).padStart(5, '0') });
      expect(res.status).toBe(200);
    }
    const too = await call('POST', '/api/fansubs/picks', guest, { fileId: 101, track: 1, discKey: elsewhere, playlistId: '00500' });
    expect(too.status).toBe(429);
    expect(await too.json()).toEqual({ error: 'too-many' });
    // a pick the NAS already keeps isn't a new one
    expect((await call('POST', '/api/fansubs/picks', guest, { fileId: 101, track: 1, discKey: elsewhere, playlistId: '00003' })).status).toBe(200);
    expect((await call('POST', '/api/fansubs/picks', other, { fileId: 101, track: 1, discKey: elsewhere, playlistId: '00500' })).status).toBe(200);
  }, 60_000);
  const preview = (token: string, q: Record<string, string>): Promise<Response> => call('GET', `/api/fansubs/batches/preview?${new URLSearchParams(q)}`, token);
  const playing = { releaseId: '1', trackName: 'Full', discKey: KEY, playlistId: '00000' };
  const batchBody = { releaseId: 1, trackName: 'Full', discKey: KEY, playlistId: '00000' };

  it("counts the season's other episodes the release has the track for, and refuses a malformed ask", async () => {
    const owner = await tokenFor('Hana', true);
    const res = await preview(owner, playing);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ count: 1 });
    expect(await (await preview(owner, { ...playing, playlistId: '00001' })).json()).toEqual({ count: 1 });
    expect(await (await preview(owner, { ...playing, trackName: 'Commentary' })).json()).toEqual({ count: 0 });
    // a disc the catalogue doesn't hold has no season
    expect(await (await preview(owner, { ...playing, discKey: 'd.0123456789abcdef' })).json()).toEqual({ count: 0 });
    expect((await preview(owner, { ...playing, releaseId: '99' })).status).toBe(404);
    const { releaseId: _r, ...noRelease } = playing;
    expect((await preview(owner, noRelease)).status).toBe(400);
    const { trackName: _t, ...noTrack } = playing;
    expect((await preview(owner, noTrack)).status).toBe(400);
    expect((await preview(owner, { ...playing, playlistId: '1' })).status).toBe(400);
    expect((await preview(owner, { ...playing, discKey: 'nope' })).status).toBe(400);
    expect((await call('POST', '/api/fansubs/batches/preview', owner)).status).toBe(405);
  });

  it('gives a guest behind a closed gate no batches', async () => {
    const guest = await tokenFor('Noor', false);
    expect(await (await preview(guest, playing)).json()).toEqual({ count: 1 });
    gate = 'owners';
    expect(await (await preview(guest, playing)).json()).toEqual({ count: 0 });
    const refused = await call('POST', '/api/fansubs/batches', guest, batchBody);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: 'nothing-to-get' });
  });

  it("takes a pick's timing, says it does, and refuses a timing that is none", async () => {
    const guest = await tokenFor('Noor', false);
    const listed = (await (await call('GET', '/api/fansubs/releases/1', guest)).json()) as ToshoReleaseFiles;
    expect(listed.timings).toBe(true);
    const elsewhere = `f.${'8'.repeat(32)}`;
    const whole = { fileId: 101, track: 1, discKey: elsewhere, playlistId: '00007' };
    const own = (await (await call('POST', '/api/fansubs/picks', guest, { ...whole, timing: { kind: 'own', offsetMs: 400 } })).json()) as FansubPick;
    expect(own.source.alignment).toEqual({ kind: 'original' });
    expect(own.offsetMs).toBe(400);
    expect((await call('POST', '/api/fansubs/picks', guest, { ...whole, part: { fromMs: 1_440_000, toMs: 2_880_000 }, timing: { kind: 'line-up' } })).status).toBe(200);
    for (const bad of [{ kind: 'own' }, { kind: 'own', offsetMs: 1.5 }, { kind: 'own', offsetMs: 600_001 }, { kind: 'line-up', offsetMs: 0 }, { kind: 'soon' }, 'own', null]) {
      expect((await call('POST', '/api/fansubs/picks', guest, { ...whole, timing: bad })).status).toBe(400);
      expect((await call('POST', '/api/fansubs/batches', guest, { ...batchBody, timing: bad })).status).toBe(400);
    }
  });

  it('starts a batch, reads it only for its person, refuses a second, and stops it', async () => {
    const guest = await tokenFor('Noor', false);
    const other = await tokenFor('Kai', false);
    const started = await call('POST', '/api/fansubs/batches', guest, batchBody);
    expect(started.status).toBe(201);
    const batch = (await started.json()) as FansubBatch;
    expect(batch.state).toBe('running');
    expect(batch.items).toEqual([{ episode: 2, discKey: KEY, playlistId: '00001', status: expect.stringMatching(/^(queued|downloading)$/) }]);
    // a running batch previews as nothing more to get
    expect(await (await preview(guest, playing)).json()).toEqual({ count: 0 });

    const second = await call('POST', '/api/fansubs/batches', guest, batchBody);
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: 'batch-running', id: batch.id });

    const read = await call('GET', `/api/fansubs/batches/${batch.id}`, guest);
    expect(read.status).toBe(200);
    expect(((await read.json()) as FansubBatch).id).toBe(batch.id);
    expect((await call('GET', `/api/fansubs/batches/${batch.id}`, other)).status).toBe(404);
    expect((await call('DELETE', `/api/fansubs/batches/${batch.id}`, other)).status).toBe(404);
    expect((await call('GET', '/api/fansubs/batches/no-such-batch', guest)).status).toBe(404);
    expect((await call('POST', `/api/fansubs/batches/${batch.id}`, guest)).status).toBe(405);

    const stopped = await call('DELETE', `/api/fansubs/batches/${batch.id}`, guest);
    expect(stopped.status).toBe(200);
    expect(await stopped.json()).toEqual({ id: batch.id, state: 'stopped', items: [{ episode: 2, discKey: KEY, playlistId: '00001', status: 'failed', reason: 'stopped' }] });
    expect(((await (await call('GET', `/api/fansubs/batches/${batch.id}`, guest)).json()) as FansubBatch).state).toBe('stopped');
  });

  it('refuses a batch with no other episode, a malformed one, an unknown release, and one past the hourly limit', async () => {
    const guest = await tokenFor('Noor', false);
    const none = await call('POST', '/api/fansubs/batches', guest, { ...batchBody, trackName: 'Commentary' });
    expect(none.status).toBe(409);
    expect(await none.json()).toEqual({ error: 'nothing-to-get' });
    expect((await call('POST', '/api/fansubs/batches', guest, { ...batchBody, releaseId: 99 })).status).toBe(404);
    expect((await call('POST', '/api/fansubs/batches', guest, { ...batchBody, extra: 1 })).status).toBe(400);
    expect((await call('POST', '/api/fansubs/batches', guest, { ...batchBody, releaseId: '1' })).status).toBe(400);
    expect((await call('POST', '/api/fansubs/batches', guest, { ...batchBody, trackName: 'x'.repeat(257) })).status).toBe(400);
    expect((await call('PUT', '/api/fansubs/batches', guest, batchBody)).status).toBe(405);
    // each batch counts as one pick
    for (let i = 0; i < 20; i++) {
      const started = await call('POST', '/api/fansubs/batches', guest, batchBody);
      expect(started.status).toBe(201);
      expect((await call('DELETE', `/api/fansubs/batches/${((await started.json()) as FansubBatch).id}`, guest)).status).toBe(200);
    }
    const too = await call('POST', '/api/fansubs/batches', guest, batchBody);
    expect(too.status).toBe(429);
    expect(await too.json()).toEqual({ error: 'too-many' });
  });

  it("reads a pick's progress, and refuses a malformed ask", async () => {
    const guest = await tokenFor('Noor', false);
    const status = async (q: Record<string, string>): Promise<Response> => call('GET', `/api/fansubs/picks/status?${new URLSearchParams(q)}`, guest);
    const q = { fileId: '101', track: '0', discKey: KEY, playlistId: '00000' };
    const res = await status(q);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ stage: 'none' } satisfies FansubPickStatus);
    expect((await status({ ...q, fileId: 'x' })).status).toBe(400);
    expect((await status({ ...q, playlistId: '0' })).status).toBe(400);
    const { track: _t, ...noTrack } = q;
    expect((await status(noTrack)).status).toBe(400);
    expect((await call('POST', `/api/fansubs/picks/status?${new URLSearchParams(q)}`, guest)).status).toBe(405);
  });

  it.skipIf(!runFfmpegTests)("answers a kept pick's progress as ready", async () => {
    const guest = await tokenFor('Noor', false);
    await call('GET', `/api/fansubs/releases/1?discKey=${KEY}&playlistId=00000`, guest);
    const q = { fileId: '101', track: '0', discKey: KEY, playlistId: '00000' };
    expect((await call('POST', '/api/fansubs/picks', guest, { fileId: 101, track: 0, discKey: KEY, playlistId: '00000' })).status).toBe(200);
    expect(await (await call('GET', `/api/fansubs/picks/status?${new URLSearchParams(q)}`, guest)).json()).toEqual({ stage: 'ready' });
  }, 60_000);
});

describe('batchTargets', () => {
  const ep = (number: number, discId: string, playlistId: string): EpisodeRef => ({ number, name: null, runtimeMin: null, discId, playlistId });
  // episode 2 is on both discs; episode 4's file has only a Signs track
  const eps = [ep(1, 'a', '00000'), ep(2, 'b', '00001'), ep(2, 'a', '00002'), ep(3, 'b', '00003'), ep(4, 'b', '00004')];
  const seasonDetail: TitleDetail = { ...detail, seasons: [{ ...detail.seasons[0]!, episodes: eps }] };
  const cat = { titles: [summary], detail: (id: string) => (id === TITLE ? seasonDetail : null) } as unknown as Catalogue;
  const keys: Record<string, string> = { a: 'f.' + 'A'.repeat(32), b: 'f.' + 'B'.repeat(32) };
  const lookup = { discKey: (id: string) => keys[id] ?? null } as unknown as Parameters<typeof batchTargets>[1];
  const signsOnly = (id: number, name: string): ToshoRelease['files'][number] => ({ ...file(id, name), tracks: file(id, name).tracks.filter((t) => t.name === 'Signs') });
  const release = {
    ...TOSHO[0]!,
    files: [1, 2, 3].map((n) => file(100 + n, `[grp] Lantern Road - 0${n}.mkv`)).concat(signsOnly(104, '[grp] Lantern Road - 04.mkv')),
  };
  const targets = batchTargets(() => cat, lookup);

  it("targets each other episode on the playing disc's copy when it has one, with the named track", () => {
    expect(targets({ releaseId: 1, trackName: 'Full', discKey: keys.a!, playlistId: '00000' }, release)).toEqual({
      playing: 1,
      targets: [
        { episode: 1, discKey: keys.a, playlistId: '00000', fileId: 101, track: 0 },
        { episode: 2, discKey: keys.a, playlistId: '00002', fileId: 102, track: 0 },
        { episode: 3, discKey: keys.b, playlistId: '00003', fileId: 103, track: 0 },
      ],
    });
    expect(targets({ releaseId: 1, trackName: 'Signs', discKey: keys.b!, playlistId: '00003' }, release).targets.map((t) => [t.episode, t.playlistId]))
      .toEqual([[1, '00000'], [2, '00001'], [3, '00003'], [4, '00004']]);
  });

  it("finds an episode's file among the files with an ASS track, as the matched file does", () => {
    const pgs = { ...file(201, '[grp] Lantern Road - 01 [PGS].mkv'), tracks: file(201, '').tracks.map((t) => ({ ...t, format: 'PGS' })) };
    const twice = { ...release, files: [pgs, ...release.files] };
    expect(targets({ releaseId: 1, trackName: 'Full', discKey: keys.a!, playlistId: '00000' }, twice).targets[0])
      .toEqual({ episode: 1, discKey: keys.a, playlistId: '00000', fileId: 101, track: 0 });
  });

  it('has none for a disc the season does not hold', () => {
    expect(targets({ releaseId: 1, trackName: 'Full', discKey: 'f.' + 'C'.repeat(32), playlistId: '00000' }, release)).toEqual({ playing: 0, targets: [] });
  });
});
