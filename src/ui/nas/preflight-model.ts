// SPDX-License-Identifier: LGPL-3.0-or-later
import { discKeyOf } from '@seikou/nas/disc-key';
import type { ContinueItem, DiscManifest, DiscPlaces, LevelId, LevelInfo, PlaybackPlace } from '@seikou/nas/nas-api';
import type { StartPoint } from '@seikou/engine/protocol';
import type { LaunchSettings } from '../place-saver';
import type { VideoCaps } from '../video-caps';
import { bufferPlan, playlistFacts, type BufferPlan } from './buffer-model';
import { ORIGINAL_ONLY, levelAudio, placeAudioHint, preflightLevelState, type WasmPlayability } from './level-model';
import { mainPlaylist, mainPlaylistId, playlistOf, wasmVideoCoding } from './library-model';
import { carriedSettings, playlistsOf, resumeOffer, startFromBeginning, type EpisodePart, type ResumeOffer } from './resume-model';

/**
 * What the pre-flight of a NAS disc decides, pure: `preflightView` derives what it shows and asks for from what is known
 * so far, and the launch functions say where each of its buttons opens the disc.
 */

/** What is known so far about a disc about to play: what was asked for, the NAS's answers and this device's. */
export interface PreflightInputs {
  readonly discId: string;
  /** An episode's or a link's playlist; undefined to play the disc as it starts. */
  readonly playlistId: string | undefined;
  /** For an episode that is one part of `playlistId` (a play-all): the part. */
  readonly part: EpisodePart | undefined;
  /** A play link's time in the playlist, in seconds. */
  readonly startTimeS: number | undefined;
  /** From a Continue watching card: the place is offered even with `startTimeS` given. */
  readonly resume: boolean;
  /** The disc's manifest; null until it arrives. */
  readonly manifest: DiscManifest | null;
  /** This person's places on the disc; null for none, undefined while asked. */
  readonly stored: DiscPlaces | null | undefined;
  /** The Continue watching list; null when it could not be read, undefined while not answered. */
  readonly items: readonly ContinueItem[] | null | undefined;
  /** This connection's throughput; null when there is no measurement, undefined while probing. */
  readonly mbps: number | null | undefined;
  /** The disc's levels; undefined until asked. */
  readonly levels: readonly LevelInfo[] | undefined;
  /** What this device plays and shows; undefined until probed. */
  readonly caps: VideoCaps | undefined;
  /** How fast the app's own decoder runs here; null for a disc that needs none, undefined until known. */
  readonly wasm: WasmPlayability | null | undefined;
  /** The level the viewer picked; null while the automatic choice stands. */
  readonly picked: LevelId | null;
  /** The automatic level as first taken, which the caller keeps; null before then. */
  readonly auto: LevelId | null;
  /** The storage the read-ahead cache can use; undefined until estimated. */
  readonly quotaBytes: number | undefined;
  /** Whether this device can keep a read-ahead cache. */
  readonly canBuffer: boolean;
  /** The device's language, such as `en-GB`. */
  readonly language: string;
  /** Every wait asks first, none buffers silently (a test flag). */
  readonly askEveryWait?: boolean;
}

/** The original version of what plays: its length, its clips' bytes and its audio streams. */
export interface OriginalVersion {
  readonly durationS: number;
  readonly playlistBytes: number;
  readonly audio: readonly { language: string }[];
}

/** What plays at the selected level, set against this connection. */
export interface BufferNeed {
  readonly durationS: number;
  readonly playlistBytes: number;
  readonly connectionMbps: number;
}

/** What the pre-flight derives from its inputs. */
export interface PreflightView {
  /** The disc's link key; null until the manifest is in. */
  readonly discKey: string | null;
  /** What is offered for the disc's places. */
  readonly offer: ResumeOffer;
  /** Play has its own button: there is no place to ask about (none, or one near its start). */
  readonly playButton: boolean;
  /** A requested playlist with no place to resume: the Continue watching list is wanted, for the settings to carry over. */
  readonly wantsCarried: boolean;
  /** The places, and the Continue watching list when wanted, are in. */
  readonly placesReady: boolean;
  /** What plays: the requested playlist, else the place offered; undefined for the disc as it starts. */
  readonly launchPlaylist: string | undefined;
  /** The playlist the levels are asked for: what plays, else the main title. */
  readonly plannedPlaylist: string | null;
  /**
   * The original version of what plays (else of the main title); null without a playlist. The same object for the same
   * manifest and `launchPlaylist`.
   */
  readonly original: OriginalVersion | null;
  /** The original's average rate; 0 when unknown. */
  readonly originalMbps: number;
  /** The audio stream a level request asks for, 1-based. */
  readonly levelAudio: number;
  /** The main title's video that plays through the app's own decoder; null for any other. */
  readonly wasmCoding: 'mpeg2' | 'vc1' | null;
  /** The video decodes here, but too slowly for Original. */
  readonly originalSlow: boolean;
  /** The speed probe, or the levels request it feeds, is still out. */
  readonly checkingDevice: boolean;
  /** Whether enough is known to choose a level, and the choice (see `preflightLevelState`). */
  readonly levelState: ReturnType<typeof preflightLevelState>;
  /** The disc's levels; `ORIGINAL_ONLY` until they are in. */
  readonly levelList: readonly LevelInfo[];
  /** Play can open: a level is chosen and can play, or the disc has no playlist to ask levels for. */
  readonly levelsKnown: boolean;
  /** The level Play opens. */
  readonly selected: LevelInfo;
  /**
   * What plays at the selected level against this connection; null until both are known. The same object while the
   * original, the selected level and the connection are the same.
   */
  readonly need: BufferNeed | null;
  /** The connection is slower than the title, and this device can't keep a read-ahead cache. */
  readonly cannotBuffer: boolean;
  /** The connection is slower than the title and the device can buffer: the storage estimate is wanted. */
  readonly needsStorage: boolean;
  /** What Play does about waiting; null while unknown, or when the device can't buffer (Play then plays at once). */
  readonly plan: BufferPlan | null;
  /** The storage estimate is wanted and not in yet. */
  readonly estimating: boolean;
}

