// SPDX-License-Identifier: LGPL-3.0-or-later
import type { OffsetMetadata } from '@seikou/bdmv/codecs/offset-metadata';

/** Groups kept: about four minutes of film at a group a second. */
const MAX_GROUPS = 256;

/**
 * The depth offsets of a 3D playlist as they were read: each group of pictures brings its own (in the dependent
 * view's first unit of the group), and a subtitle's offset at a time is its sequence's value for the picture that
 * time falls in.
 */
export class StereoOffsets {
  /** Groups by the time of their first picture, ascending. */
  private readonly groups: { readonly startUs: number; readonly meta: OffsetMetadata }[] = [];

  /** `frameUs`: how long a picture shows. */
  constructor(private readonly frameUs: number) {}

  /** How many groups are held. */
  get size(): number {
    return this.groups.length;
  }

  /**
   * The offsets of the group whose first picture shows at `startUs`; a group already held for that time is replaced.
   * Past MAX_GROUPS, the groups farthest in time from this one are dropped.
   */
  add(startUs: number, meta: OffsetMetadata): void {
    let at = this.groups.length;
    while (at > 0 && this.groups[at - 1]!.startUs > startUs) at--;
    if (at > 0 && this.groups[at - 1]!.startUs === startUs) this.groups[at - 1] = { startUs, meta };
    else this.groups.splice(at, 0, { startUs, meta });
    // over the limit, the groups farthest in time from the one just read go (after a seek back that is the far end)
    while (this.groups.length > MAX_GROUPS) {
      const first = this.groups[0]!.startUs;
      const last = this.groups[this.groups.length - 1]!.startUs;
      if (startUs - first >= last - startUs) this.groups.shift();
      else this.groups.pop();
    }
  }

  /**
   * The offset of `sequence` at `timeUs`, in pixels of a 1920-wide plane, positive in front of the screen: 0 before
   * the first group held, for a sequence the group lacks and for no sequence (null). Past a group's last picture its
   * last value holds until the next group.
   */
  at(timeUs: number, sequence: number | null): number {
    if (sequence === null) return 0;
    let found: (typeof this.groups)[number] | undefined;
    for (let i = this.groups.length - 1; i >= 0; i--) {
      if (this.groups[i]!.startUs <= timeUs) {
        found = this.groups[i];
        break;
      }
    }
    const values = found?.meta.sequences[sequence];
    if (!found || !values || values.length === 0) return 0;
    const frame = Math.min(values.length - 1, Math.max(0, Math.floor((timeUs - found.startUs) / this.frameUs)));
    return values[frame]!;
  }

  /** Forgets every group. */
  clear(): void {
    this.groups.length = 0;
  }
}
