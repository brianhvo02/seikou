// SPDX-License-Identifier: LGPL-3.0-or-later

/**
 * Japanese Blu-ray catalogue prefixes. A prefix present here means a Japanese release; its value is the publisher
 * where that is verified, else null (the prefix is known, the publisher is not named).
 * @internal
 */
export const CATALOGUE_PUBLISHERS: Readonly<Record<string, string | null>> = {
  ANXX: 'Aniplex',
  ANZX: 'Aniplex',
  BCXA: null,
  BCXE: null,
  BCXP: null,
  EYXA: null,
  GNXA: 'Geneon Universal Entertainment',
  GNXX: 'Geneon Universal Entertainment',
  HPXR: null,
  KAXA: null,
  KAXX: null,
  KIXA: 'King Records',
  KIXM: null,
  NSBS: null,
  PCXE: 'Pony Canyon',
  PCXG: 'Pony Canyon',
  PCXP: 'Pony Canyon',
  SHBR: 'Shochiku',
  TBR: 'Toho',
  TCBD: 'TC Entertainment',
  VPXF: 'VAP',
  VPXY: 'VAP',
  ZMXZ: null,
};
