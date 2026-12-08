// SPDX-License-Identifier: LGPL-3.0-or-later
import { isAbsolute } from 'node:path';
import { isMirror } from '../nas/mirror';
import { EpisodeInfoError, EpisodeInfoStore, type EpisodeInfo } from '../plan/episode-info';
import { EpisodeSpecError } from '../plan/episodes';
import { previewRemux, type RemuxPreview } from '../remux/preview';
import { RemuxNameError } from '../remux/release';
import { RemuxCutError } from '../remux/cut';
import { RemuxUnsupportedError } from '../remux/remux';
import { PmtError } from '../disc/pmt';
import { ProbeError } from '../disc/probe';
import { MissingSubtitleFilesError, NoAudioChosenError, RecordMismatchError } from '../subs/encode-record';
import { RecordError } from '../subs/record';
import { knownDisc } from './disc-routes';
import { httpError, json, type RouteTable } from './http';
import { releasesOf, showKeyOf } from './releases';

// The remux name preview and the release bases it remembers.

/** `/api/discs/<discKey>/playlists/<id>/remux-preview`, still percent-encoded. */
const PREVIEW_PATH = /^\/api\/discs\/([^/]+)\/playlists\/(\d{5})\/remux-preview$/;

/** The field of the query a refused name part was given in: the release base, the tail, or none for an extra's label. */
function fieldOf(e: RemuxNameError): { field: string } | Record<string, never> {
  return e.part === 'release' ? { field: 'base' } : e.part === 'tail' ? { field: 'tail' } : {};
}

/**
 * The remux name preview:
 *
 *   GET /api/discs/<discKey>/playlists/<id>/remux-preview?episodes=SPEC&base=B&tail=T&out=DIR
 *
 * answers `RemuxPreview & { rememberedBase }` (`previewRemux`): the folder and files the remux would write to `out`
 * (an absolute folder), with `rememberedBase` the base last remembered for the disc's show (`showKeyOf`), or null.
 * With `base` empty the names are made with the remembered base, and with none remembered the answer names nothing
 * yet: `folder` null and `files` empty. A NAS disc's mirror is read only as far as its clips are already here.
 *
 * Errors: 404 `disc-changed` for a disc key the app does not know; 400 `bad-request` (with `field` `out`) for no
 * absolute `out`; 400 `bad-episodes` for an episode list that does not fit the playlist; 400 `bad-release` for a name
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
      if (!isAbsolute(out)) return json(res, 400, { error: 'bad-request', message: 'The output folder must be an absolute path.', field: 'out' });
      let info: EpisodeInfo | null;
      try {
        info = await new EpisodeInfoStore(app.dataDir).read(disc.key, playlistId);
      } catch (e) {
        if (e instanceof EpisodeInfoError) return httpError(res, 500, 'info-unreadable', e.message);
        throw e;
      }
      const rememberedBase = await releasesOf(app).baseFor(showKeyOf(disc.key, info));
      const base = q.get('base') || rememberedBase;
      if (base === null) {
        const none: RemuxPreview = { folder: null, folderExists: false, files: [], unfilled: [] };
        return json(res, 200, { ...none, rememberedBase });
      }
      try {
        const preview = await previewRemux({
          discDir: disc.root,
          playlistId,
          episodes: q.get('episodes') ?? '',
          outDir: out,
          base,
          tail: q.get('tail') ?? '',
          dataDir: app.dataDir,
          headsOnly: await isMirror(disc.root),
        });
        json(res, 200, { ...preview, rememberedBase });
      } catch (e) {
        if (e instanceof EpisodeSpecError) return json(res, 400, { error: 'bad-episodes', message: e.message });
        if (e instanceof RemuxNameError) return json(res, 400, { error: 'bad-release', message: e.message, ...fieldOf(e) });
        if (e instanceof RemuxUnsupportedError) return json(res, 400, { error: 'remux-unsupported', message: e.message });
        if (e instanceof RemuxCutError) return json(res, 400, { error: 'remux-cut', message: e.message });
        if (e instanceof ProbeError || e instanceof PmtError) return json(res, 400, { error: 'clip-unreadable', message: e.message });
        if (e instanceof RecordMismatchError || e instanceof NoAudioChosenError || e instanceof MissingSubtitleFilesError || e instanceof RecordError) {
          return json(res, 400, { error: 'bad-record', message: e.message });
        }
        throw e;
      }
    },
  ],
];
