// SPDX-License-Identifier: LGPL-3.0-or-later
import type { ServerResponse } from 'node:http';
import { nasTitleId, sameTitle, type EncodeTitle } from '@seikou/nas/encode-title';
import { readBody } from '../../../server/src/http';
import { loadPlaylist } from '../disc/playlist';
import { errorOfBody, NasError, type NasClient } from '../nas/client';
import type { AnilistPlace, NasTitles } from '../nas/nas-titles';
import { EpisodeInfoError, EpisodeInfoStore, hasChapterNames, keptFields, migrateRecordChapters, parseEpisodeInfo, titlesSignature, type EpisodeInfo } from '../plan/episode-info';
import { DiscLabelStore, RELEASE_LABEL } from '../plan/disc-label';
import { EpisodeSpecError, parseEpisodeSpec, sameEpisodeList } from '../plan/episodes';
import { RecordError, RecordStore, withoutChapterNames } from '../subs/record';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { knownDisc } from './disc-routes';
import { httpError, json, type AppContext, type RouteTable } from './http';
import { queuedLookup } from './nas-routes';
import { nasTitlesOf } from './nas-title-routes';

/** Largest body accepted: 999 names of 100 characters and 999 AniList entries fit well under it. */
const MAX_INFO_BYTES = 64 * 1024;

/**
 * Moves the chapter names an older encoder saved in the subtitle record of a disc's playlist into its episode info,
 * once: names the info already has win (`migrateRecordChapters`), the info is written only when something moves, and
 * the record is then saved again with every episode's `chapters` emptied (its `savedAt` kept), so the migration never
 * runs twice and a name the user removes since stays removed. Both the info and the record routes call it before they
 * answer, so whichever the page asks first migrates. A record or info file that cannot be read is left as it is; a
 * record whose names are all empty or `Chapter <n>` is only emptied, without reading the playlist. It runs under the
 * info's lock (`EpisodeInfoStore.locked`), as every other write of the info does.
 */
export async function migrateChapterNames(dataDir: string, discDir: string, discKey: string, playlistId: string): Promise<void> {
  const store = new EpisodeInfoStore(dataDir);
  try {
    // under the info's lock, so a save of the info (the PUT, the check) never lands between this read and write
    await store.locked(discKey, playlistId, async () => {
      const records = new RecordStore(dataDir);
      let record;
      try {
        record = await records.read(discKey, playlistId);
      } catch (e) {
        if (e instanceof RecordError) return;
        throw e;
      }
      if (record === null || !record.episodes.some((e) => e.metadata.chapters.length > 0)) return;
      if (hasChapterNames(record)) {
        const info = await store.read(discKey, playlistId); // unreadable: keep the names in the record until it can be read
        const chapterCount = (await loadPlaylist(discDir, playlistId)).chapters.length;
        const moved = migrateRecordChapters(info, record, record.episodeSpec, chapterCount);
        if (moved !== null) await store.save(discKey, playlistId, moved);
      }
      await records.write(withoutChapterNames(record));
    });
  } catch (e) {
    if (!(e instanceof EpisodeInfoError)) throw e;
  }
}

/** `/api/discs/<discKey>/playlists/<id>/info`, still percent-encoded. */
const INFO_PATH = /^\/api\/discs\/([^/]+)\/playlists\/([^/]+)\/info$/;
const PREFILL_PATH = /^\/api\/discs\/([^/]+)\/playlists\/([^/]+)\/nas-prefill$/;
const CHECK_PATH = /^\/api\/discs\/([^/]+)\/playlists\/([^/]+)\/check$/;
/** `/api/discs/<discKey>/label`, still percent-encoded. */
const LABEL_PATH = /^\/api\/discs\/([^/]+)\/label$/;
/** Largest label body accepted. */
const MAX_LABEL_BYTES = 1024;
/** Largest check body accepted. */
const MAX_CHECK_BYTES = 4 * 1024;

/**
 * The episode list that cuts `chapters` chapters into `episodes` equal groups of consecutive chapters
 * (`1-2,3-4,5-6,7-8`), or null when they do not divide evenly (or there are no episodes or no chapters).
 */
export function evenSpec(episodes: number, chapters: number): string | null {
  if (!Number.isInteger(episodes) || episodes < 1 || chapters < episodes || chapters % episodes !== 0) return null;
  const size = chapters / episodes;
  return Array.from({ length: episodes }, (_, i) => `${i * size + 1}-${(i + 1) * size}`).join(',');
}

