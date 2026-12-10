// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The metadata panel's draft: per episode, the MKV title, the video, audio and subtitle tracks' names, languages, order
 * and ticks, and the chapter names, with the defaults the page fills in before the user edits anything. Chapter names
 * are not the record's: they come from the disc playlist's episode info (`EpisodeInfo.chapterNames`, keyed by playlist
 * chapter) and the panel saves them there, so the draft only shows them.
 */
import type { RecordAudio, SecondChoice, SecondStreams, TrackKind } from '../api-types';

/** One subtitle track as the metadata panel shows it. List order is the MKV track order. */
export interface TrackDraft {
  /** The track's file relative to the data directory (`CachedTrack.path`); identifies the track across releases. */
  readonly key: string;
  /** Whether the track holds the whole dialogue or only signs and songs. */
  readonly kind: TrackKind;
  /** Name shown in players. */
  readonly name: string;
  /** ISO 639-2 three-letter code. */
  readonly language: string;
  /** False when the user unticked the track to leave it out. */
  readonly included: boolean;
}

/** One audio stream of the second disc as the panel shows it: the record's choice, with what the stream table says about it. */
export interface SecondAudioRow extends SecondChoice {
  /** The stream table's coding type, for the row's note; absent on a row restored without the disc. */
  readonly codingType?: number;
  /** The channel count, for the row's note. */
  readonly channels?: number;
}

/** The second disc's streams in an episode's draft. */
export interface SecondDraft {
  /** The second disc's release label, for the default names. */
  readonly label: string;
  /** Its audio streams in stream order. */
  readonly audio: readonly SecondAudioRow[];
  /** Its PG streams in stream order; an empty name and no `forced` mean the remux decides. */
  readonly pgs: readonly SecondChoice[];
}

/** One episode's metadata: the saved record's fields plus the subtitle tracks' panel state. */
export interface EpisodeDraft {
  /** 1-based position in the run's episode list. */
  readonly index: number;
  /** The episode's own title from AniList; empty when AniList has none. */
  readonly episodeTitle: string;
  /** Title of the MKV. */
  readonly title: string;
  /** Name and three-letter language of the video track. */
  readonly video: { readonly name: string; readonly language: string };
  /** Audio streams in MKV order; the panel marks the first ticked one as the default. */
  readonly audio: readonly RecordAudio[];
  /** The first disc's PG streams in stream order, by PID (the same shape as an audio row). */
  readonly pgs: readonly RecordAudio[];
  /** The second disc's streams, when this episode pairs with one; null otherwise. */
  readonly second: SecondDraft | null;
  /** Chapter names in chapter order, from the episode info (`Chapter n` for a chapter it does not name). */
  readonly chapters: readonly string[];
  /** Subtitle tracks in MKV order; the panel marks the first ticked one as the default. */
  readonly tracks: readonly TrackDraft[];
}

/**
 * The whole panel. `edited` holds the paths of fields the user set, such as `episodes.1.title` or
 * `episodes.2.tracks`, so that refilling the defaults (when the show or the release changes) leaves them alone.
 */
export interface MetadataDraft {
  /** Each episode's draft, keyed by its 1-based index. */
  readonly episodes: Readonly<Record<number, EpisodeDraft>>;
  /** Paths of the fields the user typed, reordered or ticked. */
  readonly edited: ReadonlySet<string>;
}

/** A track as `defaultMetadata` needs it. */
export interface DefaultTrackInput {
  /** The track's name in the release; not used for the default name, which follows the group and kind. */
  readonly name: string;
  /** Whether it holds the whole dialogue or only signs and songs. */
  readonly kind: TrackKind;
  /** The release's language code for it; anything but three letters becomes `und`. */
  readonly language: string;
  /** The group of the release the track comes from (each episode's own); empty for the user's own files. */
  readonly group: string;
  /** The track's `CachedTrack.path`, which becomes `TrackDraft.key`; without it the key is the track's position. */
  readonly key?: string;
}

