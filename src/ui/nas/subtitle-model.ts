import type { DiscManifest, DiscSlot, EncodeDetail, EpisodeRef, SeasonDetail, StoredSubtitle, SubtitleCreate, SubtitleFor, SubtitlePatch } from '@seikou/nas/nas-api';
import { mkvTrackFileName } from '@seikou/engine/subs/mkv-extract';
import { Timeline, type Chapter } from '@seikou/engine/nav/timeline';
import { mainPlaylistId, manifestPlaylistIds, playlistOf } from './library-model';
import { NasHttpError, type NasClient } from './nas-client';
import { releaseGroup, releaseLanguage, type ReleaseRow } from './release-model';
import { discHeading } from './title-model';
import { hasEditions } from './edition-model';

/**
 * Stored subtitles, pure: the checks an upload must pass before it is sent, which stored subtitles belong to a
 * playlist, a season or an encoded episode, where in the playlist each starts, offsets and languages as typed, and
 * the places an owner can attach an upload to.
 */

/** The server's limits (`server/src/subtitle-store.ts`), shown here so a pick is refused before it uploads. */
export const SUBTITLE_LIMIT_BYTES = 5 * 1024 * 1024;
/** The most the fonts of one upload may total. */
export const FONTS_LIMIT_BYTES = 50 * 1024 * 1024;

/** The languages the upload form offers; any other BCP 47 tag may be typed. */
export const LANGUAGES: readonly { readonly code: string; readonly label: string }[] = [
  { code: 'en', label: 'English' },
  { code: 'ja', label: 'Japanese' },
  { code: 'zh-Hans', label: 'Chinese (Simplified)' },
  { code: 'zh-Hant', label: 'Chinese (Traditional)' },
  { code: 'ko', label: 'Korean' },
  { code: 'fr', label: 'French' },
  { code: 'de', label: 'German' },
  { code: 'es', label: 'Spanish' },
  { code: 'it', label: 'Italian' },
  { code: 'pt', label: 'Portuguese' },
  { code: 'ru', label: 'Russian' },
];

const SUBTITLE_EXT = /\.(?:srt|ass|ssa)$/i;
const FONT_EXT = /\.(?:ttf|otf|ttc|woff)$/i;
const WOFF2_EXT = /\.woff2$/i;

/** One subtitle file with its fonts, or why the pick can't be uploaded. */
export function validateUpload(files: readonly File[]): { subtitle: File; fonts: File[] } | { error: string } {
  const subtitles = files.filter((f) => SUBTITLE_EXT.test(f.name));
  const fonts = files.filter((f) => FONT_EXT.test(f.name));
  const woff2 = files.find((f) => WOFF2_EXT.test(f.name));
  if (woff2) return { error: `${woff2.name} is a WOFF2 font, which subtitles can't use. Convert it to TTF or OTF.` };
  const other = files.find((f) => !SUBTITLE_EXT.test(f.name) && !FONT_EXT.test(f.name));
  if (other) return { error: `${other.name} is neither a subtitle file nor a font.` };
  if (subtitles.length === 0) return { error: 'Pick a subtitle file (SRT, ASS or SSA).' };
  if (subtitles.length > 1) return { error: 'Pick one subtitle file (SRT or ASS) at a time.' };
  const subtitle = subtitles[0];
  if (subtitle.size === 0) return { error: `${subtitle.name} is empty.` };
  if (subtitle.size > SUBTITLE_LIMIT_BYTES) return { error: `${subtitle.name} is over 5 MB.` };
  if (fonts.reduce((n, f) => n + f.size, 0) > FONTS_LIMIT_BYTES) return { error: 'The fonts are over 50 MB together.' };
  return { subtitle, fonts };
}

/** Episode number to the languages stored for it in a season, sorted and without repeats. */
export function tagsByEpisode(subs: readonly StoredSubtitle[], seasonId: string): Map<number, string[]> {
  const sets = new Map<number, Set<string>>();
  for (const s of subs) {
    if (s.attachment.kind !== 'episode' || s.attachment.seasonId !== seasonId) continue;
    const set = sets.get(s.attachment.episode) ?? new Set<string>();
    set.add(s.language);
    sets.set(s.attachment.episode, set);
  }
  return new Map([...sets].map(([episode, set]) => [episode, [...set].sort()]));
}

