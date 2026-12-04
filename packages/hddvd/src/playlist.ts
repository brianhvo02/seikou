// SPDX-License-Identifier: LGPL-3.0-or-later
// The HD DVD playlist (ADV_OBJ/VPLST<nnn>.XPL): titles, their clips and tracks, chapters and track navigation.
// Original code, written from two discs' playlists (FORMAT.md).
import { HdDvdParseError } from './error';
import { parseXml, XmlError, type XmlElement } from './xml';

/**
 * A codec as the playlist's media attribute list names it: the known names in Seikou's spelling, any other name as
 * written.
 */
export type HdDvdCodec =
  | 'vc1'
  | 'avc'
  | 'mpeg2'
  | 'ddplus'
  | 'truehd'
  | 'dts'
  | 'dtshd'
  | 'lpcm'
  | 'mpeg1audio'
  | '8bitRLC'
  | (string & {});

/** One audio or subtitle stream of a clip: the title's track it plays as, and its stream number in the EVO. */
export interface HdDvdStream {
  readonly track: number;
  /** From 1: audio stream n is private stream 1 sub-id `0xC0 + n − 1`, subtitle stream n `0x20 + n − 1`. */
  readonly streamNumber: number;
  /** Null when the clip's `mediaAttr` names no entry of the media attribute list. */
  readonly codec: HdDvdCodec | null;
  readonly description: string | null;
}

/** A title's track as its navigation list presents it. */
export interface HdDvdTrackNav {
  readonly track: number;
  /** The two-letter language of `langcode` (`en:01` gives `en`); null when absent or `*`. */
  readonly language: string | null;
  readonly selectable: boolean;
}

/** One `PrimaryAudioVideoClip`: a stretch of the title's timeline played from one EVO through its time map. */
export interface HdDvdClip {
  /** The time map's path under the disc root, upper-cased: `HVDVD_TS/FEATURE_1.MAP`. */
  readonly map: string;
  /** Where the clip starts and ends on the title's timeline, in microseconds. */
  readonly beginUs: number;
  readonly endUs: number;
  /** Where in the clip playing starts (`clipTimeBegin`), in microseconds; 0 when absent. */
  readonly clipBeginUs: number;
  /** Whether the clip continues the one before it without a break. */
  readonly seamless: boolean;
  readonly video: HdDvdCodec | null;
  readonly audio: readonly HdDvdStream[];
  readonly subtitles: readonly HdDvdStream[];
}

/** One title: its clips in timeline order, its chapters, and its audio and subtitle tracks. */
export interface HdDvdTitle {
  /** `titleNumber`; 0 for the first-play title. */
  readonly number: number;
  readonly id: string | null;
  readonly displayName: string | null;
  readonly durationUs: number;
  /** The `id` of the title played after this one, as the disc's menus would follow it; not followed by Seikou. */
  readonly onEnd: string | null;
  readonly clips: readonly HdDvdClip[];
  readonly chapters: readonly { readonly name: string | null; readonly startUs: number }[];
  readonly audio: readonly HdDvdTrackNav[];
  readonly subtitles: readonly HdDvdTrackNav[];
}

/** A parsed playlist. */
export interface HdDvdPlaylist {
  /** In title number order. */
  readonly titles: readonly HdDvdTitle[];
  /** The title a player starts with by itself (logos, warnings), when the disc has one. */
  readonly firstPlay: HdDvdTitle | null;
  /** The picture size the disc's graphics are laid out for. */
  readonly aperture: { readonly width: number; readonly height: number } | null;
  /** The numbers of the titles left out because a time of theirs could not be read. */
  readonly unreadTitles: readonly number[];
}

const CODECS: Readonly<Record<string, HdDvdCodec>> = {
  'VC-1': 'vc1',
  AVC: 'avc',
  'MPEG-2': 'mpeg2',
  'DD+': 'ddplus',
  MLP: 'truehd',
  TRUEHD: 'truehd',
  DTS: 'dts',
  'DTS-HD': 'dtshd',
  LPCM: 'lpcm',
  MPEG: 'mpeg1audio',
  '8BITRLC': '8bitRLC',
};

/** One tick of the `60fps` time base is one video field, 1001/60000 s (FORMAT.md). */
const TICK_US_NUMERATOR = 1_001_000;
const TICKS_PER_SECOND = 60;

