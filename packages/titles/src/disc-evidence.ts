import type { DynamicRange } from '@seikou/nas/dynamic-range';

/** What a disc's files and path say about it, read once per new or changed disc for the title matcher. */
export interface DiscEvidence {
  readonly discId: string;
  readonly path: string; // root-relative, as DiscEntry.path
  readonly fingerprint: string | null; // contentHash
  readonly discTitles: readonly { readonly lang: string; readonly name: string }[]; // bdmt di:name per language
  readonly segments: readonly string[]; // folder names from below the root down to the disc folder or ISO file name
  readonly catalogueNumbers: readonly string[];
  /**
   * The disc's playlists. `items` is each play item's length in seconds, in step with `clips`, and `marks` each
   * chapter's start in seconds on the playlist's own time: what tells the episodes inside a play-all apart. Both are
   * absent from a disc that is no Blu-ray and from evidence cached before they were recorded, which is read again.
   */
  readonly playlists: readonly {
    readonly id: string;
    readonly durationS: number;
    readonly chapters: number;
    readonly clips: readonly string[];
    readonly items?: readonly number[];
    readonly marks?: readonly number[];
  }[];
  /** The main title's HDR format from its clips' CLPI (`dv`, `hdr10plus`, `hdr10`), null for SDR or when unread. */
  readonly dynamicRange: DynamicRange | null;
  /**
   * The ISO 639-2 codes of the audio and subtitle (PG and text) streams of a Blu-ray's main title, or of another
   * disc's longest title, in stream order; null when unread, so cached evidence without it is read again.
   */
  readonly languages: { readonly audio: readonly string[]; readonly subtitles: readonly string[] } | null;
  /**
   * Set on a Blu-ray whose `languages` are its main title's. Evidence cached without it took them from the longest
   * playlist, and is read again.
   */
  readonly languagesFrom?: 'main-title';
  /**
   * Whether the disc holds a 3D picture: a Blu-ray with stereoscopic streams (`BDMV/STREAM/SSIF`). Absent only from
   * evidence cached before it was recorded, which is read again.
   */
  readonly threeD?: boolean;
  /**
   * `dvd` for a DVD-Video disc and `hddvd` for an HD DVD, whose `playlists` are their titles (`T01` on); `vcd` for a
   * Video CD and `svcd` for a Super Video CD, whose `playlists` are their tracks (`T02` on); `sacd` for a Super Audio
   * CD image, whose `playlists` are its album (`A01`, and `A02` for a second area that doesn't line up); absent for a
   * Blu-ray.
   */
  readonly format?: 'dvd' | 'hddvd' | 'vcd' | 'svcd' | 'sacd';
}