/** What `defaultMetadata` builds the draft from. */
export interface DefaultMetadataInput {
  /** The show's name as picked on AniList; null before a show is picked. */
  readonly show: string | null;
  /**
   * The run's episodes: `index` is the position in the run, `number` the episode number the title's `nn` shows (the
   * release's and AniList's numbering: the index plus the episode offset; the index when absent), `title` AniList's
   * episode title or null, `firstChapter` the playlist chapter the episode starts at (for `chapterNames`).
   */
  readonly episodes: readonly {
    readonly index: number;
    readonly number?: number;
    readonly title: string | null;
    readonly chapterCount: number;
    readonly firstChapter?: number;
    /** The streams of the disc the episode would pair with; absent or null for none. */
    readonly second?: SecondStreams | null;
  }[];
  /** The saved chapter names, keyed by playlist chapter (`EpisodeInfo.chapterNames`); none when absent. */
  readonly chapterNames?: Readonly<Record<string, string>>;
  /** The playlist's audio streams with their stream-table language (empty when the disc names none). */
  readonly audio: readonly { readonly pid: number; readonly language: string }[];
  /** The playlist's PG streams (empty when the disc names none or the backend does not say). */
  readonly pgs?: readonly { readonly pid: number; readonly language: string }[];
  /** The chosen subtitle tracks of each episode, keyed by episode index, in the order to offer them. */
  readonly tracks: Readonly<Record<number, readonly DefaultTrackInput[]>>;
}

/** An ISO 639-2 code as the record stores it: three lowercase letters, else `und` (undetermined). */
export function languageCode(raw: string): string {
  const code = raw.trim().toLowerCase();
  return /^[a-z]{3}$/.test(code) ? code : 'und';
}

const displayNames = (() => {
  try {
    return new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });
  } catch {
    return null;
  }
})();

/**
 * A language's English name for a three-letter code (`jpn` gives `Japanese`), or an empty string for `und`, `mul`,
 * `zxx` and codes the browser cannot name.
 */
export function languageName(code: string): string {
  if (code === 'und' || code === 'mul' || code === 'zxx' || displayNames === null) return '';
  try {
    return displayNames.of(code) ?? '';
  } catch {
    return '';
  }
}

/** The default name of a subtitle track: the release group and the kind, such as `GroupA signs`, or the kind alone. */
export function defaultTrackName(group: string, kind: TrackKind): string {
  return group === '' ? kind : `${group} ${kind}`;
}

/** The name a chapter field shows when the episode info names no chapter: `Chapter n`, n counted within the episode. */
export function defaultChapterName(position: number): string {
  return `Chapter ${position + 1}`;
}

/** The first playlist chapter of each range of an episode list (`1-3,4-` gives `[1, 4]`), in order; a token that names none is skipped. */
export function firstChapters(episodeSpec: string): number[] {
  return episodeSpec.split(',').flatMap((t) => {
    const m = /^\s*(\d+)/.exec(t);
    return m ? [Number(m[1])] : [];
  });
}

/**
 * The names of one episode's chapters as the panel shows them: field `i` is playlist chapter `firstChapter + i`,
 * named from `chapterNames`, or `Chapter <i + 1>` when it has no name there.
 */
export function episodeChapterNames(chapterNames: Readonly<Record<string, string>>, firstChapter: number, count: number): string[] {
  return Array.from({ length: count }, (_, i) => chapterNames[String(firstChapter + i)] ?? defaultChapterName(i));
}

/**
 * `chapterNames` with one episode's fields put back by playlist chapter: field `i` is chapter `firstChapter + i`. A
 * field left empty or at the encoder's own `Chapter <n>` removes that chapter's name; the others are kept trimmed.
 * `chapterNames` is never changed.
 */
export function withChapterNames(chapterNames: Readonly<Record<string, string>>, firstChapter: number, fields: readonly string[]): Record<string, string> {
  const next: Record<string, string> = { ...chapterNames };
  fields.forEach((field, i) => {
    const key = String(firstChapter + i);
    const name = field.trim();
    if (name === '' || /^Chapter \d+$/.test(name)) delete next[key];
    else next[key] = name;
  });
  return next;
}

/** Whether two chapter name maps hold the same names for the same chapters. */
export function sameChapterNames(a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
}

/** The default MKV title: `<Show> - <nn> - <episode title>`, leaving out the show or the episode title when unknown. */
export function defaultTitle(show: string | null, index: number, episodeTitle: string | null): string {
  const parts = [show, String(index).padStart(2, '0'), episodeTitle].filter((p): p is string => p !== null && p !== '');
  return parts.join(' - ');
}

