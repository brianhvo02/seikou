// SPDX-License-Identifier: LGPL-3.0-or-later
// What the DVD virtual machine hands its navigator: where the player is, and where a command sends it.
import type { DvdMenuType } from '../ifo/pgc';

/** A navigation domain: the first-play PGC, the VMG menus, a title set's menus, or a title. @internal */
export type DvdDomain = 'fp' | 'vmgm' | 'vtsm' | 'tt';

/** A menu a jump or call names by its menu id (2 title, 3 root, 4 subpicture, 5 audio, 6 angle, 7 chapter). @internal */
export type DvdMenuId = Exclude<DvdMenuType, null>;

/** Where the player is, as the navigator tells the VM, so relative links and SPRM 4 to 7 make sense. @internal */
export interface DvdLocation {
  /** The domain. */
  readonly domain: DvdDomain;
  /** The title set (0 in the first-play PGC and the VMG menus). */
  readonly vts: number;
  /** The title number on the disc (SPRM 4, kept while in a menu). */
  readonly title: number;
  /** The title number within its title set (SPRM 5). */
  readonly vtsTitle: number;
  /** The PGC number within the domain (SPRM 6 in a title). */
  readonly pgc: number;
  /** The program number within the PGC. */
  readonly program: number;
  /** The cell number within the PGC. */
  readonly cell: number;
  /** The chapter (PTT) number for SPRM 7; the program number when absent. */
  readonly chapter?: number;
  /** The PGC's next PGC number, 0 or absent for none. */
  readonly nextPgc?: number;
  /** The PGC's previous PGC number, 0 or absent for none. */
  readonly prevPgc?: number;
  /** The PGC's go-up PGC number, 0 or absent for none. */
  readonly goUpPgc?: number;
}

/** What a CallSS left behind, for RSM to go back to. @internal */
export interface DvdResume {
  /** Where the title was when it called the menu. */
  readonly location: DvdLocation;
  /** The cell to restart at, or 0 to go on from where the call was made. */
  readonly resumeCell: number;
  /** SPRM 4 to 8 at the call. */
  readonly registers: readonly number[];
}

/** A link within the current domain. `button`, when present, is the button to highlight (already in SPRM 8). @internal */
export type LinkTarget =
  | { readonly kind: 'cell'; readonly cell: number; readonly button?: number }
  | { readonly kind: 'program'; readonly program: number; readonly button?: number }
  | { readonly kind: 'pgc'; readonly pgc: number; readonly button?: number }
  | { readonly kind: 'ptt'; readonly ptt: number; readonly button?: number }
  /** The current PGC's post commands. */
  | { readonly kind: 'tail'; readonly button?: number }
  /** Back to the title a CallSS left (the VM has already restored SPRM 4 to 8 and its location). */
  | { readonly kind: 'resume'; readonly resume: DvdResume };

/** Where a CallSS may go. @internal */
export type DvdCallTarget =
  | { readonly kind: 'firstPlay' }
  | { readonly kind: 'vmgMenu'; readonly menu: DvdMenuId }
  | { readonly kind: 'vmgPgc'; readonly pgc: number }
  | { readonly kind: 'vtsMenu'; readonly vts: number; readonly vtsTitle: number; readonly menu: DvdMenuId };

/** A jump or call to another domain. @internal */
export type JumpTarget =
  /** A title by its number on the disc (JumpTT). */
  | { readonly kind: 'title'; readonly title: number }
  /** A title within the current title set (JumpVTS_TT). */
  | { readonly kind: 'vtsTitle'; readonly vtsTitle: number }
  /** A chapter of a title within the current title set (JumpVTS_PTT). */
  | { readonly kind: 'vtsPtt'; readonly vtsTitle: number; readonly ptt: number }
  /** A JumpSS. */
  | DvdCallTarget
  /** A CallSS: the VM has kept the resume information when called from a title. */
  | { readonly kind: 'call'; readonly to: DvdCallTarget; readonly resumeCell: number };

/** How a run of commands ended. @internal */
export type VmResult =
  /** The end of the list, or a Break: the navigator goes on as the PGC says. */
  | { readonly kind: 'next' }
  | { readonly kind: 'link'; readonly target: LinkTarget }
  | { readonly kind: 'jump'; readonly target: JumpTarget }
  /** Exit: playback stops. */
  | { readonly kind: 'exit' }
  /** A command the VM can't run; the navigator decides what to do. */
  | { readonly kind: 'error'; readonly message: string };