/** Where a launch opens the disc (undefined: as the disc starts), and the settings the player applies once it plays. */
export interface Launch {
  readonly start: StartPoint | undefined;
  readonly settings: LaunchSettings | undefined;
}

const NO_OFFER: ResumeOffer = { kind: 'none' };

interface ManifestFacts {
  readonly discKey: string;
  readonly playlists: ReturnType<typeof playlistsOf>;
  readonly wasmCoding: 'mpeg2' | 'vc1' | null;
  readonly mainPlaylistId: string | null;
  /** By the playlist asked for (undefined: the main title). */
  readonly originals: Map<string | undefined, OriginalVersion | null>;
}

/** What each manifest says, read once: a view is derived again on every change of its inputs. */
const manifestFacts = new WeakMap<DiscManifest, Map<string, ManifestFacts>>();

function factsOf(discId: string, manifest: DiscManifest): ManifestFacts {
  let byDisc = manifestFacts.get(manifest);
  if (!byDisc) manifestFacts.set(manifest, (byDisc = new Map()));
  let facts = byDisc.get(discId);
  if (!facts) {
    facts = {
      discKey: discKeyOf(discId, manifest.files),
      playlists: playlistsOf(manifest),
      wasmCoding: wasmVideoCoding(manifest),
      mainPlaylistId: mainPlaylistId(manifest),
      originals: new Map(),
    };
    byDisc.set(discId, facts);
  }
  return facts;
}

function originalOf(manifest: DiscManifest, facts: ManifestFacts, launchPlaylist: string | undefined): OriginalVersion | null {
  let original = facts.originals.get(launchPlaylist);
  if (original !== undefined) return original;
  const playlist = (launchPlaylist !== undefined ? playlistOf(manifest, launchPlaylist) : null) ?? mainPlaylist(manifest);
  if (playlist) {
    const sizes = new Map(manifest.files.map((f) => [f.path, f.size]));
    original = { ...playlistFacts(playlist.playItems, sizes), audio: (playlist.playItems[0]?.stn.audio ?? []).map((a) => ({ language: a.lang })) };
  } else {
    original = null;
  }
  facts.originals.set(launchPlaylist, original);
  return original;
}

const needs = new WeakMap<OriginalVersion, { readonly selected: LevelInfo; readonly need: BufferNeed }>();

function needOf(original: OriginalVersion, selected: LevelInfo, mbps: number): BufferNeed {
  const last = needs.get(original);
  if (last && last.selected === selected && last.need.connectionMbps === mbps) return last.need;
  const playlistBytes = selected.level === 'original' ? original.playlistBytes : ((selected.budgetMbps * 1e6) / 8) * original.durationS;
  const need = { durationS: original.durationS, playlistBytes, connectionMbps: mbps };
  needs.set(original, { selected, need });
  return need;
}