/** The default draft of one subtitle track at position `position` of its episode. */
export function defaultTrack(track: DefaultTrackInput, position: number): TrackDraft {
  return {
    key: track.key ?? String(position),
    kind: track.kind,
    name: defaultTrackName(track.group, track.kind),
    language: languageCode(track.language),
    included: true,
  };
}

// The default names of a remux's tracks. These mirror the backend's (`encoder/src/remux/track-names.ts` and
// `encoder/src/plan/language-name.ts`), which the page can't import (it needs Node);
// `encoder/tests/remux/default-names-agree.test.ts` keeps the two giving the same strings.

const trackNames = (() => {
  try {
    return new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });
  } catch {
    return null;
  }
})();

/**
 * A language's English name as the encoder writes it into track names: `Unknown` for `und`, the code itself when it
 * has no name (unlike `languageName`, which shows nothing for those).
 */
export function trackLanguageName(code: string): string {
  if (code === 'und') return 'Unknown';
  try {
    return trackNames?.of(code) ?? code;
  } catch {
    return code;
  }
}

/** `name` with a disc's release label in front: `[USBD] English Dub`. */
export function labelledName(label: string, name: string): string {
  return `[${label}] ${name}`;
}

/**
 * The default names of the first disc's audio streams without their label, one per stream in order: `Original Audio`,
 * then each further stream in the first's language a commentary (`Cast Commentary`, `Staff Commentary`, `Commentary
 * 3` and on), and a stream in another language `<Language> Audio` (`Audio 2` and on).
 */
export function firstAudioParts(audio: readonly { readonly language: string }[]): string[] {
  const lead = audio[0]?.language;
  let commentaries = 0;
  const others = new Map<string, number>();
  return audio.map((a, i) => {
    if (i === 0) return 'Original Audio';
    if (a.language === lead) {
      commentaries++;
      return commentaries === 1 ? 'Cast Commentary' : commentaries === 2 ? 'Staff Commentary' : `Commentary ${commentaries}`;
    }
    const n = (others.get(a.language) ?? 0) + 1;
    others.set(a.language, n);
    return `${trackLanguageName(a.language)} Audio${n > 1 ? ` ${n}` : ''}`;
  });
}

/** The default names of the first disc's PG streams without their label: `Subtitles`, `Subtitles 2` and on within a language. */
export function firstPgsParts(pgs: readonly { readonly language: string }[]): string[] {
  const seen = new Map<string, number>();
  return pgs.map((g) => {
    const n = (seen.get(g.language) ?? 0) + 1;
    seen.set(g.language, n);
    return n === 1 ? 'Subtitles' : `Subtitles ${n}`;
  });
}

/** The default name of the second disc's audio stream without its label: `English Dub` for the first English one, else `<Language> Audio` (`Audio 2` and on). */
export function secondAudioPart(language: string, nth: number): string {
  return language === 'eng' && nth === 1 ? 'English Dub' : `${trackLanguageName(language)} Audio${nth > 1 ? ` ${nth}` : ''}`;
}

/** The name a first-disc PG stream starts with on a disc with no release label: `<Language> (disc)`. */
export function defaultPgsName(language: string): string {
  return `${trackLanguageName(language)} (disc)`;
}

/** The name the remux gives a second-disc audio stream whose choice has an empty name: `[<label>] English Dub` for the first English stream, else the language and the stream's place. */
export function defaultSecondAudioName(label: string, language: string, nth: number): string {
  return labelledName(label, secondAudioPart(language, nth));
}

/** A name in the labelled form, `[<label>] <part>`, the label being 1 to 8 letters or digits. */
const LABELLED_NAME = /^\[[A-Za-z0-9]{1,8}\] (.+)$/;
/** The first disc's default audio names without their label (`firstAudioParts`'s forms). */
const FIRST_AUDIO_PART = /^(Original Audio|Cast Commentary|Staff Commentary|Commentary \d+|.+ Audio( \d+)?)$/;
/** The first disc's default PGS names without their label (`firstPgsParts`'s forms). */
const FIRST_PGS_PART = /^Subtitles( \d+)?$/;