/** How long the player waits for the NAS's list of a disc's stored subtitles. */
export const STORED_LIST_TIMEOUT_MS = 3000;

/** The subtitles stored for one playlist of a disc. */
export function forPlaylist(subs: readonly StoredSubtitle[], discKey: string, playlistId: string): StoredSubtitle[] {
  return subs.filter((s) => s.attachment.discKey === discKey && s.attachment.playlistId === playlistId);
}

/**
 * The stored subtitles that go with one picked on a playlist of several episodes: those of the same playlist, language,
 * name and uploader attached to its other chapters (one for each episode, each starting at its chapter), or, for an
 * episode that is one part of a play-all, those of the playlist's other episodes; with the picked one, in playing
 * order. The picked one alone when it is a whole playlist's episode or nothing goes with it.
 */
export function storedSet(subs: readonly StoredSubtitle[], s: StoredSubtitle): StoredSubtitle[] {
  /** Where on the playlist a subtitle sits, among those of its kind: its chapter, or its part's start; null for a whole playlist's. */
  const slot = (x: StoredSubtitle): number | null => (x.attachment.kind === 'chapter' ? x.attachment.chapter : (x.attachment.startMs ?? null));
  const own = slot(s);
  if (own === null || s.pick === true) return [s];
  const bySlot = new Map<number, StoredSubtitle>([[own, s]]);
  // one file name once: the text set holds a name once
  const names = new Set([s.fileName]);
  for (const x of subs) {
    const at = slot(x);
    if (x.attachment.kind !== s.attachment.kind || at === null || x.pick === true || bySlot.has(at) || names.has(x.fileName)) continue;
    if (x.attachment.discKey !== s.attachment.discKey || x.attachment.playlistId !== s.attachment.playlistId) continue;
    if (x.language.toLowerCase() === s.language.toLowerCase() && x.name === s.name && x.uploaderPersonId === s.uploaderPersonId) {
      bySlot.set(at, x);
      names.add(x.fileName);
    }
  }
  return [...bySlot].sort(([a], [b]) => a - b).map(([, x]) => x);
}

/** Where a stored subtitle is placed, in playlist microseconds: an episode's at 0 (at its part's start in a play-all), a chapter's at its start; null when that chapter doesn't exist. */
export function startFor(s: StoredSubtitle, chapters: readonly { readonly startUs: number }[]): number | null {
  if (s.attachment.kind === 'episode') return (s.attachment.startMs ?? 0) * 1000;
  return chapters[s.attachment.chapter]?.startUs ?? null;
}

/** What `storedForEncode` reads of an encoded episode (`GET encodes/<id>`): the disc, playlist and start its tags name. */
export type EncodeSourceTags = Pick<EncodeDetail, 'discKey' | 'playlistId' | 'episodeStartMs'>;

/** A stored subtitle offered for an encoded episode, with where it is placed, in episode microseconds. */
export interface EncodeStored {
  readonly subtitle: StoredSubtitle;
  readonly startUs: number;
}

/** How far a chapter's start may be from an episode's start in the source playlist and still be its first chapter. */
const EPISODE_CHAPTER_TOLERANCE_MS = 1000;

/** The source playlist's chapter that starts an episode (nearest `episodeStartMs`, within a second), or null. */
export function episodeFirstChapter(chapterStartsMs: readonly number[], episodeStartMs: number): number | null {
  let best: number | null = null;
  for (let i = 0; i < chapterStartsMs.length; i++) {
    const off = Math.abs(chapterStartsMs[i]! - episodeStartMs);
    if (off <= EPISODE_CHAPTER_TOLERANCE_MS && (best === null || off < Math.abs(chapterStartsMs[best]! - episodeStartMs))) best = i;
  }
  return best;
}

/**
 * The stored subtitles an encoded episode offers, matched by the source disc and playlist its tags name (never by
 * AniList episode): an `episode` attachment there, placed back by the episode's start in the playlist (its times are
 * the playlist's); a `chapter` attachment on the episode's first chapter, at that chapter's start in the episode (its
 * times are the chapter's, and the chapter may start a little before or after the episode). `sourceChaptersMs` are the source playlist's chapter starts; without them no chapter attachment is
 * offered. An encode missing any of the three tags offers nothing.
 */
