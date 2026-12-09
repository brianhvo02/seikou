// SPDX-License-Identifier: LGPL-3.0-or-later
import { isAbsolute, relative, sep } from 'node:path';
import { NasError } from '../nas/client';
import { isMirror } from '../nas/mirror';
import { remuxToNasRefusal } from '../nas/remux-folder';
import { EpisodeInfoError, EpisodeInfoStore, type EpisodeInfo } from '../plan/episode-info';
import { EpisodeSpecError, parseEpisodeSpec } from '../plan/episodes';
import { loadPlaylist } from '../disc/playlist';
import { previewRemux, type RemuxPreview } from '../remux/preview';
import { nasReleaseFolders } from '../remux/release';
import { knownDisc } from './disc-routes';
import { httpError, json, type RouteTable } from './http';
import { baseForDisc, releasesOf } from './releases';
import { remuxRefusalOf } from './remux-refusals';
import { remuxSourcesOf, sourcesAnswer, type EpisodeSources } from './second-discs';

// The remux name preview and the release bases it remembers.

/** `/api/discs/<discKey>/playlists/<id>/remux-preview`, still percent-encoded. */
const PREVIEW_PATH = /^\/api\/discs\/([^/]+)\/playlists\/(\d{5})\/remux-preview$/;

/**
 * The `only` query's episodes, sorted, or undefined when it is missing or names every episode of `episodes`. Throws
 * `EpisodeSpecError` for anything but distinct numbers from 1 to the list's length.
 */
async function onlyOf(text: string | null, discDir: string, playlistId: string, episodes: string): Promise<number[] | undefined> {
  if (text === null || text === '') return undefined;
  const count = parseEpisodeSpec(episodes, (await loadPlaylist(discDir, playlistId)).chapters.length).length;
  const bad = (): EpisodeSpecError => new EpisodeSpecError(`only must list distinct episode numbers from 1 to ${count}, at least one.`);
  const seen = new Set<number>();
  for (const part of text.split(',')) {
    const n = /^\d+$/.test(part) ? Number(part) : NaN;
    if (!Number.isSafeInteger(n) || n < 1 || n > count || seen.has(n)) throw bad();
    seen.add(n);
  }
  return seen.size === count ? undefined : [...seen].sort((a, b) => a - b);
}

/**
 * The remux name preview:
 *
 *   GET /api/discs/<discKey>/playlists/<id>/remux-preview?episodes=SPEC&base=B&tail=T&out=DIR[&second=0][&only=N,…][&destination=nas]
 *
 * answers `RemuxPreview & { rememberedBase, sources }` (`previewRemux`): the folder and files the remux would write to `out`
 * (an absolute folder), with `rememberedBase` the base last remembered for the disc's show, else for the disc (`baseForDisc`), or null.
 * `sources` gives each episode of the list the discs its English tracks could come from (`EpisodeSources`,
 * `remuxSourcesOf`), none for every episode with `second=0` (a profile without "Add a second release's tracks") or
 * an empty list; when an episode that is not an extra has one, the names carry `Dual-Audio.` as the run's will.
 * `only` (1-based numbers in the list, as a job's `only`) previews a job queued for those episodes alone: `sources`
 * and `files` list them only, and `Dual-Audio.` follows their pairing alone, as the job's run will.
 * With `base` empty the names are made with the remembered base, and with none remembered the answer names nothing
 * yet: `folder` null and `files` empty. With `out` empty it names nothing either and only gives `rememberedBase`. A NAS disc's mirror is read only as far as its clips are already here.
 *
 * With `destination=nas` the names are made against the paired NAS's remux folder (`nasReleaseFolders`) and `out` is
 * ignored: `folder` is the release folder's name and each file's `path` is `<folder>/<file>`, both inside the remux
 * folder, with `exists` saying the NAS has that file already. A NAS that can't take a remux is 409 `nas-remux-off`
 * with the reason (`remuxToNasRefusal`).
 *
 * Errors: 404 `disc-changed` for a disc key the app does not know; 400 `bad-request` (with `field` `out`) for an
 * `out` that is not absolute; 400 `bad-episodes` for an episode list that does not fit the playlist, or an `only` that is not distinct numbers in it; 400 `bad-release` for a name
 * part `checkReleasePart` refuses (with `field` `base` or `tail`) or another naming refusal, such as an episode with no
 * number (no field); 400 `remux-unsupported` for a stream the remux does not copy; 400 `remux-cut` for an episode
 * that does not start on a key frame; 400 `clip-unreadable` for a clip whose streams the bytes read do not describe
 * (no first PTS or PMT where the run would find them); 400 `bad-record` when the saved
 * subtitle record does not fit the episodes or cannot be read; 500 `info-unreadable` for an unreadable Episodes-page
 * file.
 */