/**
 * Whether a saved name of the first disc's track of `kind` is one of the remux's labelled defaults under any label
 * (`[JPBD] Video`, `[JPBD] Original Audio`, `[JPBD] Subtitles 2`): the backend reads such a name as the unlabelled
 * default in an encode, and the page does too. A name typed in exactly that form counts as a default.
 */
export function isLabelledFirstDiscDefault(name: string, kind: 'video' | 'audio' | 'pgs'): boolean {
  const part = LABELLED_NAME.exec(name)?.[1];
  if (part === undefined) return false;
  return kind === 'video' ? part === 'Video' : (kind === 'audio' ? FIRST_AUDIO_PART : FIRST_PGS_PART).test(part);
}

/** The names a remux of a disc labelled `label` gives the first disc's tracks where the draft's name is untyped, by PID (video under `video`); null where the name is kept as typed. */
export interface RemuxFirstDiscNames {
  readonly video: string | null;
  readonly audio: ReadonlyMap<number, string>;
  readonly pgs: ReadonlyMap<number, string>;
}

/**
 * What a remux of a disc labelled `label` names the first disc's tracks of `draft`, as the backend's `labelFirstDisc`
 * does: the video `[<label>] Video`, the kept audio streams in order `firstAudioParts`'s names, the kept PG streams
 * `firstPgsParts`'s, each under the label, only where the saved name is untyped (no name or `Video` for video; no name
 * or the language's name for audio; `<Language> (disc)` for PGS; or a labelled default under any label). The panel
 * shows them beside the fields; the record keeps the unlabelled names, so an encode never carries a label.
 */
export function remuxFirstDiscNames(label: string, draft: Pick<EpisodeDraft, 'video' | 'audio' | 'pgs'>): RemuxFirstDiscNames {
  const untyped = (name: string, language: string, kind: 'video' | 'audio' | 'pgs', part: string): boolean => {
    if (LABELLED_NAME.exec(name)?.[1] === part) return true;
    if (kind === 'video') return name === '' || name === 'Video';
    if (kind === 'audio') return name === '' || name === trackLanguageName(language);
    return name === defaultPgsName(language);
  };
  const audio = draft.audio.filter((a) => a.included);
  const pgs = draft.pgs.filter((g) => g.included);
  const audioParts = firstAudioParts(audio);
  const pgsParts = firstPgsParts(pgs);
  return {
    video: untyped(draft.video.name, draft.video.language, 'video', 'Video') ? labelledName(label, 'Video') : null,
    audio: new Map(audio.flatMap((a, i) => (untyped(a.name, a.language, 'audio', audioParts[i]!) ? [[a.pid, labelledName(label, audioParts[i]!)] as const] : []))),
    pgs: new Map(pgs.flatMap((g, i) => (untyped(g.name, g.language, 'pgs', pgsParts[i]!) ? [[g.pid, labelledName(label, pgsParts[i]!)] as const] : []))),
  };
}

/**
 * Whether a saved second-disc audio name is that stream's default under some label (`[OLD] English Dub` for the first
 * English stream), so the page reads it as no name: the remux names it under the disc's current label.
 */
export function isDefaultSecondAudioName(name: string, language: string, nth: number): boolean {
  const m = /^\[[A-Za-z0-9]{1,8}\] (.+)$/.exec(name);
  return m !== null && m[1] === secondAudioPart(language, nth);
}

/**
 * The default draft of the second disc's streams: its first English audio stream kept (the others unticked) and its
 * English PG streams kept, every name empty (the remux names them, `defaultSecondAudioName` for audio; the panel shows
 * that as the placeholder).
 */
export function defaultSecond(streams: SecondStreams | null | undefined): SecondDraft | null {
  if (streams === null || streams === undefined) return null;
  const firstEnglish = streams.audio.find((a) => a.language === 'eng' && a.nth === 1);
  return {
    label: streams.label,
    audio: streams.audio.map((a) => ({
      language: languageCode(a.language),
      nth: a.nth,
      name: '',
      included: a === firstEnglish,
      codingType: a.codingType,
      channels: a.channels,
    })),
    pgs: streams.pgs.map((g) => ({ language: languageCode(g.language), nth: g.nth, name: '', included: g.language === 'eng' })),
  };
}