export function storedForEncode(items: readonly StoredSubtitle[], entry: EncodeSourceTags, sourceChaptersMs: readonly number[] | null): EncodeStored[] {
  const { discKey, playlistId, episodeStartMs } = entry;
  if (discKey === null || playlistId === null || episodeStartMs === null) return [];
  const first = sourceChaptersMs ? episodeFirstChapter(sourceChaptersMs, episodeStartMs) : null;
  const out: EncodeStored[] = [];
  for (const s of forPlaylist(items, discKey, playlistId)) {
    if (s.attachment.kind === 'episode') out.push({ subtitle: s, startUs: episodeStartMs === 0 ? 0 : -episodeStartMs * 1000 });
    else if (first !== null && s.attachment.chapter === first) out.push({ subtitle: s, startUs: Math.round((sourceChaptersMs![first]! - episodeStartMs) * 1000) });
  }
  return out;
}

/**
 * Where a viewer's Anime Tosho pick for an encoded episode is placed: the NAS lined it up on the source playlist (its
 * times are the playlist's, so back by the episode's start), or left it in its own timing (the episode's, at 0).
 */
export function encodePickStartUs(pick: StoredSubtitle, episodeStartMs: number): number {
  const kind = pick.source?.alignment?.kind;
  return (kind === 'offset' || kind === 'split') && episodeStartMs !== 0 ? -episodeStartMs * 1000 : 0;
}

/** The first subtitle in a language (compared without case), or null. */
export function sameLanguage(subs: readonly StoredSubtitle[], language: string): StoredSubtitle | null {
  const wanted = language.toLowerCase();
  return subs.find((s) => s.language.toLowerCase() === wanted) ?? null;
}

/** A language's tag on an episode row: its primary subtag, upper-case ('zh-Hans' → 'ZH'). */
export function languageTag(language: string): string {
  return language.split('-')[0]!.toUpperCase();
}

/** The largest default offset the NAS takes, in milliseconds (`server/src/routes/subtitles.ts`). */
export const MAX_OFFSET_MS = 600_000;

/** A default offset typed in seconds, to whole milliseconds at one decimal; null when it isn't a number or is past ±600 s. */
export function parseOffset(text: string): number | null {
  const trimmed = text.trim();
  if (trimmed === '') return 0;
  const seconds = Number(trimmed);
  if (!Number.isFinite(seconds)) return null;
  const ms = Math.round(seconds * 10) * 100;
  return Math.abs(ms) <= MAX_OFFSET_MS ? ms : null;
}

/** A default offset as the list shows it: '+0.4 s', '−1.5 s'; null for none. */
export function formatOffset(ms: number): string | null {
  if (ms === 0) return null;
  return `${ms > 0 ? '+' : '−'}${(Math.abs(ms) / 1000).toFixed(1)} s`;
}

/** The shortest playlist the upload form offers for a disc and chapter. */
export const MIN_PLAYLIST_US = 60_000_000;

/** A playlist the upload form offers: its id, its length in microseconds and its chapters. */
export interface PlaylistChoice {
  readonly id: string;
  readonly durationUs: number;
  readonly chapters: readonly Chapter[];
}

/**
 * The playlists a subtitle can be attached to, from a disc's manifest (a DVD's titles): those of a minute or more, the main title first,
 * then by id, each with its chapters; `keep` (the playlist an upload is attached to) is offered whatever its length.
 */
export function playlistChoices(manifest: DiscManifest, keep?: string): PlaylistChoice[] {
  const choices: PlaylistChoice[] = [];
  for (const id of manifestPlaylistIds(manifest)) {
    const mpls = playlistOf(manifest, id);
    if (!mpls || mpls.playItems.length === 0) continue;
    const timeline = new Timeline(mpls.playItems, mpls.marks);
    if (timeline.durationUs < MIN_PLAYLIST_US && id !== keep) continue;
    choices.push({ id, durationUs: timeline.durationUs, chapters: timeline.chapters(mpls.marks) });
  }
  const main = mainPlaylistId(manifest);
  return choices.sort((a, b) => Number(b.id === main) - Number(a.id === main) || a.id.localeCompare(b.id));
}

/** The subtitles a season's screen lists: its episodes', and those of a chapter of one of its discs (by disc key). */
export function forSeason(subs: readonly StoredSubtitle[], seasonId: string, discKeys: ReadonlySet<string>): StoredSubtitle[] {
  return subs.filter((s) => (s.attachment.kind === 'episode' ? s.attachment.seasonId === seasonId : discKeys.has(s.attachment.discKey)));
}

