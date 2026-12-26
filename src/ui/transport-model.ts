// SPDX-License-Identifier: LGPL-3.0-or-later
/** What the transport controls say and do, pure: whether the film plays, which disc operation a press needs, and the speed. */
import type { UoOp } from '@seikou/engine/hdmv/uo-mask';
import type { PlayerSnapshot } from '@seikou/engine/controller/player-controller';

/** Why a control the disc masks is greyed. */
export const MASKED_TEXT = "The disc doesn't allow this here";

type Transporting = Pick<PlayerSnapshot, 'engineState' | 'stillHeld' | 'scanRate'>;

/** Whether the film counts as playing, as the Play button shows it: still true during a fast forward or reverse; only slow motion and a held still make it false while it plays or buffers. */
export function isPlaying(s: Transporting): boolean {
  // a held still shows Play, which releases it; slow motion shows Play too, which returns to normal speed
  return (s.engineState === 'playing' || s.engineState === 'buffering') && !s.stillHeld && !speed(s.scanRate)?.slow;
}

/** The disc operation a press of Play/Pause needs now; null for none. */
export function playOperation(s: Transporting): UoOp | null {
  // Play during a fast forward or reverse only ends it
  if (s.scanRate !== 0) return null;
  if (isPlaying(s)) return 'pauseOn';
  if (s.engineState === 'paused') return 'pauseOff';
  return s.stillHeld ? 'stillOff' : null;
}

/** The disc operation the Pop-up button needs: closing a pop-up that is up, or opening one. */
export function popupOperation(s: Pick<PlayerSnapshot, 'menuActive' | 'popupAvailable'>): UoOp {
  return s.menuActive && s.popupAvailable ? 'popupOff' : 'popupOn';
}

/** A rate other than normal, in words: `×8`, or `×1/4` in slow motion; null at no such rate (`scanRate` 0). */
export function speed(scanRate: number): { readonly forward: boolean; readonly slow: boolean; readonly rate: string } | null {
  if (scanRate === 0) return null;
  const slow = scanRate > 0 && scanRate < 1;
  return { forward: scanRate > 0, slow, rate: slow ? `×1/${Math.round(1 / scanRate)}` : `×${Math.abs(scanRate)}` };
}

/** How long a committed seek keeps the marker at its target if the player never reports getting there. */
export const SEEK_SETTLE_MS = 3000;
/** The player's time counts as having reached a committed target within this distance. */
export const SEEK_REACHED_US = 1_000_000;

/** Whether a seek to `targetUs`, committed `sinceMs` ago, no longer holds the marker: the player is there, or took too long. */
export function seekSettled(targetUs: number, timeUs: number, sinceMs: number): boolean {
  return Math.abs(timeUs - targetUs) < SEEK_REACHED_US || sinceMs >= SEEK_SETTLE_MS;
}