/**
 * The metadata the page proposes before the user edits anything: the MKV title from the show and AniList's episode
 * title, an unnamed video track in `und`, each audio stream named after its stream-table language (`und` and unnamed
 * when the disc gives none), each PG stream `<Language> (disc)`, whether or not the disc has a release label (the record
 * is shared by encodes and remuxes; a remux labels these names when it runs, and the panel shows those names beside
 * them, `remuxFirstDiscNames`); each subtitle track named after its group and kind in the release's language, and
 * chapters named from `chapterNames` by the episode's `firstChapter`, else `Chapter n`. Every track is ticked; nothing
 * is marked edited.
 */
export function defaultMetadata(input: DefaultMetadataInput): MetadataDraft {
  const episodes: Record<number, EpisodeDraft> = {};
  const audio = input.audio.map((a) => ({ pid: a.pid, language: languageCode(a.language) }));
  const pgs = (input.pgs ?? []).map((g) => ({ pid: g.pid, language: languageCode(g.language) }));
  for (const e of input.episodes) {
    episodes[e.index] = {
      index: e.index,
      episodeTitle: e.title ?? '',
      title: defaultTitle(input.show, e.number ?? e.index, e.title),
      video: { name: '', language: 'und' },
      audio: audio.map((a) => ({ pid: a.pid, name: languageName(a.language), language: a.language, included: true })),
      pgs: pgs.map((g) => ({ pid: g.pid, name: defaultPgsName(g.language), language: g.language, included: true })),
      second: defaultSecond(e.second),
      chapters: episodeChapterNames(e.firstChapter === undefined ? {} : (input.chapterNames ?? {}), e.firstChapter ?? 1, e.chapterCount),
      tracks: (input.tracks[e.index] ?? []).map(defaultTrack),
    };
  }
  return { episodes, edited: new Set() };
}

/**
 * A copy of `list` with the item at `from` moved to `to`, the items between shifting by one. `to` is kept inside the
 * list; a `from` outside it moves nothing. `list` is never changed.
 */
export function move<T>(list: readonly T[], from: number, to: number): T[] {
  const copy = [...list];
  if (!Number.isInteger(from) || from < 0 || from >= copy.length) return copy;
  const target = Math.min(Math.max(Math.trunc(to), 0), copy.length - 1);
  const [item] = copy.splice(from, 1);
  copy.splice(target, 0, item as T);
  return copy;
}

/**
 * The fields of an episode draft that a path can name, each tracked as one unit in `MetadataDraft.edited`. Chapters
 * are not among them: the panel saves their names to the episode info, and the draft takes them from there.
 */
const EDITABLE_FIELDS = new Set(['title', 'video', 'audio', 'pgs', 'second', 'tracks']);

/** `target` with `value` at `keys`, copying every object and array on the way; `target` is never changed. */
function setIn(target: unknown, keys: readonly string[], value: unknown): unknown {
  if (keys.length === 0) return value;
  const [key, ...rest] = keys as [string, ...string[]];
  if (Array.isArray(target)) {
    const index = Number(key);
    if (!Number.isInteger(index) || index < 0 || index >= target.length) throw new Error(`no item ${key} in the list`);
    const copy = [...target];
    copy[index] = setIn(copy[index], rest, value);
    return copy;
  }
  if (typeof target !== 'object' || target === null || !(key in target)) throw new Error(`no field ${key}`);
  const record = target as Record<string, unknown>;
  return { ...record, [key]: setIn(record[key], rest, value) };
}

/**
 * The draft with `value` set at `path` by the user, such as `episodes.1.title`, `episodes.1.video.name` or
 * `episodes.2.tracks` (a whole list, for a reorder or a tick). The episode's field the path falls in
 * (`episodes.<n>.<field>`, one of title, video, audio, pgs, second, tracks) is marked edited, so `mergeDefaults` keeps
 * it from then on. Throws for a path that names no field of the draft; `draft` is never changed.
 */