function decodeText(bytes: Uint8Array): string {
  const [a, b, c] = bytes;
  let encoding = 'utf-8';
  if ((a === 0xff && b === 0xfe) || (a === 0x3c && b === 0x00)) encoding = 'utf-16le';
  else if ((a === 0xfe && b === 0xff) || (a === 0x00 && b === 0x3c)) encoding = 'utf-16be';
  else if (a === 0xef && b === 0xbb && c === 0xbf) encoding = 'utf-8';
  // TextDecoder drops the byte order mark of the encoding it decodes.
  return new TextDecoder(encoding).decode(bytes);
}

const local = (name: string): string => name.slice(name.indexOf(':') + 1);
const childrenNamed = (element: XmlElement, name: string): XmlElement[] =>
  element.children.filter((child) => local(child.name) === name);
const childNamed = (element: XmlElement, name: string): XmlElement | undefined =>
  element.children.find((child) => local(child.name) === name);
const attr = (element: XmlElement, name: string): string | null => element.attributes[name] ?? null;

function time(value: string | null, what: string): number {
  const parts = /^(\d+):(\d\d):(\d\d):(\d\d)$/.exec(value ?? '');
  if (!parts) throw new HdDvdParseError(`${what}: "${value}" is not a time`);
  const ticks = ((Number(parts[1]) * 60 + Number(parts[2])) * 60 + Number(parts[3])) * TICKS_PER_SECOND + Number(parts[4]);
  return Math.round((ticks * TICK_US_NUMERATOR) / TICKS_PER_SECOND);
}

function integer(value: string | null): number | null {
  return value !== null && /^\d+$/.test(value) ? Number(value) : null;
}

function mapPath(src: string | null): string | null {
  const found = /^file:\/\/\/dvddisc\/(.+)$/i.exec(src ?? '');
  return found ? found[1]!.toUpperCase() : null;
}

type Attributes = ReadonlyMap<string, HdDvdCodec>;

function mediaAttributes(root: XmlElement): Attributes {
  const out = new Map<string, HdDvdCodec>();
  const list = childNamed(root, 'MediaAttributeList');
  for (const item of list?.children ?? []) {
    const kind = /^(Video|Audio|Subpicture)AttributeItem$/.exec(local(item.name))?.[1];
    const index = attr(item, 'index');
    const codec = attr(item, 'codec');
    if (kind && index !== null && codec !== null) out.set(`${kind}:${index}`, CODECS[codec.toUpperCase()] ?? codec);
  }
  return out;
}

function streams(clip: XmlElement, name: string, kind: string, attributes: Attributes): HdDvdStream[] {
  const out: HdDvdStream[] = [];
  for (const element of childrenNamed(clip, name)) {
    const track = integer(attr(element, 'track'));
    const streamNumber = integer(attr(element, 'streamNumber'));
    if (track === null || streamNumber === null || streamNumber < 1) continue;
    out.push({
      track,
      streamNumber,
      codec: attributes.get(`${kind}:${attr(element, 'mediaAttr')}`) ?? null,
      description: attr(element, 'description'),
    });
  }
  return out;
}

function trackNavigation(title: XmlElement, name: string): HdDvdTrackNav[] {
  const out: HdDvdTrackNav[] = [];
  for (const element of childrenNamed(childNamed(title, 'TrackNavigationList') ?? title, name)) {
    const track = integer(attr(element, 'track'));
    if (track === null) continue;
    const language = /^([A-Za-z]{2,3})(:|$)/.exec(attr(element, 'langcode') ?? '')?.[1]?.toLowerCase() ?? null;
    out.push({ track, language, selectable: attr(element, 'selectable') !== 'false' });
  }
  return out;
}

/** What `read` gives, or null when it meets something of the playlist it cannot read. */
function readable<T>(read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    if (error instanceof HdDvdParseError) return null;
    throw error;
  }
}