export const releaseRoutes: RouteTable = [
  [
    'GET',
    PREVIEW_PATH,
    async (req, res, match, app) => {
      const disc = await knownDisc(app, res, match[1]!);
      if (!disc) return;
      const playlistId = match[2]!;
      const q = new URL(req.url ?? '/', 'http://localhost').searchParams;
      const toNas = q.get('destination') === 'nas';
      const out = toNas ? '' : (q.get('out') ?? '');
      if (out !== '' && !isAbsolute(out)) return json(res, 400, { error: 'bad-request', message: 'The output folder must be an absolute path.', field: 'out' });
      let info: EpisodeInfo | null;
      try {
        info = await new EpisodeInfoStore(app.dataDir).read(disc.key, playlistId);
      } catch (e) {
        if (e instanceof EpisodeInfoError) return httpError(res, 500, 'info-unreadable', e.message);
        throw e;
      }
      const rememberedBase = await baseForDisc(releasesOf(app), disc.key, info);
      const base = q.get('base') || rememberedBase;
      const episodes = q.get('episodes') ?? '';
      try {
        let sources: EpisodeSources[] = [];
        let dualAudio = false;
        const only = episodes === '' ? undefined : await onlyOf(q.get('only'), disc.root, playlistId, episodes);
        if (episodes !== '') {
          const found = await remuxSourcesOf(app, { discDir: disc.root, playlistId, episodeSpec: episodes, only, enabled: q.get('second') !== '0' });
          sources = await sourcesAnswer(app, found);
          dualAudio = found.some((e) => !e.extra && e.candidates.length > 0);
        }
        if (base === null || (out === '' && !toNas)) {
          const none: RemuxPreview = { folder: null, folderExists: false, files: [], unfilled: [] };
          return json(res, 200, { ...none, rememberedBase, sources });
        }
        if (toNas) {
          const refusal = await remuxToNasRefusal(app.nas.client);
          if (refusal !== null) return httpError(res, 409, 'nas-remux-off', refusal);
        }
        // the NAS's names are made below a root of their own and answered from inside its remux folder
        const root = toNas ? sep : out;
        const inside = (path: string): string => (toNas ? relative(root, path).split(sep).join('/') : path);
        const named = await previewRemux({
          discDir: disc.root,
          playlistId,
          episodes,
          outDir: root,
          ...(toNas && app.nas.client !== null ? { folders: nasReleaseFolders(app.nas.client) } : {}),
          base,
          tail: q.get('tail') ?? '',
          dataDir: app.dataDir,
          headsOnly: await isMirror(disc.root),
          dualAudio,
        });
        const preview = { ...named, folder: named.folder === null ? null : inside(named.folder), files: named.files.map((file) => ({ ...file, path: inside(file.path) })) };
        const files = only === undefined ? preview.files : preview.files.filter((file) => only.includes(file.episode));
        json(res, 200, { ...preview, files, rememberedBase, sources });
      } catch (e) {
        if (e instanceof EpisodeSpecError) return json(res, 400, { error: 'bad-episodes', message: e.message });
        if (toNas && e instanceof NasError) return httpError(res, 409, 'nas-remux-off', `The NAS can't be asked about its remux folder now: ${e.message}`);
        const refusal = remuxRefusalOf(e, { release: 'base', tail: 'tail' });
        if (refusal === null) throw e;
        json(res, 400, { error: refusal.code, message: refusal.message, ...(refusal.field === undefined ? {} : { field: refusal.field }) });
      }
    },
  ],
];