export function withUserEdit(draft: MetadataDraft, path: string, value: unknown): MetadataDraft {
  const keys = path.split('.');
  const [root, index, field] = keys;
  if (root !== 'episodes' || index === undefined || field === undefined || !EDITABLE_FIELDS.has(field)) {
    throw new Error(`not an editable metadata path: ${path}`);
  }
  const episode = draft.episodes[Number(index)];
  if (episode === undefined) throw new Error(`no episode ${index} in the draft`);
  const changed = setIn(episode, keys.slice(2), value) as EpisodeDraft;
  const edited = new Set(draft.edited);
  edited.add(`episodes.${episode.index}.${field}`);
  return { episodes: { ...draft.episodes, [episode.index]: changed }, edited };
}

/** `target`'s rows with the matching row of `source` (by `keyOf`) copied over by `copy`; the rows keep `target`'s order. `copied` says whether any row matched. */
function copyRows<T>(source: readonly T[], target: readonly T[], keyOf: (row: T) => string | number, copy: (from: T, to: T) => T): { readonly rows: T[]; readonly copied: boolean } {
  const bySource = new Map(source.map((r) => [keyOf(r), r] as const));
  let copied = false;
  const rows = target.map((row) => {
    const from = bySource.get(keyOf(row));
    if (from === undefined) return row;
    copied = true;
    return copy(from, row);
  });
  return { rows, copied };
}

/**
 * `target`'s subtitle tracks with the settings (name, language, tick) of `source`'s copied on, and in `source`'s order.
 * A source track finds its counterpart by its original name (`originalName` of the track's key, kind alike), else by its
 * place among the tracks of its kind; a target track no source track found stays as it was, after the others.
 */
function copyTracks(source: readonly TrackDraft[], target: readonly TrackDraft[], originalName: ((key: string) => string | undefined) | undefined): { readonly tracks: TrackDraft[]; readonly copied: boolean } {
  const taken = new Set<number>();
  const found: (number | null)[] = source.map(() => null);
  if (originalName !== undefined) {
    source.forEach((s, i) => {
      const name = originalName(s.key);
      if (name === undefined) return;
      const at = target.findIndex((t, j) => !taken.has(j) && t.kind === s.kind && originalName(t.key) === name);
      if (at >= 0) {
        taken.add(at);
        found[i] = at;
      }
    });
  }
  source.forEach((s, i) => {
    if (found[i] !== null) return;
    const place = source.slice(0, i).filter((o) => o.kind === s.kind).length;
    const candidates = target.map((t, j) => [t, j] as const).filter(([t]) => t.kind === s.kind);
    const at = candidates[place]?.[1];
    if (at !== undefined && !taken.has(at)) {
      taken.add(at);
      found[i] = at;
    }
  });
  const copied = source.flatMap((s, i) => {
    const at = found[i];
    const t = at === null || at === undefined ? undefined : target[at];
    return t === undefined ? [] : [{ ...t, name: s.name, language: s.language, included: s.included }];
  });
  const rest = target.filter((_, j) => !taken.has(j));
  return { tracks: [...copied, ...rest], copied: copied.length > 0 };
}

/**
 * The draft with the track settings of episode `from` copied to every other episode: the video's name and language,
 * the audio and PG rows (name, language, tick) by PID, the second disc's rows by language and place, and the subtitle
 * tracks (name, language, tick and order) by original name, then by place among those of their kind. `originalName`
 * says a track key's name in its release; without it only the place matches. A row the other episode lacks is skipped
 * and one the episode `from` lacks keeps its values. Titles, episode titles and chapters are never copied. Each field
 * written is marked edited, as `withUserEdit` does. `draft` is never changed; an unknown `from` gives it back.
 */