/**
 * The owner's list on a screen of a title, from the title's uploads: the attached ones of this season (`season`; all of
 * them on a movie's screen, `season` null), and every upload of the title that is not attached, on each of its screens,
 * so one whose disc, playlist or season went can always be re-attached or deleted. An episode upload whose season is
 * not one of the title's (`seasonIds`; a rescan gave the season another id) counts as not attached here, though its
 * disc and playlist still resolve and viewers still get it in the player; it is marked so, so Edit re-attaches it.
 */
export function ownerListing(
  subs: readonly StoredSubtitle[],
  season: { readonly id: string; readonly discKeys: ReadonlySet<string> } | null,
  seasonIds: ReadonlySet<string>,
): { readonly attached: StoredSubtitle[]; readonly notAttached: StoredSubtitle[] } {
  const lost = (s: StoredSubtitle): boolean => s.attachment.kind === 'episode' && !seasonIds.has(s.attachment.seasonId);
  const live = subs.filter((s) => s.attached !== false && !lost(s));
  return {
    attached: season ? forSeason(live, season.id, season.discKeys) : live,
    notAttached: subs.filter((s) => s.attached === false || lost(s)).map((s) => (s.attached === false ? s : { ...s, attached: false })),
  };
}

/** The default offset of the form's number field: null when the browser couldn't read it as a number (`badInput`). */
export function offsetFrom(text: string, badInput: boolean): number | null {
  return badInput ? null : parseOffset(text);
}

/**
 * An edit's PATCH body. A `for` is sent when the owner changed what the upload is for (and must then be complete), or
 * when the upload is not attached and the form names a complete place (re-attaching it); never otherwise, so a rename
 * works while the attachment can't be shown. `f` is the form's place, or why it is incomplete.
 */
export function editPatch(
  fields: { readonly name: string; readonly language: string; readonly offsetMs: number },
  f: SubtitleFor | string,
  opts: { readonly touched: boolean; readonly attached: boolean },
): SubtitlePatch | { readonly error: string } {
  if (opts.touched) return typeof f === 'string' ? { error: f } : { ...fields, for: f };
  if (!opts.attached && typeof f !== 'string') return { ...fields, for: f };
  return { ...fields };
}

/** What an upload sends: the client's subtitle writes. */
export type SubtitleWriter = Pick<NasClient, 'createSubtitle' | 'uploadSubtitleFile' | 'uploadSubtitleFont' | 'deleteSubtitle'>;

/**
 * Registers a subtitle, then sends its file, then each font (one request each). `onProgress` is told the bytes sent of
 * the total as they go. A failure after the subtitle was registered deletes it, so no half upload is left; the failure is thrown.
 */
export async function uploadSubtitle(
  nas: SubtitleWriter,
  body: SubtitleCreate,
  files: { readonly subtitle: File; readonly fonts: readonly File[] },
  onProgress?: (sent: number, total: number) => void,
): Promise<StoredSubtitle> {
  const total = files.subtitle.size + files.fonts.reduce((n, f) => n + f.size, 0);
  const created = await nas.createSubtitle(body);
  try {
    let sent = 0;
    // each file's bytes as they go, never going back (a retried request starts its count again)
    const tell = (n: number): void => {
      if (n > sent) onProgress?.((sent = n), total);
    };
    let stored = await nas.uploadSubtitleFile(created.id, files.subtitle, tell);
    let done = files.subtitle.size;
    tell(done);
    for (const font of files.fonts) {
      const before = done;
      stored = await nas.uploadSubtitleFont(created.id, font, (n) => tell(before + n));
      done += font.size;
      tell(done);
    }
    return stored;
  } catch (err) {
    await nas.deleteSubtitle(created.id).catch(() => {});
    throw err;
  }
}