function parseTitle(element: XmlElement, number: number, attributes: Attributes): HdDvdTitle {
  const what = number === 0 ? 'first-play title' : `title ${number}`;
  const clips: HdDvdClip[] = [];
  for (const clip of childrenNamed(element, 'PrimaryAudioVideoClip')) {
    const map = mapPath(attr(clip, 'src'));
    if (map === null) continue;
    const video = childNamed(clip, 'Video');
    clips.push({
      map,
      beginUs: time(attr(clip, 'titleTimeBegin'), `${what} clip begin`),
      endUs: time(attr(clip, 'titleTimeEnd'), `${what} clip end`),
      clipBeginUs: attr(clip, 'clipTimeBegin') === null ? 0 : time(attr(clip, 'clipTimeBegin'), `${what} clip offset`),
      seamless: attr(clip, 'seamless') === 'true',
      video: video ? (attributes.get(`Video:${attr(video, 'mediaAttr')}`) ?? null) : null,
      audio: streams(clip, 'Audio', 'Audio', attributes),
      subtitles: streams(clip, 'Subtitle', 'Subpicture', attributes),
    });
  }
  clips.sort((a, b) => a.beginUs - b.beginUs);
  return {
    number,
    id: attr(element, 'id'),
    displayName: attr(element, 'displayName'),
    durationUs: time(attr(element, 'titleDuration'), `${what} duration`),
    onEnd: attr(element, 'onEnd'),
    clips,
    // a chapter whose time cannot be read is dropped, the title kept
    chapters: childrenNamed(childNamed(element, 'ChapterList') ?? { name: '', attributes: {}, children: [], text: '' }, 'Chapter').flatMap((chapter) => {
      const startUs = readable(() => time(attr(chapter, 'titleTimeBegin'), `${what} chapter`));
      return startUs === null ? [] : [{ name: attr(chapter, 'displayName'), startUs }];
    }),
    audio: trackNavigation(element, 'AudioTrack'),
    subtitles: trackNavigation(element, 'SubtitleTrack'),
  };
}

/**
 * Parses a playlist file's bytes (UTF-8 or UTF-16, with or without a byte order mark). Elements and attributes it
 * does not know are ignored, so another studio's playlist still lists its titles; a clip whose `src` is not on
 * the disc is left out of its title, a title with a time it cannot read is left out (`unreadTitles`), and so is such
 * a chapter. Throws `HdDvdParseError` for a playlist with no title it can read, or one that is not a playlist.
 * @example ../examples/parse-playlist.ts#parse
 */
export function parsePlaylist(bytes: Uint8Array): HdDvdPlaylist {
  let root: XmlElement;
  try {
    root = parseXml(decodeText(bytes));
  } catch (error) {
    if (error instanceof XmlError) throw new HdDvdParseError(`playlist: ${error.message}`);
    throw error;
  }
  if (local(root.name) !== 'Playlist') throw new HdDvdParseError(`playlist: the root element is <${root.name}>`);
  const titleSet = childNamed(root, 'TitleSet');
  if (!titleSet) throw new HdDvdParseError('playlist: no TitleSet');
  const timeBase = attr(titleSet, 'timeBase') ?? '60fps';
  if (timeBase !== '60fps') throw new HdDvdParseError(`playlist: time base ${timeBase} is not supported`);

  const attributes = mediaAttributes(root);
  // a title with a time that cannot be read is left out, so the disc's other titles still play
  const titles: HdDvdTitle[] = [];
  const unreadTitles: number[] = [];
  for (const [index, element] of childrenNamed(titleSet, 'Title').entries()) {
    const number = integer(attr(element, 'titleNumber')) ?? index + 1;
    const title = readable(() => parseTitle(element, number, attributes));
    if (title) titles.push(title);
    else unreadTitles.push(number);
  }
  if (titles.length === 0) throw new HdDvdParseError(unreadTitles.length > 0 ? 'playlist: no title could be read' : 'playlist: no title');
  titles.sort((a, b) => a.number - b.number);
  const first = childNamed(titleSet, 'FirstPlayTitle');
  const size = /^(\d+)x(\d+)$/.exec(attr(childNamed(childNamed(root, 'Configuration') ?? root, 'Aperture') ?? root, 'size') ?? '');
  return {
    titles,
    firstPlay: first ? readable(() => parseTitle(first, 0, attributes)) : null,
    aperture: size ? { width: Number(size[1]), height: Number(size[2]) } : null,
    unreadTitles: unreadTitles.sort((a, b) => a - b),
  };
}