export function copyTracksToAll(draft: MetadataDraft, from: number, originalName?: (key: string) => string | undefined): MetadataDraft {
  const source = draft.episodes[from];
  if (source === undefined) return draft;
  const edited = new Set(draft.edited);
  const episodes: Record<number, EpisodeDraft> = { ...draft.episodes };
  for (const target of Object.values(draft.episodes)) {
    if (target.index === from) continue;
    const mark = (field: string) => edited.add(`episodes.${target.index}.${field}`);
    const audio = copyRows(source.audio, target.audio, (a) => a.pid, (f, t) => ({ ...t, name: f.name, language: f.language, included: f.included }));
    const pgs = copyRows(source.pgs, target.pgs, (g) => g.pid, (f, t) => ({ ...t, name: f.name, language: f.language, included: f.included }));
    const place = (r: SecondChoice): string => `${r.language}/${r.nth}`;
    const copyChoice = <R extends SecondChoice>(f: R, t: R): R => ({ ...t, name: f.name, included: f.included, ...(f.forced === undefined ? {} : { forced: f.forced }) });
    const secondAudio = source.second && target.second ? copyRows(source.second.audio, target.second.audio, place, copyChoice) : null;
    const secondPgs = source.second && target.second ? copyRows(source.second.pgs, target.second.pgs, place, copyChoice) : null;
    const tracks = copyTracks(source.tracks, target.tracks, originalName);
    mark('video');
    if (audio.copied) mark('audio');
    if (pgs.copied) mark('pgs');
    if (target.second && (secondAudio?.copied || secondPgs?.copied)) mark('second');
    if (tracks.copied) mark('tracks');
    episodes[target.index] = {
      ...target,
      video: { ...source.video },
      audio: audio.rows,
      pgs: pgs.rows,
      second: target.second && secondAudio && secondPgs ? { ...target.second, audio: secondAudio.rows, pgs: secondPgs.rows } : target.second,
      tracks: tracks.tracks,
    };
  }
  return { episodes, edited };
}

/** `edited` reconciled with `defaults` by `keyOf`: edited items still in the defaults, in their order, then new ones. */
function reconcile<T>(edited: readonly T[], defaults: readonly T[], keyOf: (item: T) => string | number): T[] {
  const wanted = new Set(defaults.map(keyOf));
  const kept = edited.filter((item) => wanted.has(keyOf(item)));
  const seen = new Set(kept.map(keyOf));
  return [...kept, ...defaults.filter((item) => !seen.has(keyOf(item)))];
}

/** Whether two values are the same; drafts hold only plain data. */
function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The second disc's draft after new defaults: the edited rows kept for the streams the defaults still list; the defaults when nothing was edited or the disc changed. */
function mergeSecond(draft: SecondDraft | null, defaults: SecondDraft | null, edited: boolean): SecondDraft | null {
  if (defaults === null || draft === null || !edited || draft.label !== defaults.label) return defaults;
  const key = (r: SecondChoice): string => `${r.language}/${r.nth}`;
  return { label: defaults.label, audio: reconcile(draft.audio, defaults.audio, key), pgs: reconcile(draft.pgs, defaults.pgs, key) };
}

/** One episode's draft after `mergeDefaults`. */
function mergeEpisode(draft: EpisodeDraft | undefined, defaults: EpisodeDraft, edited: ReadonlySet<string>): EpisodeDraft {
  if (draft === undefined) return defaults;
  const isEdited = (field: string) => edited.has(`episodes.${defaults.index}.${field}`);
  return {
    index: defaults.index,
    episodeTitle: defaults.episodeTitle,
    title: isEdited('title') ? draft.title : defaults.title,
    video: isEdited('video') ? draft.video : defaults.video,
    audio: isEdited('audio') ? reconcile(draft.audio, defaults.audio, (a) => a.pid) : defaults.audio,
    pgs: isEdited('pgs') ? reconcile(draft.pgs, defaults.pgs, (g) => g.pid) : defaults.pgs,
    second: mergeSecond(draft.second, defaults.second, isEdited('second')),
    chapters: defaults.chapters,
    tracks: isEdited('tracks') ? reconcile(draft.tracks, defaults.tracks, (t) => t.key) : defaults.tracks,
  };
}

/**
 * The draft with fresh defaults (from `defaultMetadata`, built again whenever the show, the release, the chosen
 * tracks or the episode titles change) put into every field the user has not edited. An edited title or video is
 * kept as it is; edited audio and track lists keep their order, names and ticks for the streams and tracks the
 * defaults still list, drop the others and add new ones at the end. The episode titles, the chapter names (the
 * episode info's) and the set of episodes always follow the defaults. Answers
 * `draft` itself when nothing changes, so a caller can tell that nothing did.
 */
export function mergeDefaults(draft: MetadataDraft, defaults: MetadataDraft): MetadataDraft {
  const episodes: Record<number, EpisodeDraft> = {};
  for (const d of Object.values(defaults.episodes)) episodes[d.index] = mergeEpisode(draft.episodes[d.index], d, draft.edited);
  return same(episodes, draft.episodes) ? draft : { episodes, edited: draft.edited };
}