/** The playlist id of the path, or null after answering 400 `bad-request` for one that is not five digits. */
function playlistOf(res: ServerResponse, captured: string): string | null {
  let id = '';
  try {
    id = decodeURIComponent(captured);
  } catch {
    // not valid percent-encoding: not a playlist id either
  }
  if (/^\d{5}$/.test(id)) return id;
  httpError(res, 400, 'bad-request', 'A playlist id is five digits.');
  return null;
}

/**
 * The episode info of a library disc's playlist: its chapter names and each episode's title, kept by
 * `EpisodeInfoStore`.
 *
 *   GET /api/discs/<discKey>/playlists/<id>/info   `{ info }`, null when nothing was saved
 *   PUT /api/discs/<discKey>/playlists/<id>/info   body `{ chapterNames, titles, extras?, groups? }`; `{ info }` as
 *                                                  stored, `savedAt` set; the mark, extras and groups left out stay
 *
 * Before answering, GET moves an older record's chapter names into the info (`migrateChapterNames`).
 *
 * Errors: 404 `disc-changed` for a disc key no session or library holds, 400 `bad-request` for a playlist id that is
 * not five digits, 400 `bad-info` (with `message`) for a body that is not valid info, 413 `too-large` over 64 KiB
 * (with `Connection: close`), 500 `info-unreadable` for a saved file that cannot be read (a PUT replaces it).
 */