/** What the owner is told when the NAS refuses a subtitle write. */
export function subtitleErrorMessage(err: unknown): string {
  if (err instanceof NasHttpError) {
    if (err.status === 413) return 'The NAS refused a file as too large (5 MB a subtitle file, 50 MB of fonts).';
    if (err.status === 400 && err.code === 'not-found') return "That episode or chapter isn't on the NAS any more.";
    if (err.status === 400 && err.code === 'bad-name') return 'The NAS refused a file name. Rename the file and try again.';
    if (err.status === 400 && err.code === 'empty') return 'The NAS refused an empty file.';
    if (err.status === 403) return 'Only owners can change subtitles on the NAS.';
    if (err.status === 404) return 'This subtitle is no longer on the NAS.';
    if (err.status === 503) return 'The NAS is busy. Try again in a moment.';
  }
  return err instanceof Error ? err.message : String(err);
}

/** A disc copy the upload form offers for a disc and chapter. */
export interface SubtitleDisc {
  readonly discId: string;
  readonly label: string;
}

/** What a screen's subtitles can be for: a season's episodes (none on a movie's screen) and the discs it shows. */
export interface SubtitleTarget {
  /** The title as the screen shows it: what listings and fansub runs ask by. */
  readonly titleId: string;
  /** The raw series id, which an attachment names (a split-off title shows another id than the series it belongs to). */
  readonly seriesId: string;
  readonly season: { readonly id: string; readonly episodes: readonly EpisodeRef[] } | null;
  readonly discs: readonly SubtitleDisc[];
  /** The key of the edition the screen shows, on a season of two or more; an episode upload lands on its disc. */
  readonly edition?: string;
}

const lastSegment = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/**
 * A screen's target: `titleId` is the title as shown and `seriesId` its raw series id (`TitleDetail.seriesId`), which
 * attachments carry; `seasons`' discs and extras (and a title's own `extras`), each copy labelled with its disc and its
 * name; with `episodes`, the first season's episodes when it has them.
 */
export function subtitleTarget(titleId: string, seriesId: string, seasons: readonly SeasonDetail[], opts: { readonly episodes: boolean; readonly extras?: readonly DiscSlot[] }): SubtitleTarget {
  const discs: SubtitleDisc[] = [];
  const add = (heading: string, slot: DiscSlot): void => {
    for (const c of slot.copies) {
      if (discs.some((d) => d.discId === c.discId)) continue;
      discs.push({ discId: c.discId, label: [heading, c.displayName ?? lastSegment(c.folder)].filter((x) => x !== '').join(' · ') });
    }
  };
  for (const s of seasons) {
    for (const slot of s.discs) add(discHeading(s, slot), slot);
    for (const slot of s.extras) add(slot.label, slot);
  }
  for (const slot of opts.extras ?? []) add(slot.label, slot);
  const first = seasons[0];
  return { titleId, seriesId, season: opts.episodes && first?.episodes ? { id: first.id, episodes: first.episodes } : null, discs };
}

/**
 * A season screen's target: the title as shown, and the season's own raw series (`SeasonDetail.seriesId`), which in a
 * title joined from two series may differ from the title's.
 */
export function seasonSubtitleTarget(titleId: string, season: SeasonDetail): SubtitleTarget {
  const target = subtitleTarget(titleId, season.seriesId, [season], { episodes: true });
  const shown = hasEditions(season) ? season.editions.find((e) => e.shown) : undefined;
  return shown ? { ...target, edition: shown.key } : target;
}

/**
 * What an episode's subtitles attach to: the target's season and the raw series id, never the title as shown, and on a
 * season of two or more editions the shown one, so the upload lands on the disc the owner sees.
 */
export function episodeAttachment(target: SubtitleTarget, seasonId: string, episode: number): SubtitleFor {
  return { kind: 'episode', titleId: target.seriesId, seasonId, episode, ...(target.edition !== undefined ? { edition: target.edition } : {}) };
}

/**
 * A title's uploads as a season screen showing one of two or more editions lists them: an attached episode upload of
 * the season counts only on the shown edition's discs (`discKeys`, the disc keys of its copies; null while they are
 * read, when those uploads wait), so one on another edition's disc shows when that edition does and never under this
 * one. Everything else (other seasons, chapters, uploads not attached) passes; a season of one edition keeps the list.
 */
export function shownEditionSubs(subs: readonly StoredSubtitle[], season: SeasonDetail, discKeys: ReadonlySet<string> | null): readonly StoredSubtitle[] {
  if (!hasEditions(season)) return subs;
  return subs.filter((s) => s.attached === false || s.attachment.kind !== 'episode' || s.attachment.seasonId !== season.id || (discKeys !== null && discKeys.has(s.attachment.discKey)));
}

