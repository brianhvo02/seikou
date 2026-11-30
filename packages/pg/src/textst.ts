/*
 * Ported from libbluray src/libbluray/decoders/textst.h
 * Copyright (C) 2013  Petri Hintukainen <phintuka@users.sourceforge.net>
 *
 * Ported to TypeScript and modified for Seikou, 2026.
 *
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import type { PgPaletteEntry } from './segments';

/**
 * A rectangle in pixels, libbluray `textst.h` `BD_TEXTST_RECT`: `xpos` and `ypos` of its top left corner, then
 * `width` and `height`.
 * @internal
 */
export interface TextStRect { readonly xpos: number; readonly ypos: number; readonly width: number; readonly height: number }

/**
 * One region style of a dialog style segment, libbluray `BD_TEXTST_REGION_STYLE` with its `BD_TEXTST_REGION_INFO`
 * flattened in: `region` is the region's rectangle on the plane and `backgroundColor` its palette entry id,
 * `textBox` the text's rectangle relative to the region. `textFlow`, `textHalign` and `textValign` are the
 * `BD_TEXTST_FLOW_*`, `HALIGN_*` and `VALIGN_*` codes; `fontColor` and `outlineColor` are palette entry ids and
 * `outlineThickness` a `BD_TEXTST_FONT_OUTLINE_*` code.
 * @internal
 */
export interface TextStRegionStyle {
  readonly regionStyleId: number;
  readonly region: TextStRect;
  readonly backgroundColor: number;
  readonly textBox: TextStRect;
  readonly textFlow: number;
  readonly textHalign: number;
  readonly textValign: number;
  readonly lineSpace: number;
  readonly fontIdRef: number;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly outlineBorder: boolean;
  readonly fontSize: number;
  readonly fontColor: number;
  readonly outlineColor: number;
  readonly outlineThickness: number;
}

/**
 * One user style of a dialog style segment, libbluray `BD_TEXTST_USER_STYLE`: the deltas a viewer's style choice
 * adds to a region style (positions and sizes in pixels, font size and line space in their own units).
 * @internal
 */
export interface TextStUserStyle {
  readonly userStyleId: number;
  readonly regionHposDelta: number;
  readonly regionVposDelta: number;
  readonly textBoxHposDelta: number;
  readonly textBoxVposDelta: number;
  readonly textBoxWidthDelta: number;
  readonly textBoxHeightDelta: number;
  readonly fontSizeDelta: number;
  readonly lineSpaceDelta: number;
}

/**
 * One element of a dialog region's text data, libbluray `BD_TEXTST_DATA`, told apart by `type`: `string` (the
 * text's bytes, in the stream's character code), `fontId`, `fontStyle`, `fontSize`, `fontColor` (a palette entry
 * id), `newline` and `resetStyle`.
 * @internal
 */
export type TextStData =
  | { readonly type: 'string'; readonly bytes: Uint8Array }
  | { readonly type: 'fontId'; readonly fontIdRef: number }
  | {
      readonly type: 'fontStyle'; readonly bold: boolean; readonly italic: boolean; readonly outlineBorder: boolean;
      readonly outlineColor: number; readonly outlineThickness: number;
    }
  | { readonly type: 'fontSize'; readonly fontSize: number }
  | { readonly type: 'fontColor'; readonly fontColor: number }
  | { readonly type: 'newline' }
  | { readonly type: 'resetStyle' };

/**
 * One region of a dialog presentation, libbluray `BD_TEXTST_DIALOG_REGION`: the region style it uses, its
 * `elems` in order and `lineCount`, the lines it holds (1 plus the newlines).
 * @internal
 */
export interface TextStDialogRegion {
  readonly continuousPresent: boolean;
  readonly forcedOn: boolean;
  readonly regionStyleIdRef: number;
  readonly elems: readonly TextStData[];
  readonly lineCount: number;
}

/**
 * A dialog style segment, libbluray `BD_TEXTST_DIALOG_STYLE`: the styles and the 256-entry palette the stream's
 * dialogs draw with (entries the segment doesn't list are zero), and `totalDialog`, the number of dialog
 * presentation segments that follow (read by `graphics_processor.c`).
 * @internal
 */
export interface TextStDialogStyle {
  readonly playerStyleFlag: boolean;
  readonly regionStyles: readonly TextStRegionStyle[];
  readonly userStyles: readonly TextStUserStyle[];
  readonly palette: readonly PgPaletteEntry[];
  readonly totalDialog: number;
}

/** A palette entry with the id (index) the segment listed it under. @internal */
export interface TextStPaletteUpdateEntry extends PgPaletteEntry { readonly id: number }

/**
 * A dialog presentation segment, libbluray `BD_TEXTST_DIALOG_PRESENTATION`: `startPts` and `endPts` in 90 kHz
 * ticks (33 bits) and its (at most two) `regions`. `paletteUpdate` holds only the entries the segment lists, by
 * id, or null when it has no palette update; `paletteUpdateFull` is the same as libbluray holds it, 256
 * entries with every unlisted one zero (null likewise).
 * @internal
 */
export interface TextStDialog {
  readonly startPts: number;
  readonly endPts: number;
  readonly paletteUpdate: readonly TextStPaletteUpdateEntry[] | null;
  readonly paletteUpdateFull: readonly PgPaletteEntry[] | null;
  readonly regions: readonly TextStDialogRegion[];
}