export const episodeInfoRoutes: RouteTable = [
  [
    'GET',
    INFO_PATH,
    async (_req, res, match, app) => {
      const disc = await knownDisc(app, res, match[1]!);
      if (!disc) return;
      const playlistId = playlistOf(res, match[2]!);
      if (playlistId === null) return;
      await migrateChapterNames(app.dataDir, disc.root, disc.key, playlistId);
      try {
        json(res, 200, { info: await new EpisodeInfoStore(app.dataDir).read(disc.key, playlistId) });
      } catch (e) {
        if (!(e instanceof EpisodeInfoError)) throw e;
        httpError(res, 500, 'info-unreadable', e.message);
      }
    },
  ],
  [
    'PUT',
    INFO_PATH,
    async (req, res, match, app) => {
      const disc = await knownDisc(app, res, match[1]!);
      if (!disc) return;
      const playlistId = playlistOf(res, match[2]!);
      if (playlistId === null) return;
      const bytes = await readBody(req, MAX_INFO_BYTES);
      if (bytes === null) {
        res.setHeader('Connection', 'close');
        return httpError(res, 413, 'too-large', 'That is too much to save.');
      }
      let parsed;
      try {
        let raw: unknown;
        try {
          raw = JSON.parse(bytes.toString('utf8'));
        } catch {
          throw new EpisodeInfoError('bad-info', '$: the body is not valid JSON');
        }
        parsed = parseEpisodeInfo(raw);
      } catch (e) {
        if (!(e instanceof EpisodeInfoError)) throw e;
        return httpError(res, 400, 'bad-info', e.message);
      }
      const store = new EpisodeInfoStore(app.dataDir);
      const stored = await store.locked(disc.key, playlistId, async () => {
        // what the page leaves out of the body stays as saved: a mark (it holds only while the titles are as it saw them), the extra labels, the episode groups and the second-disc choices
        let kept: Pick<EpisodeInfo, 'checked' | 'extras' | 'groups' | 'secondChoices'> = {};
        if (parsed.checked === undefined || parsed.extras === undefined || parsed.groups === undefined || parsed.secondChoices === undefined) {
          try {
            const old = await store.read(disc.key, playlistId);
            kept = { checked: old?.checked, extras: old?.extras, groups: old?.groups, secondChoices: old?.secondChoices };
          } catch (e) {
            if (!(e instanceof EpisodeInfoError)) throw e;
          }
        }
        const checked = parsed.checked ?? kept.checked;
        const extras = parsed.extras ?? kept.extras;
        const groups = parsed.groups ?? kept.groups;
        const secondChoices = parsed.secondChoices ?? kept.secondChoices;
        return store.save(disc.key, playlistId, {
          ...parsed,
          ...(checked === undefined ? {} : { checked }),
          ...(extras === undefined ? {} : { extras }),
          ...(groups === undefined ? {} : { groups }),
          ...(secondChoices === undefined ? {} : { secondChoices }),
        });
      });
      json(res, 200, { info: stored });
    },
  ],
  [
    'GET',
    PREFILL_PATH,
    async (_req, res, match, app) => {
      const disc = await knownDisc(app, res, match[1]!);
      if (!disc) return;
      const playlistId = playlistOf(res, match[2]!);
      if (playlistId === null) return;
      const none = { episodes: [], title: null, episodeSpec: null };
      const client = app.nas.client;
      if (client === null) return json(res, 200, none);
      try {
        const found = await nasTitlesOf(app).discMatch(client, disc.key);
        const episodes = (found?.episodes ?? []).filter((e) => e.playlistId === playlistId).map((e) => ({ number: e.number, name: e.name }));
        if (found === null || episodes.length === 0) return json(res, 200, { ...none, title: found?.title ?? null });
        let chapters = 0;
        try {
          chapters = (await loadPlaylist(disc.root, playlistId)).chapters.length;
        } catch {
          // no grouping without the playlist
        }
        json(res, 200, { episodes, title: found.title, episodeSpec: evenSpec(episodes.length, chapters) });
      } catch (e) {
        if (!(e instanceof NasError)) throw e;
        json(res, 200, none); // a best-effort suggestion: the page goes without it
      }
    },
  ],
  [
    'POST',
    CHECK_PATH,
    async (req, res, match, app) => {
      const disc = await knownDisc(app, res, match[1]!);
      if (!disc) return;
      const playlistId = playlistOf(res, match[2]!);
      if (playlistId === null) return;
      const bytes = await readBody(req, MAX_CHECK_BYTES);
      if (bytes === null) {
        res.setHeader('Connection', 'close');
        return httpError(res, 413, 'too-large', 'That is too much.');
      }
      let episodeSpec: unknown;
      try {
        episodeSpec = (JSON.parse(bytes.toString('utf8')) as { episodeSpec?: unknown }).episodeSpec;
      } catch {
        episodeSpec = undefined;
      }
      if (typeof episodeSpec !== 'string') return httpError(res, 400, 'bad-request', 'Send { episodeSpec }.');
      let chapters: number;
      try {
        chapters = (await loadPlaylist(disc.root, playlistId)).chapters.length;
      } catch {
        return httpError(res, 404, 'not-found', 'The disc has no such playlist.');
      }
      let firsts: number[];
      try {
        firsts = parseEpisodeSpec(episodeSpec, chapters).map((s) => s.from);
      } catch (e) {
        if (!(e instanceof EpisodeSpecError)) throw e;
        return httpError(res, 400, 'bad-request', e.message);
      }
      // a subtitle record made for other episodes would not match what is checked
      try {
        const record = await new RecordStore(app.dataDir).read(disc.key, playlistId);
        if (record !== null && !sameEpisodeList(record.episodeSpec, episodeSpec, chapters)) {
          return httpError(res, 409, 'record-mismatch', `The saved subtitles were made for episodes grouped as ${record.episodeSpec}. Group them that way, or line up the subtitles again.`);
        }
      } catch (e) {
        if (!(e instanceof RecordError)) throw e;
      }
      const store = new EpisodeInfoStore(app.dataDir);
      const done = await store.locked(disc.key, playlistId, async () => {
        const saved = await store.read(disc.key, playlistId);
        // an extra is not filed, so it needs no title; at least one episode must be left to file
        const filed = firsts.filter((n) => saved?.extras?.[String(n)] === undefined);
        if (filed.length === 0) return 'only-extras' as const;
        const titles = filed.map((n) => saved?.titles[String(n)]);
        if (saved === null || titles.some((t) => t === undefined)) return null;
        const { chapterNames, titles: all } = saved;
        const info = await store.save(disc.key, playlistId, {
          chapterNames,
          titles: all,
          ...keptFields(saved),
          checked: { episodeSpec, signature: titlesSignature(all), at: new Date().toISOString() },
        });
        return { info, titles: titles.map((t) => t!.title) };
      }).catch((e: unknown) => {
        if (e instanceof EpisodeInfoError) return e;
        throw e;
      });
      if (done instanceof EpisodeInfoError) return httpError(res, 500, 'info-unreadable', done.message);
      if (done === 'only-extras') return httpError(res, 409, 'needs-title', "Mark checked needs at least one episode; extras aren't filed.");
      if (done === null) return httpError(res, 409, 'needs-title', 'Every episode needs a title and a number before the disc can be checked.');
      // the disc's other playlists with saved titles count too: all of them must be under one show
      const others = await otherTitles(app.dataDir, disc.key, playlistId);
      json(res, 200, { info: done.info, ...(await fileOnNas(app, disc.key, [...done.titles, ...others])) });
    },
  ],
];