/** What a chapter's subtitles attach to: the disc, playlist and chapter, with the raw series id of the title they came from. */
export function chapterAttachment(target: SubtitleTarget, discId: string, playlistId: string, chapter: number): SubtitleFor {
  return { kind: 'chapter', discId, playlistId, chapter, titleId: target.seriesId };
}

async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data as BufferSource));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** The NAS's longest subtitle name, in UTF-16 units. */
const MAX_NAME = 200;
/** The NAS's longest release fact (group, file name, track name), in UTF-16 units. */
const MAX_RELEASE_TEXT = 500;

/** `text` cut to `max` UTF-16 units, never through a surrogate pair. */
function clamp(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/** True when the store takes a font by this name: an allowed extension, at most 255 bytes, no path characters. */
function storableFontName(name: string): boolean {
  return FONT_EXT.test(name) && new TextEncoder().encode(name).length <= 255 && !/[/\\\0]/.test(name);
}

/**
 * Uploads a read release's ticked tracks to the NAS: one stored subtitle a track, named `<group> · <track name or
 * language>` (names cut to the NAS's limits), each registered with its release facts and the fonts' hashes, then only
 * the fonts the NAS says its pool lacks (`needFonts`), then its file, so a file that has landed means the upload is
 * whole. Fonts the store can't take (another extension, no bytes, a name already sent) are left out and the track is
 * marked as missing fonts; the NAS leaves out new fonts past its 50 MB the same way. `target` is what
 * `createSubtitle` takes: for a season episode `{ kind: 'episode', titleId, seasonId, episode }`, for a movie the
 * chapter form `{ kind: 'chapter', discId, playlistId, chapter: 0, titleId }`, as Find fansubs attaches a movie's.
 * `tell` is told the bytes sent so far across the whole upload. A failure deletes the subtitle being made, and the
 * failure is thrown (those already stored stay).
 */
export async function uploadRelease(
  nas: SubtitleWriter,
  row: ReleaseRow,
  target: SubtitleFor,
  tell: (sent: number) => void,
): Promise<StoredSubtitle[]> {
  const extract = row.extract;
  if (extract === null) return [];
  const group = releaseGroup(row.file.name);
  const names = new Set<string>();
  const storable = extract.fonts.filter((f) => {
    if (!storableFontName(f.name) || f.data.byteLength === 0 || names.has(f.name)) return false;
    names.add(f.name);
    return true;
  });
  const dropped = storable.length < extract.fonts.length;
  const fonts = await Promise.all(storable.map(async (f) => ({ ...f, sha256: await sha256Hex(f.data) })));
  const stored: StoredSubtitle[] = [];
  let done = 0;
  for (const track of extract.tracks.filter((t) => row.ticked.has(t.number))) {
    const language = releaseLanguage(track.language);
    const useFonts = track.kind === 'ass' ? fonts : [];
    const subtitle = new File([track.text], mkvTrackFileName(row.file.name, track), { type: 'text/plain' });
    const created = await nas.createSubtitle({
      name: clamp(`${group ?? 'Release'} · ${track.name ?? language}`, MAX_NAME),
      language,
      for: target,
      release: {
        group: group === null ? null : clamp(group, MAX_RELEASE_TEXT),
        fileName: clamp(row.file.name, MAX_RELEASE_TEXT),
        fileSize: row.file.size,
        track: track.number,
        trackName: clamp(track.name ?? '', MAX_RELEASE_TEXT),
      },
      fonts: useFonts.map((f) => ({ name: f.name, sha256: f.sha256, size: f.data.byteLength })),
      ...(dropped && track.kind === 'ass' ? { fontsMissing: true as const } : {}),
    });
    try {
      const need = new Set(created.needFonts ?? []);
      for (const font of useFonts.filter((f) => need.has(f.name))) {
        const before = done;
        const file = new File([font.data as BlobPart], font.name);
        await nas.uploadSubtitleFont(created.id, file, (n) => tell(before + n));
        done += file.size;
        tell(done);
      }
      const base = done;
      const last = await nas.uploadSubtitleFile(created.id, subtitle, (n) => tell(base + n));
      done += subtitle.size;
      tell(done);
      stored.push(last);
    } catch (err) {
      await nas.deleteSubtitle(created.id).catch(() => {});
      throw err;
    }
  }
  return stored;
}
