// SPDX-License-Identifier: LGPL-3.0-or-later
import { isAbsolute } from 'node:path';
import { isMirror } from '../nas/mirror';
import { EpisodeInfoError, EpisodeInfoStore, type EpisodeInfo } from '../plan/episode-info';
import { EpisodeSpecError } from '../plan/episodes';
import { previewRemux, type RemuxPreview } from '../remux/preview';
import { knownDisc } from './disc-routes';
import { httpError, json, type RouteTable } from './http';
import { baseForDisc, releasesOf } from './releases';
import { remuxRefusalOf } from './remux-refusals';
import { remuxSourcesOf, sourcesAnswer, type EpisodeSources } from './second-discs';

// The remux name preview and the release bases it remembers.

/** `/api/discs/<discKey>/playlists/<id>/remux-preview`, still percent-encoded. */
const PREVIEW_PATH = /^\/api\/discs\/([^/]+)\/playlists\/(\d{5})\/remux-preview$/;

/**
 * The remux name preview:
 *
 *   GET /api/discs/<discKey>/playlists/<id>/remux-preview?episodes=SPEC&base=B&tail=T&out=DIR[&second=0]
 *
 * answers `RemuxPreview & { rememberedBase, sources }` (`previewRemux`): the folder and files the remux would write to `out`
 * (an absolute folder), with `rememberedBase` the base last remembered for the disc's show, else for the disc (`baseForDisc`), or null.
 * `sources` gives each episode of the list the discs its English tracks could come from (`EpisodeSources`,
 * `remuxSourcesOf`), none for every episode with `second=0` (a profile without "Add a second release's tracks") or
 * an empty list; when an episode that is not an extra has one, the names carry `Dual-Audio.` as the run's will.
 * With `base` empty the names are made with the remembered base, and with none remembered the answer names nothing
 * yet: `folder` null and `files` empty. With `out` empty it names nothing either and only gives `rememberedBase`. A NAS disc's mirror is read only as far as its clips are already here.
 *
 * Errors: 404 `disc-changed` for a disc key the app does not know; 400 `bad-request` (with `field` `out`) for an
 * `out` that is not absolute; 400 `bad-episodes` for an episode list that does not fit the playlist; 400 `bad-release` for a name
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
      const out = q.get('out') ?? '';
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
        if (episodes !== '') {
          const found = await remuxSourcesOf(app, { discDir: disc.root, playlistId, episodeSpec: episodes, enabled: q.get('second') !== '0' });
          sources = await sourcesAnswer(app, found);
          dualAudio = found.some((e) => !e.extra && e.candidates.length > 0);
        }
        if (base === null || out === '') {
          const none: RemuxPreview = { folder: null, folderExists: false, files: [], unfilled: [] };
          return json(res, 200, { ...none, rememberedBase, sources });
        }
        const preview = await previewRemux({
          discDir: disc.root,
          playlistId,
          episodes,
          outDir: out,
          base,
          tail: q.get('tail') ?? '',
          dataDir: app.dataDir,
          headsOnly: await isMirror(disc.root),
          dualAudio,
        });
        json(res, 200, { ...preview, rememberedBase, sources });
      } catch (e) {
        if (e instanceof EpisodeSpecError) return json(res, 400, { error: 'bad-episodes', message: e.message });
        const refusal = remuxRefusalOf(e, { release: 'base', tail: 'tail' });
        if (refusal === null) throw e;
        json(res, 400, { error: refusal.code, message: refusal.message, ...(refusal.field === undefined ? {} : { field: refusal.field }) });
      }
    },
  ],
];