/**
 * A disc's release label (`DiscLabelStore`), kept in the app's data folder by disc key, for a disc of this computer
 * or of the NAS alike:
 *
 *   GET /api/discs/<discKey>/label   `{ label }`, null when it has none
 *   PUT /api/discs/<discKey>/label   body `{ label }` (1 to 8 letters or digits, or null to remove it); `{ label }`
 *
 * Errors: 404 `disc-changed` for a disc key no session or library holds, 400 `bad-info` with `field: 'label'` for a
 * body without a valid label, 413 `too-large` over 1 KiB, 500 `info-unreadable` for a saved label that cannot be read
 * (a PUT replaces it).
 */
export const discLabelRoutes: RouteTable = [
  [
    'GET',
    LABEL_PATH,
    async (_req, res, match, app) => {
      const disc = await knownDisc(app, res, match[1]!);
      if (!disc) return;
      try {
        json(res, 200, { label: await new DiscLabelStore(app.dataDir).read(disc.key) });
      } catch (e) {
        if (!(e instanceof EpisodeInfoError)) throw e;
        httpError(res, 500, 'info-unreadable', e.message);
      }
    },
  ],
  [
    'PUT',
    LABEL_PATH,
    async (req, res, match, app) => {
      const disc = await knownDisc(app, res, match[1]!);
      if (!disc) return;
      const bytes = await readBody(req, MAX_LABEL_BYTES);
      if (bytes === null) {
        res.setHeader('Connection', 'close');
        return httpError(res, 413, 'too-large', 'That is too much to save.');
      }
      let label: unknown;
      try {
        label = (JSON.parse(bytes.toString('utf8')) as { label?: unknown } | null)?.label;
      } catch {
        label = undefined;
      }
      if (label !== null && (typeof label !== 'string' || !RELEASE_LABEL.test(label))) {
        return json(res, 400, { error: 'bad-info', message: 'A release label is 1 to 8 letters or digits.', field: 'label' });
      }
      await new DiscLabelStore(app.dataDir).save(disc.key, label);
      json(res, 200, { label });
    },
  ],
];

/** The titles saved for the disc's playlists other than `playlistId`, leaving out extras' (they are not filed); a file that cannot be read counts for none. */
async function otherTitles(dataDir: string, key: string, playlistId: string): Promise<EncodeTitle[]> {
  let names: string[];
  try {
    names = await readdir(join(dataDir, 'chapters', key));
  } catch {
    return [];
  }
  const store = new EpisodeInfoStore(dataDir);
  const out: EncodeTitle[] = [];
  for (const n of names) {
    const m = /^(\d{5})\.json$/.exec(n);
    if (!m || m[1] === playlistId) continue;
    try {
      const info = await store.read(key, m[1]);
      for (const [first, t] of Object.entries(info?.titles ?? {})) if (info?.extras?.[first] === undefined) out.push(t.title);
    } catch (e) {
      if (!(e instanceof EpisodeInfoError)) throw e;
    }
  }
  return out;
}

/** What the check did to the NAS's library; a failure's `message` is a whole sentence. */
type NasChoiceAnswer = { nasChoice: 'saved' | 'unchanged' | 'mixed' } | { nasChoice: 'failed'; message: string };

/** The failure for an AniList entry the NAS's catalogue doesn't hold, so whether it is a series' season can't be told. */
const UNKNOWN_ANILIST = "The NAS doesn't know this AniList entry yet, so it was left as it is. File it with “File differently…” in Seikou instead.";
/** The failure for an AniList entry the NAS can't number (409 `no-season`) and its catalogue doesn't hold either. */
const NO_SEASON = "The NAS can't tell which season of its show this AniList entry is, so it was left as it is. File it with “File differently…” in Seikou instead.";