/** What the pre-flight knows and decides from `i` (see `PreflightView`). */
export function preflightView(i: PreflightInputs): PreflightView {
  const { manifest, stored, mbps, levels, caps, wasm } = i;
  const facts = manifest ? factsOf(i.discId, manifest) : null;
  // A play link's own time names where to play: no question then, unless it comes from a Continue watching card.
  const offers = i.startTimeS === undefined || i.resume;
  const offer = offers && stored !== undefined && facts !== null ? resumeOffer(stored, i.playlistId ?? null, facts.playlists, i.part) : NO_OFFER;
  const wantsCarried = i.playlistId !== undefined && stored !== undefined && offer.kind === 'none';
  const playButton = offer.kind === 'none' || offer.kind === 'short';
  const placesReady = stored !== undefined && (!wantsCarried || i.items !== undefined);
  const launchPlaylist = i.playlistId ?? (offer.kind === 'none' || (offer.kind === 'short' && offer.start === null) ? undefined : offer.place.playlistId);

  const original = manifest && facts ? originalOf(manifest, facts, launchPlaylist) : null;
  const plannedPlaylist = launchPlaylist ?? facts?.mainPlaylistId ?? null;
  // A place's audio once the places are in (its PSR1 on its own playlist, its language on another), else the device's.
  const hint = placeAudioHint(placesReady && offer.kind !== 'none' ? offer.place : null, plannedPlaylist);
  const audio = levelAudio(original?.audio ?? [], { ...(hint.psr1 !== undefined ? { psr1: hint.psr1 } : {}), ...(hint.audioLanguage ? { audioLanguage: hint.audioLanguage } : {}), language: i.language });

  const wasmCoding = facts?.wasmCoding ?? null;
  const originalSlow = wasmCoding !== null && wasm?.[wasmCoding] === 'slow';
  const levelList = levels ?? ORIGINAL_ONLY;
  const checkingDevice = wasmCoding !== null && (wasm === undefined || (original !== null && levels === undefined));
  const originalMbps = original && original.durationS > 0 ? (original.playlistBytes * 8) / original.durationS / 1e6 : 0;
  const levelState = preflightLevelState({ levels, connectionMbps: mbps, caps, originalMbps, originalSlow });
  // Some level can play: an MPEG-2 or VC-1 disc whose levels are all busy has none (Original would have no picture).
  const levelsKnown = (i.auto !== null && levelState.playable) || (manifest !== null && original === null);
  const usable = (id: LevelId | null): LevelInfo | undefined => levelList.find((l) => l.level === id && l.available);
  const selected = usable(i.picked) ?? usable(i.auto) ?? usable(levelState.auto) ?? levelList.find((l) => l.available) ?? levelList.find((l) => l.level === (levelState.auto ?? 'original')) ?? ORIGINAL_ONLY[0]!;

  const need = original && typeof mbps === 'number' ? needOf(original, selected, mbps) : null;
  // Whether the connection keeps up, before the storage is asked for (persist() can prompt).
  const keepsUp = need !== null && bufferPlan({ ...need, quotaBytes: Infinity }).kind === 'play';
  const cannotBuffer = need !== null && !keepsUp && !i.canBuffer;
  const needsStorage = need !== null && !keepsUp && !cannotBuffer;
  const estimating = needsStorage && i.quotaBytes === undefined;
  const plan: BufferPlan | null =
    need === null ? (mbps === null ? { kind: 'play' } : null) : keepsUp ? { kind: 'play' } : cannotBuffer || i.quotaBytes === undefined ? null : bufferPlan({ ...need, quotaBytes: i.quotaBytes, ...(i.askEveryWait ? { silentBelowS: 0 } : {}) });

  return {
    discKey: facts?.discKey ?? null, offer, playButton, wantsCarried, placesReady, launchPlaylist, plannedPlaylist,
    original, originalMbps, levelAudio: audio, wasmCoding, originalSlow, checkingDevice, levelState, levelList,
    levelsKnown, selected, need, cannotBuffer, needsStorage, plan, estimating,
  };
}

/**
 * The requested playlist (at a link's time, else at its part's start) or the disc as it starts, with any settings
 * carried over.
 */
export function plainLaunch(i: PreflightInputs): Launch {
  const { playlistId } = i;
  // A playlist (an episode, a play link) opens the disc there, in the engine: First Play never runs first.
  const start: StartPoint | undefined = playlistId === undefined ? undefined : { playlistId, timeUs: (i.startTimeS ?? i.part?.startS ?? 0) * 1e6, hdmv: null, playback: null };
  const carried = playlistId === undefined ? null : carriedSettings(i.items ?? null, i.discId, playlistId, i.stored ?? null);
  return { start, settings: carried ? { settings: carried, byLanguage: true } : undefined };
}

/** Resume: the place's own playlist, time and registers, with its settings; a plain launch when none is offered. */
export function resumeLaunch(i: PreflightInputs, v: PreflightView): Launch {
  const { offer } = v;
  return offer.kind === 'ask' ? { start: offer.start, settings: { settings: offer.place.settings, byLanguage: false } } : plainLaunch(i);
}

/** Play's own button: a place near its start plays its playlist from 0 with its settings; else a plain launch. */
export function playLaunch(i: PreflightInputs, v: PreflightView): Launch {
  const { offer } = v;
  return offer.kind === 'short' && offer.start !== null ? { start: offer.start, settings: { settings: offer.place.settings, byLanguage: false } } : plainLaunch(i);
}

/**
 * Start from beginning: a requested playlist from 0 (from its part's start) with the place's settings, else the disc as
 * it starts (First Play), carrying nothing. `forget` is then the place offered, which the caller drops so the disc
 * doesn't offer it again.
 */
export function startOverLaunch(i: PreflightInputs, v: PreflightView): Launch & { readonly forget?: PlaybackPlace } {
  const { offer } = v;
  if (offer.kind === 'none') return plainLaunch(i);
  const start = startFromBeginning(offer.place, i.playlistId ?? null, i.part);
  if (start !== null) return { start, settings: { settings: offer.place.settings, byLanguage: false } };
  return { start: undefined, settings: undefined, forget: offer.place };
}