/**
 * Where the NAS files a disc under AniList entry `anilistId`, from its `admin/anilist-place` (through the lookup line,
 * so it never overlaps the title picker's lookups): a TV entry as its series and season, held on the NAS or not, any
 * other as itself with no season. `unknown` when the NAS says AniList doesn't know the entry. A NAS from before the
 * route (a 404 that isn't `not-found`) and an entry the NAS can't number (409 `no-season`) are looked for in the NAS's
 * catalogue instead (`NasTitles.anilistPlace`); when it holds the entry nowhere, the answer is `unknown`, or
 * `no-season` after a 409. Rejects with `NasError` otherwise.
 */
async function anilistPlaceOn(client: NasClient, nas: NasTitles, anilistId: number): Promise<AnilistPlace | 'unknown' | 'no-season'> {
  try {
    const place = await queuedLookup<unknown>(client, `admin/anilist-place/${anilistId}`);
    const p = place as Partial<Record<keyof AnilistPlace, unknown>> | null;
    const season = p?.season;
    if (typeof p?.titleId !== 'string' || !(season === null || (Number.isSafeInteger(season) && (season as number) >= 1))) {
      throw new NasError('http', null, 'The NAS gave an answer the encoder cannot read for where the AniList entry goes.');
    }
    return { titleId: p.titleId, season: season as number | null };
  } catch (e) {
    if (!(e instanceof NasError)) throw e;
    if (e.status === 404 && e.error === 'not-found') return 'unknown';
    const noSeason = e.status === 409 && e.error === 'no-season';
    if ((e.status === 404 && e.code === 'http') || noSeason) return (await nas.anilistPlace(client, anilistId)) ?? (noSeason ? 'no-season' : 'unknown');
    throw e;
  }
}

/**
 * The one place the encoder writes the NAS's library: when every episode of a checked playlist is under one title and
 * the NAS files the disc under another (or in Unsorted), the owner's choice for the disc is set to that title. An
 * AniList entry that is a season of a series is chosen as the series with that season's number (a series without a
 * season is Unsorted on the NAS), as the NAS's `admin/anilist-place` says, whether or not the NAS holds a disc of that
 * season; one AniList doesn't know is left alone (`failed`). The choice names no
 * disc number (the old slot's number doesn't apply where the disc goes). The NAS's answer decides; the details of the titles involved are
 * read again so the Library shows the change. A disc the NAS does not hold, an unpaired app and episodes of two shows
 * change nothing.
 */
async function fileOnNas(app: AppContext, key: string, titles: readonly EncodeTitle[]): Promise<NasChoiceAnswer> {
  const client = app.nas.client;
  if (client === null) return { nasChoice: 'unchanged' };
  const title = titles[0]!;
  if (titles.some((t) => !sameTitle(t, title))) return { nasChoice: 'mixed' };
  const nas = nasTitlesOf(app);
  try {
    const found = await nas.discMatch(client, key, { fresh: true });
    if (found === null || (found.title !== null && sameTitle(found.title, title))) return { nasChoice: 'unchanged' };
    let target: { titleId: string; season: number | null } = { titleId: nasTitleId(title), season: title.source === 'tmdb-tv' || title.source === 'own' ? title.season : null };
    if (title.source === 'anilist') {
      const place = await anilistPlaceOn(client, nas, title.anilistId);
      if (place === 'unknown') return { nasChoice: 'failed', message: UNKNOWN_ANILIST };
      if (place === 'no-season') return { nasChoice: 'failed', message: NO_SEASON };
      target = place;
    }
    const refresh = (): Promise<void> => nas.refreshAfterChoice(client, [...new Set([found.titleId, target.titleId].filter((t): t is string => t !== null))]);
    // every copy of the disc the NAS holds gets the choice; one refusal fails the whole
    for (const discId of found.discIds) {
      const res = await client.request(`admin/discs/${encodeURIComponent(discId)}/choice`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ choice: { kind: 'title', titleId: target.titleId, season: target.season, disc: null } }),
      });
      if (!res.ok) {
        const why = await errorOfBody(res);
        await refresh();
        return { nasChoice: 'failed', message: `The NAS refused the change: ${why ?? `it answered ${res.status}`}.` };
      }
      await res.body?.cancel();
    }
    await refresh();
    return { nasChoice: 'saved' };
  } catch (e) {
    if (e instanceof NasError) return { nasChoice: 'failed', message: `The NAS couldn't be told: ${e.message}` };
    throw e;
  }
}
