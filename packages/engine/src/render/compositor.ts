import { PLANE_HEIGHT, PLANE_WIDTH } from '../bdj-provider';
import type { GraphicsPlaneReaderLike, ScreenRect, ShownStill, VideoArea } from '../bdj-types';
import type { OverlayPlane, PlaneColours } from '@seikou/pg';
import type { ShaderStage } from '../shaders/stage';
import { pqPixelColours, pqPlaneColours, type PixelColours } from './graphics-colour';
import { SDR_WHITE_NITS, toneMapPeak } from './tone-map';
import type { ToneMapper } from './tone-mapper';
import type { HdrOverlayPresenter } from './hdr-presenter';
import type { Rect, TextRenderOptions, TextRendererLike } from '@seikou/ass/host-types';
import { applyLumaKey, lumaReadable, readLuma } from '../pip/luma-key';
import type { PipRect } from '../pip/pip-window';
import type { StereoMode, VisualizerMode } from '../protocol';
import { stereoFrames } from '../decode/video-decoder';
import type { AnaglyphStage } from './anaglyph';
import type { VisualFrame } from '../visualizer/analysis';
import { drawBeam } from '../visualizer/beam';
import { BACKGROUND } from '../visualizer/palette';
import { ScoreView } from '../visualizer/score';

/**
 * The picture's sizes on the element path, from its init segment: the size it shows at (`width`, `height`, where
 * overlays are placed) and its coded size (`codedWidth`, `codedHeight`, ASS's storage size, as a frame's visible
 * size is on the canvas path).
 * @internal
 */
export interface ElementPictureSize {
  readonly width: number;
  readonly height: number;
  readonly codedWidth: number;
  readonly codedHeight: number;
}

export type { Rect, TextRendererLike };

/**
 * A picture the deinterlacer drew: its image (an ImageBitmap of its own at the stream's visible size, open until the
 * next picture is drawn, and the same bitmap every time the same picture is drawn again), the size it shows at, and
 * what it holds, so a shader set's result is reused while the same picture shows.
 * @internal
 */
export interface DrawnPicture {
  readonly image: ImageBitmap;
  readonly displayWidth: number;
  readonly displayHeight: number;
  /** Changes whenever another picture is drawn. */
  readonly key: object;
}

/**
 * The largest rectangle of the source's aspect ratio that fits inside the destination, centred and rounded to whole
 * pixels. Any non-positive size gives an empty rectangle at the origin.
 */
export function fitRect(srcW: number, srcH: number, dstW: number, dstH: number): Rect {
  if (!(srcW > 0 && srcH > 0 && dstW > 0 && dstH > 0)) return { x: 0, y: 0, width: 0, height: 0 };
  const scale = Math.min(dstW / srcW, dstH / srcH);
  const width = Math.round(srcW * scale);
  const height = Math.round(srcH * scale);
  return { x: Math.floor((dstW - width) / 2), y: Math.floor((dstH - height) / 2), width, height };
}

/**
 * What the player draws with: it owns the transferred canvas and paints the layers in order (background still, video,
 * PG, text, IG, BD-J plane). Methods marked optional are absent from the minimal fakes tests use. Runs in the engine
 * worker.
 */
export interface CompositorLike {
  /** Sets the canvas size in device pixels (at least 1×1). */
  resize(width: number, height: number): void;
  /**
   * Clears to black, draws the background still (if any), then the frame. In element mode (startPlaylist's `element`)
   * it clears to transparent and draws no video: the page's video element shows the picture under the canvas; the
   * background still is drawn only until the element shows a frame (elementFrameShown). The frame is a decoded one, or
   * a picture the deinterlacer drew.
   */
  drawVideo(frame: VideoFrame | DrawnPicture | null): void;
  /**
   * A playlist starts: the last frame's size is forgotten. With `picture` false (video the browser can't decode) text is
   * laid out over the 1920×1080 screen; otherwise none is drawn until the playlist's first frame. With `element` (the
   * picture's sizes), the page's video element shows the picture: the canvas is cleared to transparent, no video is
   * drawn, and text is laid out on the display size, with the coded size as ASS's storage size.
   */
  startPlaylist?(picture: boolean, opts?: StartPlaylistOptions): void;
  /**
   * In element mode, the page's video element shows the playlist's first frame: the BD-J background still, drawn until
   * then (it would cover the picture under the canvas), is not drawn again until the next startPlaylist.
   */
  elementFrameShown?(): void;
  /** In element mode, the picture's sizes changed (a new init segment): text is laid out on them from now on. */
  setElementSize?(size: ElementPictureSize): void;
  /**
   * The BD-J background still drawn under the video from the next drawVideo on (null: none), placed in its screen
   * rectangle of the 1920×1080 menu rectangle. The caller owns the image and closes it after replacing it here.
   */
  setBackground?(still: ShownStill | null): void;
  /**
   * Where a BD-J title has the video drawn from the next drawVideo on (null: the whole picture, fitted to the canvas):
   * its `clip` part of the picture, fitted into its `area` part of the 1920×1080 menu rectangle. In element mode the
   * page's video element is placed there only under HDR overlays, whole (no clip region); otherwise it fills the
   * screen.
   */
  setVideoArea?(area: VideoArea | null): void;
  /**
   * Draws the PG plane over the video just drawn: call it after every drawVideo, before drawIg. A plane marked
   * `fitVideo` (a DVD subpicture plane) is stretched over the video's display rectangle.
   */
  drawPg?(plane: OverlayPlane): void;
  /**
   * Draws a picture-in-picture window over the video just drawn, under PG: `frame` in `rect`, which is in pixels of
   * the main picture. With `lumaKey`, the frame's pixels whose luma is no higher are transparent; the key is read from
   * the frame's planes, which takes a moment, so a new frame shows at the draw after it was first handed in
   * (secondaryDirty says when). A frame whose planes can't be read is drawn whole.
   */
  drawSecondaryVideo?(frame: VideoFrame, rect: PipRect, lumaKey: number | null): void;
  /** A keyed picture-in-picture frame became ready since the last drawSecondaryVideo: a repaint shows it. */
  secondaryDirty?(): boolean;
  /** Draws text subtitles inside the video rectangle, after drawPg and before drawIg. */
  drawText?(renderer: TextRendererLike, timeUs: number, opts: TextRenderOptions): void;
  /** Draws the IG plane over the video (and PG) just drawn: call it after every drawVideo. */
  drawIg?(plane: OverlayPlane): void;
  /**
   * Draws the BD-J graphics plane over everything else (it takes the IG plane's place), scaled to the 1920×1080 menu
   * rectangle as IG is. Copies only what was published since the last draw (what the BD-J worker publishes while the
   * copy waits stays pending for the next draw).
   */
  drawBdj?(plane: GraphicsPlaneReaderLike): void;
  /** Forgets the BD-J plane (BD-J stopped): nothing of it is drawn again. */
  clearBdj?(): void;
  /** Bytes the compositor's copy of the BD-J plane takes (canvas and ImageData); 0 while it has none. */
  bdjBytes?(): number;
  /** Shades every video frame drawn from now on with the stage's set (null: draw frames as they are). */
  setShaderStage?(stage: ShaderStage | null): void;
  /** How the frame of a 3D pair is drawn from now on (`off`: its left view alone). */
  setStereoMode?(mode: StereoMode): void;
  /** The depth of the PG plane from the next drawPg on, in pixels of a 1920-wide plane, positive in front of the screen; it shows in the split 3D modes. */
  setPgOffset?(pixels: number): void;
  /**
   * The maximum content light level of the HDR stream now decoded, in cd/m² (null: it gives none): what the HDR to
   * SDR conversion of the canvas path takes as the stream's peak.
   */
  setHdrPeak?(maxCll: number | null): void;
  /**
   * The presenter of overlays over HDR video (null: none), with how it is used (`opts`). While the compositor is in
   * element mode for an HDR stream (startPlaylist's `hdr`) and has one, it draws its overlays on a layer of its own
   * covering only the overlay rectangle (the 1920×1080 menu rectangle and the picture's), the visible canvas keeps only
   * the BD-J background still (SDR, as it shows until the element's first frame), and present() shows the layer through
   * the presenter.
   */
  setHdrPresenter?(presenter: HdrOverlayPresenter | null, opts: HdrPresenterOptions): void;
  /** Ends a paint: in HDR overlay mode the layer just drawn goes to the presenter; otherwise nothing. */
  present?(): void;
  /** The overlays go through the HDR presenter now. */
  hdrActive?(): boolean;
  /** In HDR overlay mode, the layer's size in pixels; null outside it. */
  hdrLayerSize?(): { readonly width: number; readonly height: number } | null;
  /**
   * Draws the visualizer over the whole canvas in place of a picture (an album with none): `mode` from `frame` (null:
   * silence), Score at playlist time `timeS` in seconds; `off` leaves the background alone. `step` is the step down under
   * load: 1 or more halves the filaments and Score's history across, 2 also draws at half the resolution.
   */
  drawVisualizer?(mode: VisualizerMode, frame: VisualFrame | null, timeS: number, step: number): void;
  /** Empties Score's history (a seek, an area switch, another album): the old sound is not drawn at the new place. */
  clearVisualizer?(): void;
  /** Lets the visualizer's canvases go (the album stopped), their backing stores freed now; a later draw makes them again. */
  releaseVisualizer?(): void;
}

/**
 * How the compositor uses an HDR overlay presenter: the gain on the overlays' white (linear light), the largest layer in
 * pixels (a larger overlay rectangle is drawn smaller and stretched), and `place`, told where the layer goes over the
 * visible canvas (fractions of its width and height) whenever that changes, so the page can put the HDR canvas there.
 * `picture` is the picture's rectangle the same way, on whole canvas pixels (null: no picture size yet, or the layer
 * is gone): the page puts the video element there, because Chrome flashes white strips beside HDR video whose edges
 * fall between screen pixels under an HDR canvas. `up` is false when the layer is gone: the page hides the HDR canvas
 * then, because Safari 26 on a Mac paints a canvas that had a WebGPU context black even with nothing presented.
 * @internal
 */
export interface HdrPresenterOptions {
  readonly gain: number;
  readonly maxPixels: number;
  readonly place?: (rect: Rect, picture: Rect | null, up: boolean) => void;
}

/**
 * How a playlist starts on the compositor: `element`, the picture's sizes when the page's video element shows it, and
 * `hdr`, that element's stream is HDR.
 * @internal
 */
export interface StartPlaylistOptions {
  readonly element?: ElementPictureSize;
  readonly hdr?: boolean;
}

/** A plane's pixels at plane size, updated from its dirty rects. */
interface PlaneCanvas { readonly canvas: OffscreenCanvas; readonly ctx: OffscreenCanvasRenderingContext2D; readonly plane: OverlayPlane; colours: string | null }

/** The BD-J plane's pixels at plane size: one canvas and one ImageData, reused while BD-J runs. */
interface BdjCanvas {
  readonly canvas: OffscreenCanvas;
  readonly ctx: OffscreenCanvasRenderingContext2D;
  readonly image: ImageData;
  plane: GraphicsPlaneReaderLike | null;
  /** The key of the colours the image's pixels were converted with; null as the plane holds them. */
  colours: string | null;
}

/**
 * Draws planes onto the transferred canvas: the BD-J background still, video, then the PG overlay, then the IG
 * overlay, then the BD-J plane.
 */
export class Compositor implements CompositorLike {
  /** Where everything is drawn: the visible canvas, or in HDR overlay mode the layer. */
  private ctx: OffscreenCanvasRenderingContext2D;
  private readonly mainCtx: OffscreenCanvasRenderingContext2D;
  private hdrPresenter: HdrOverlayPresenter | null = null;
  private hdrOpts: HdrPresenterOptions = { gain: 1, maxPixels: Infinity };
  /** The BD-J background still was drawn on the visible canvas in HDR overlay mode, so it is cleared before the next. */
  private stillOnMain = false;
  /** The element's stream is HDR (startPlaylist's `hdr`). */
  private elementHdr = false;
  /**
   * The layer drawn in HDR overlay mode: the overlay rectangle of the visible canvas (`rect`, in its pixels) at `scale`,
   * its context transformed so everything draws at the visible canvas's coordinates; null outside it.
   */
  private layer: { readonly canvas: OffscreenCanvas; readonly ctx: OffscreenCanvasRenderingContext2D; rect: Rect | null; picture: Rect | null; canvasWidth: number; canvasHeight: number; scale: number } | null = null;
  private pg: PlaneCanvas | null = null;
  private ig: PlaneCanvas | null = null;
  private bdj: BdjCanvas | null = null;
  /** Display size of the last frame drawn: text is laid out in its fitted rectangle. */
  private frameSize: { readonly width: number; readonly height: number } | null = null;
  /** The picture-in-picture frame last keyed, on its own canvas. */
  private keyed: { readonly frame: VideoFrame; readonly canvas: OffscreenCanvas } | null = null;
  /** The frame whose key is being read. */
  private keying: VideoFrame | null = null;
  private keyedReady = false;
  /** This browser's decoded frames have no readable planes: windows are drawn without their key. */
  private keyUnreadable = false;
  /** Reads a frame's luma plane (a test replaces it). */
  readLuma: typeof readLuma = readLuma;
  /** The playlist has no picture (startPlaylist(false)): text goes over the 1920×1080 screen. */
  private noPicture = false;
  /** Storage (coded, visible) size of the last frame: ASS layout follows it for anamorphic video. */
  private storageSize: { readonly width: number; readonly height: number } | null = null;
  private stage: ShaderStage | null = null;
  /** Converts PQ frames to SDR before they are shaded and drawn; null leaves them to the browser. */
  private readonly toneMapper: ToneMapper | null;
  /** Mixes a 3D pair into one red and cyan picture; null where WebGL2 is not to be had. */
  private readonly anaglyph: AnaglyphStage | null;
  /** How a 3D pair is drawn. */
  private stereoMode: StereoMode = 'off';
  /** How far in front of the screen (behind it, negative) the PG plane sits, in pixels of a 1920-wide plane. */
  private pgOffset = 0;
  private hdrPeak: number | null = null;
  /** The last video frame drawn on the canvas was PQ: PG and IG palettes are then BT.2020 PQ too. */
  private pqVideo = false;
  private planeColoursValue: PlaneColours | null = null;
  /**
   * The video last shown was PQ, so a disc's Java graphics are BT.2020 PQ too. Unlike `pqVideo` it is kept between
   * playlists and while nothing plays: a menu's pictures are coded one way for the whole disc, and reading them
   * another way until the next frame would flash them dark.
   */
  private bdjPq = false;
  private pixelColoursValue: PixelColours | null = null;
  private background: ShownStill | null = null;
  /** Where a BD-J title has the video drawn (setVideoArea); null: fitted to the canvas. */
  private videoArea: VideoArea | null = null;
  /** The page's video element shows the picture (startPlaylist with `element`): clear to transparent, draw no video. */
  private element = false;
  /** In element mode, the page's video element shows a frame of this playlist: the background still is not drawn. */
  private elementShown = false;
  /** Score's view, with its history canvas; made at its first draw. */
  private score: ScoreView | null = null;
  /** The half-resolution canvas the visualizer is drawn on two steps down. */
  private visualizerLow: { readonly canvas: OffscreenCanvas; readonly ctx: OffscreenCanvasRenderingContext2D } | null = null;

  constructor(
    private readonly canvas: OffscreenCanvas,
    private readonly createCanvas: (width: number, height: number) => OffscreenCanvas = (w, h) => new OffscreenCanvas(w, h),
    options: { readonly toneMapper?: ToneMapper | null; readonly anaglyph?: AnaglyphStage | null } = {},
  ) {
    this.toneMapper = options.toneMapper ?? null;
    this.anaglyph = options.anaglyph ?? null;
    // with alpha, so the element path can clear to transparent; the canvas path fills opaque black under every frame
    const ctx = canvas.getContext('2d', { alpha: true });
    if (!ctx) throw new Error('2D canvas context is unavailable');
    this.ctx = this.mainCtx = ctx;
  }

  resize(width: number, height: number): void {
    this.canvas.width = Math.max(1, Math.round(width));
    this.canvas.height = Math.max(1, Math.round(height));
    this.layoutLayer();
  }

  setHdrPresenter(presenter: HdrOverlayPresenter | null, opts: HdrPresenterOptions): void {
    const maxChanged = opts.maxPixels !== this.hdrOpts.maxPixels;
    this.hdrOpts = opts;
    if (presenter === this.hdrPresenter) {
      if (maxChanged) this.layoutLayer();
      return;
    }
    // the one taken away shows nothing from now on
    if (this.layer) this.hdrPresenter?.clear();
    this.hdrPresenter = presenter;
    this.updateTarget();
  }

  hdrActive(): boolean {
    return this.layer !== null;
  }

  hdrLayerSize(): { readonly width: number; readonly height: number } | null {
    return this.layer ? { width: this.layer.canvas.width, height: this.layer.canvas.height } : null;
  }

  present(): void {
    if (this.layer) this.hdrPresenter?.present(this.layer.canvas, this.hdrOpts.gain);
  }

  /**
   * Sizes the layer to the overlay rectangle (the menu rectangle, and the picture's when there is one), scaled down to
   * the largest layer allowed, and tells `place` where it goes when that changed.
   */
  private layoutLayer(): void {
    const l = this.layer;
    if (!l) return;
    const cw = this.canvas.width;
    const ch = this.canvas.height;
    let r = fitRect(PLANE_WIDTH, PLANE_HEIGHT, cw, ch);
    let picture: Rect | null = null;
    if (this.frameSize) {
      // where the page puts its video element: a BD-J title's video area too (its clip region is not applied there)
      const f = this.placeVideo(this.frameSize.width, this.frameSize.height).rect;
      if (f.width > 0 && f.height > 0) picture = f;
      const x = Math.min(r.x, f.x);
      const y = Math.min(r.y, f.y);
      r = { x, y, width: Math.max(r.x + r.width, f.x + f.width) - x, height: Math.max(r.y + r.height, f.y + f.height) - y };
    }
    if (r.width <= 0 || r.height <= 0) r = { x: 0, y: 0, width: Math.max(1, cw), height: Math.max(1, ch) };
    const scale = Math.min(1, Math.sqrt(this.hdrOpts.maxPixels / (r.width * r.height)));
    const width = Math.max(1, Math.round(r.width * scale));
    const height = Math.max(1, Math.round(r.height * scale));
    if (l.canvas.width !== width) l.canvas.width = width;
    if (l.canvas.height !== height) l.canvas.height = height;
    // a canvas's size change resets its transform: set every time
    l.ctx.setTransform(width / r.width, 0, 0, height / r.height, (-r.x * width) / r.width, (-r.y * height) / r.height);
    l.scale = scale;
    const same = (p: Rect | null, q: Rect | null): boolean => p === q || (p !== null && q !== null && p.x === q.x && p.y === q.y && p.width === q.width && p.height === q.height);
    const share = (q: Rect): Rect => ({ x: q.x / Math.max(1, cw), y: q.y / Math.max(1, ch), width: q.width / Math.max(1, cw), height: q.height / Math.max(1, ch) });
    const moved = !same(l.rect, r) || !same(l.picture, picture) || l.canvasWidth !== cw || l.canvasHeight !== ch;
    l.rect = r;
    l.picture = picture;
    l.canvasWidth = cw;
    l.canvasHeight = ch;
    if (moved) this.hdrOpts.place?.(share(r), picture ? share(picture) : null, true);
  }

  /** Enters or leaves HDR overlay mode as the element, its stream and the presenter now say. */
  private updateTarget(): void {
    const want = this.element && this.elementHdr && this.hdrPresenter !== null;
    if (want && !this.layer) {
      const canvas = this.createCanvas(1, 1);
      const ctx = canvas.getContext('2d');
      if (!ctx) return; // no layer: the overlays stay on the visible canvas
      this.layer = { canvas, ctx, rect: null, picture: null, canvasWidth: 0, canvasHeight: 0, scale: 1 };
      this.ctx = ctx;
      this.layoutLayer();
      // nothing SDR stays over the video
      this.mainCtx.clearRect(0, 0, this.canvas.width, this.canvas.height);
      this.stillOnMain = false;
    } else if (!want && this.layer) {
      this.hdrPresenter?.clear();
      this.layer.canvas.width = this.layer.canvas.height = 0;
      const rect = this.layer.rect;
      this.layer = null;
      this.ctx = this.mainCtx;
      // the video element goes back to fitting itself, and the page hides the HDR canvas
      if (rect) this.hdrOpts.place?.({ x: 0, y: 0, width: 1, height: 1 }, null, false);
    }
  }

  setShaderStage(stage: ShaderStage | null): void {
    this.stage = stage;
  }

  setHdrPeak(maxCll: number | null): void {
    this.hdrPeak = maxCll;
  }

  /**
   * A PQ frame as an SDR picture (the HDR to SDR conversion of the canvas path), or null for any other frame and
   * where there is no tone mapper or it has no image: the frame is then drawn as the browser converts it.
   */
  private toSdr(frame: VideoFrame): OffscreenCanvas | null {
    if (!this.toneMapper || !isPq(frame)) return null;
    return this.toneMapper.process(frame, toneMapPeak(this.hdrPeak));
  }

  /**
   * How PG and IG palettes are read now: null as BT.709 (SDR video), else as BT.2020 with the PQ curve, which is how
   * an Ultra HD disc codes them over HDR video. Over the HDR overlay layer graphics white (203 cd/m²) becomes white,
   * which the presenter's gain puts back at graphics white; flattened to SDR they take the video's curve.
   */
  private planeColours(): PlaneColours | null {
    const pq = this.element ? this.elementHdr : this.pqVideo;
    if (!pq) return null;
    const peak = this.layer ? SDR_WHITE_NITS : toneMapPeak(this.hdrPeak);
    const key = pqPlaneColours.key(peak);
    if (this.planeColoursValue?.key !== key) this.planeColoursValue = pqPlaneColours(peak);
    return this.planeColoursValue;
  }

  /**
   * How the Java plane's pixels are read now: null as they are (sRGB), else as BT.2020 with the PQ curve, for the
   * same peak as the palettes of {@link planeColours}.
   */
  private pixelColours(): PixelColours | null {
    if (!this.bdjPq) return null;
    const peak = this.layer ? SDR_WHITE_NITS : toneMapPeak(this.hdrPeak);
    if (this.pixelColoursValue?.key !== pqPlaneColours.key(peak)) this.pixelColoursValue = pqPixelColours(peak);
    return this.pixelColoursValue;
  }

  setBackground(still: ShownStill | null): void {
    this.background = still;
  }

  setVideoArea(area: VideoArea | null): void {
    this.videoArea = area;
    this.layoutLayer();
  }

  /**
   * Where a picture of this display size is drawn: fitted to the canvas, or, with a video area, its clip region fitted
   * into the area's part of the menu rectangle (`clip` is then the part of the picture to draw).
   */
  private placeVideo(displayWidth: number, displayHeight: number): { readonly rect: Rect; readonly clip: ScreenRect | null } {
    const { width, height } = this.canvas;
    const va = this.videoArea;
    if (!va) return { rect: fitRect(displayWidth, displayHeight, width, height), clip: null };
    const unit = (v: number): number => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);
    const cx = unit(va.clip.x);
    const cy = unit(va.clip.y);
    const clip = { x: cx, y: cy, width: unit(va.clip.x + va.clip.width) - cx, height: unit(va.clip.y + va.clip.height) - cy };
    const screen = fitRect(PLANE_WIDTH, PLANE_HEIGHT, width, height);
    const finite = (v: number): number => (Number.isFinite(v) ? v : 0);
    const boxWidth = Math.max(0, finite(va.area.width)) * screen.width;
    const boxHeight = Math.max(0, finite(va.area.height)) * screen.height;
    const r = fitRect(displayWidth * clip.width, displayHeight * clip.height, boxWidth, boxHeight);
    const rect = { x: Math.round(screen.x + finite(va.area.x) * screen.width) + r.x, y: Math.round(screen.y + finite(va.area.y) * screen.height) + r.y, width: r.width, height: r.height };
    return { rect, clip };
  }

  setStereoMode(mode: StereoMode): void {
    this.stereoMode = mode;
  }

  setPgOffset(pixels: number): void {
    this.pgOffset = pixels;
  }

  /**
   * Runs `draw` for each eye's part of the canvas. In the split modes that is twice, with the whole canvas squeezed
   * into the left then the right half (side by side) or the top then the bottom half (top and bottom), as a 3D
   * display takes them; `eye` 1 is the right eye's. Otherwise once, over the whole canvas.
   */
  private eyes(draw: (eye: 0 | 1) => void): void {
    const mode = this.stereoMode;
    if (mode !== 'side-by-side' && mode !== 'top-bottom') {
      draw(0);
      return;
    }
    const { width, height } = this.canvas;
    for (const eye of [0, 1] as const) {
      if (mode === 'side-by-side') this.ctx.setTransform(0.5, 0, 0, 1, (eye * width) / 2, 0);
      else this.ctx.setTransform(1, 0, 0, 0.5, 0, (eye * height) / 2);
      draw(eye);
    }
    this.ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  /**
   * Draws the frame of a 3D pair (two views side by side in one frame) in `r`, the rectangle one view fits: each view
   * in its eye's part in the split modes, the two mixed in red and cyan for anaglyph, and the left view alone
   * otherwise (and where the anaglyph picture can't be made). Shaders and the HDR conversion are not for a pair.
   */
  private drawPair(frame: VideoFrame, r: Rect): void {
    if (this.stereoMode === 'anaglyph') {
      const mixed = this.anaglyph?.process(frame) ?? null;
      if (mixed) {
        this.ctx.drawImage(mixed, r.x, r.y, r.width, r.height);
        return;
      }
    }
    // One view of the pair: the whole frame drawn at twice the rectangle's width, clipped to the rectangle. A source
    // rectangle would say the same, but WebKit ignores one on a VideoFrame and draws both views.
    this.eyes((eye) => {
      this.ctx.save();
      this.ctx.beginPath();
      this.ctx.rect(r.x, r.y, r.width, r.height);
      this.ctx.clip();
      this.ctx.drawImage(frame, r.x - eye * r.width, r.y, 2 * r.width, r.height);
      this.ctx.restore();
    });
  }

  drawVideo(frame: VideoFrame | DrawnPicture | null): void {
    const { width, height } = this.canvas;
    if (this.element) {
      this.ctx.clearRect(0, 0, width, height);
      if (this.stillOnMain) {
        this.mainCtx.clearRect(0, 0, width, height);
        this.stillOnMain = false;
      }
      // over the element the still would cover the picture: only until the element shows one
      if (!this.elementShown) this.drawBackground(null);
      return;
    }
    this.ctx.fillStyle = '#000';
    this.ctx.fillRect(0, 0, width, height);
    // the frame of a 3D pair holds two views side by side: everything is placed by one view
    const pair = frame !== null && !('image' in frame) && stereoFrames.has(frame);
    const shownWidth = frame ? (pair ? frame.displayWidth / 2 : frame.displayWidth) : 0;
    const placed = frame ? this.placeVideo(shownWidth, frame.displayHeight) : null;
    const r = placed?.rect ?? null;
    this.drawBackground(r);
    if (!frame || !r || !placed) return;
    this.frameSize = { width: shownWidth, height: frame.displayHeight };
    if (pair) {
      // a pair is drawn whole at its place: a clip region a BD-J title sets is not applied to it
      const whole = frame as VideoFrame;
      this.storageSize = { width: (whole.visibleRect?.width ?? whole.codedWidth) / 2, height: whole.visibleRect?.height ?? whole.codedHeight };
      this.pqVideo = this.bdjPq = false;
      this.drawPair(whole, r);
      return;
    }
    const clip = placed.clip;
    const shown = r.width > 0 && r.height > 0 && (!clip || (clip.width > 0 && clip.height > 0));
    // the shaded image is already at the fitted size (shaders see it as OUTPUT); of a clipped picture the whole is
    // shaded at the size that puts its shown part at the fitted size
    const output = !shown ? null : clip ? { width: Math.round(r.width / clip.width), height: Math.round(r.height / clip.height) } : { width: r.width, height: r.height };
    /** Draws `image` (its own size given) at the picture's place, the clip region of it only when there is one, once for each eye's part. */
    const draw = (image: CanvasImageSource, imageWidth: number, imageHeight: number): void => {
      this.eyes(() => {
        if (!clip) this.ctx.drawImage(image, r.x, r.y, r.width, r.height);
        else if (shown) this.ctx.drawImage(image, clip.x * imageWidth, clip.y * imageHeight, clip.width * imageWidth, clip.height * imageHeight, r.x, r.y, r.width, r.height);
      });
    };
    if ('image' in frame) {
      // a deinterlaced picture: its image is at the stream's visible size, which is the storage size
      this.storageSize = { width: frame.image.width, height: frame.image.height };
      const image = output ? this.stage?.process(frame.image, output, frame.key) : null;
      if (image) draw(image, image.width, image.height);
      else draw(frame.image, frame.image.width, frame.image.height);
      return;
    }
    this.storageSize = { width: frame.visibleRect?.width ?? frame.codedWidth, height: frame.visibleRect?.height ?? frame.codedHeight };
    this.pqVideo = this.bdjPq = isPq(frame);
    const sdr = this.toSdr(frame);
    // the converted picture is on the tone mapper's one canvas: the frame names what it holds
    const image = output ? (sdr ? this.stage?.process(sdr, output, frame) : this.stage?.process(frame, output)) : null;
    if (image) draw(image, image.width, image.height);
    else if (sdr) draw(sdr, sdr.width, sdr.height);
    else draw(frame, frame.displayWidth, frame.displayHeight);
  }

  drawVisualizer(mode: VisualizerMode, frame: VisualFrame | null, timeS: number, step: number): void {
    const { width, height } = this.canvas;
    if (mode === 'off') {
      this.ctx.fillStyle = BACKGROUND;
      this.ctx.fillRect(0, 0, width, height);
      return;
    }
    let ctx = this.ctx;
    let w = width;
    let h = height;
    const low = step >= 2 ? this.lowCanvas(Math.max(1, Math.round(width / 2)), Math.max(1, Math.round(height / 2))) : null;
    if (low) {
      ctx = low.ctx;
      w = low.canvas.width;
      h = low.canvas.height;
    }
    if (mode === 'beam') drawBeam(ctx, w, h, frame, step);
    else (this.score ??= new ScoreView(this.createCanvas)).draw(ctx, w, h, frame, timeS, step);
    if (low) this.ctx.drawImage(low.canvas, 0, 0, w, h, 0, 0, width, height);
  }

  clearVisualizer(): void {
    this.score?.clear();
  }

  releaseVisualizer(): void {
    this.score?.release();
    this.score = null;
    if (this.visualizerLow) this.visualizerLow.canvas.width = this.visualizerLow.canvas.height = 0;
    this.visualizerLow = null;
  }

  /** The half-resolution canvas at `width` × `height`, or null where it can't be made (the visualizer then draws at full size). */
  private lowCanvas(width: number, height: number): { readonly canvas: OffscreenCanvas; readonly ctx: OffscreenCanvasRenderingContext2D } | null {
    const low = this.visualizerLow;
    if (low) {
      if (low.canvas.width !== width) low.canvas.width = width;
      if (low.canvas.height !== height) low.canvas.height = height;
      return low;
    }
    const canvas = this.createCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    this.visualizerLow = { canvas, ctx };
    return this.visualizerLow;
  }

  elementFrameShown(): void {
    if (this.element) this.elementShown = true;
  }

  /** The background still in its part of the screen rectangle, unless the frame drawn at `frame` covers it. */
  private drawBackground(frame: Rect | null): void {
    const bg = this.background;
    if (!bg || bg.rect.width <= 0 || bg.rect.height <= 0) return;
    const screen = fitRect(PLANE_WIDTH, PLANE_HEIGHT, this.canvas.width, this.canvas.height);
    const x = screen.x + bg.rect.x * screen.width;
    const y = screen.y + bg.rect.y * screen.height;
    const w = bg.rect.width * screen.width;
    const h = bg.rect.height * screen.height;
    // an opaque frame that covers the still hides it: no full-screen draw under every frame of a feature
    const hidden = frame !== null && frame.x <= x && frame.y <= y && frame.x + frame.width >= x + w && frame.y + frame.height >= y + h;
    if (hidden) return;
    // on the visible canvas: in HDR overlay mode the still stays SDR, as a picture (it shows under the overlays)
    this.mainCtx.drawImage(bg.image, x, y, w, h);
    if (this.layer) this.stillOnMain = true;
  }

  drawSecondaryVideo(frame: VideoFrame, rect: PipRect, lumaKey: number | null): void {
    const main = this.frameSize ?? { width: PLANE_WIDTH, height: PLANE_HEIGHT };
    const r = fitRect(main.width, main.height, this.canvas.width, this.canvas.height);
    if (r.width <= 0 || main.width <= 0) return;
    const scale = r.width / main.width;
    const draw = (image: CanvasImageSource): void => this.eyes(() => this.ctx.drawImage(image, r.x + rect.x * scale, r.y + rect.y * scale, rect.width * scale, rect.height * scale));
    this.keyedReady = false;
    if (lumaKey === null || this.keyUnreadable) {
      draw(frame);
      return;
    }
    const k = this.keyed;
    if (k?.frame !== frame && this.keying !== frame) this.keyFrame(frame, lumaKey);
    // until this frame's key is read the last keyed picture stays (a window never flashes its keyed-out pixels)
    if (this.keyed) draw(this.keyed.canvas);
  }

  secondaryDirty(): boolean {
    return this.keyedReady;
  }

  /** Reads the frame's luma and draws it, keyed, on a canvas of its own. */
  private keyFrame(frame: VideoFrame, lumaKey: number): void {
    this.keying = frame;
    const width = frame.visibleRect?.width ?? frame.codedWidth;
    const height = frame.visibleRect?.height ?? frame.codedHeight;
    // the pixels are taken now: the frame may be closed before its planes are read
    const canvas = this.createCanvas(width, height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      this.keyUnreadable = true;
      return;
    }
    ctx.drawImage(frame, 0, 0, width, height);
    void this.readLuma(frame).then((y) => {
      if (this.keying !== frame) return;
      this.keying = null;
      if (!y) {
        // no readable planes (or the frame went away first): windows are drawn whole from now on
        if (!lumaReadable(frame.format)) this.keyUnreadable = true;
        this.keyed = { frame, canvas };
        this.keyedReady = true;
        return;
      }
      const image = ctx.getImageData(0, 0, width, height);
      if (y.width === width && y.height === height && applyLumaKey(image.data, y.luma, y.stride, width, height, lumaKey) > 0) ctx.putImageData(image, 0, 0);
      this.keyed = { frame, canvas };
      this.keyedReady = true;
    });
  }

  drawPg(plane: OverlayPlane): void {
    this.pg = this.drawPlane(this.pg, plane, this.pgOffset);
  }

  drawIg(plane: OverlayPlane): void {
    this.ig = this.drawPlane(this.ig, plane);
  }

  drawBdj(plane: GraphicsPlaneReaderLike): void {
    let b = this.bdj;
    if (!b) {
      const canvas = this.createCanvas(PLANE_WIDTH, PLANE_HEIGHT);
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('2D canvas context is unavailable');
      b = this.bdj = { canvas, ctx, image: new ImageData(new Uint8ClampedArray(PLANE_WIDTH * PLANE_HEIGHT * 4), PLANE_WIDTH, PLANE_HEIGHT), plane: null, colours: null };
    }
    // over HDR video the pixels are converted where they were copied; read another way, the whole plane is copied again
    const colours = this.pixelColours();
    const key = colours?.key ?? null;
    const rect = plane.copyDirtyInto(b.image, b.plane !== plane || b.colours !== key);
    if (rect) {
      colours?.convert(b.image.data, PLANE_WIDTH, rect);
      b.colours = key;
      b.ctx.putImageData(b.image, 0, 0, rect.x, rect.y, rect.width, rect.height);
      b.plane = plane;
    }
    if (b.plane !== plane) return; // a new plane whose first copy waits for the writer: nothing stale is drawn
    const { width, height } = plane.size();
    if (width > 0 && height > 0 && plane.visible()) {
      const r = fitRect(PLANE_WIDTH, PLANE_HEIGHT, this.canvas.width, this.canvas.height);
      this.eyes(() => this.ctx.drawImage(b.canvas, 0, 0, width, height, r.x, r.y, r.width, r.height));
    }
  }

  bdjBytes(): number {
    return this.bdj ? this.bdj.canvas.width * this.bdj.canvas.height * 4 + this.bdj.image.data.byteLength : 0;
  }

  /** Drops the plane's canvas and ImageData (about 16 MB); the next plane allocates them again. */
  clearBdj(): void {
    if (!this.bdj) return;
    this.bdj.canvas.width = this.bdj.canvas.height = 0; // let the browser free the backing store now
    this.bdj = null;
  }

  startPlaylist(picture: boolean, opts?: StartPlaylistOptions): void {
    this.frameSize = null;
    this.storageSize = null;
    this.noPicture = !picture;
    this.pqVideo = false;
    this.element = opts?.element !== undefined;
    this.elementHdr = this.element && opts?.hdr === true;
    if (this.element) this.bdjPq = this.elementHdr;
    this.elementShown = false;
    this.updateTarget();
    if (opts?.element) this.setElementSize(opts.element);
    else this.layoutLayer();
  }

  setElementSize(size: ElementPictureSize): void {
    if (!this.element) return;
    // as drawVideo does for a frame: placement on the display size, ASS's storage size the coded one
    this.frameSize = { width: size.width, height: size.height };
    this.storageSize = { width: size.codedWidth, height: size.codedHeight };
    this.layoutLayer();
  }

  drawText(renderer: TextRendererLike, timeUs: number, opts: TextRenderOptions): void {
    // no frame yet: none drawn, unless the playlist has no picture at all (then the 1920×1080 screen)
    const f = this.frameSize ?? (this.noPicture ? { width: PLANE_WIDTH, height: PLANE_HEIGHT } : null);
    if (!f) return;
    this.eyes(() => renderer.render(this.ctx, timeUs, fitRect(f.width, f.height, this.canvas.width, this.canvas.height), { ...opts, storage: opts.storage ?? this.storageSize }));
  }

  private drawPlane(held: PlaneCanvas | null, plane: OverlayPlane, depth = 0): PlaneCanvas {
    // a plane with a matrix of its own (a DVD subpicture) is never an Ultra HD disc's
    const colours = plane.matrix === 'bt709' ? this.planeColours() : null;
    const key = colours?.key ?? null;
    const whole = { x: 0, y: 0, w: plane.width, h: plane.height };
    let pc = held;
    let all = false;
    if (!pc || pc.plane !== plane) {
      const canvas = this.createCanvas(plane.width, plane.height);
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('2D canvas context is unavailable');
      pc = { canvas, ctx, plane, colours: key };
      // a plane with nothing dirty was shown before: the new canvas needs all of it
      all = !plane.dirty();
    } else if (pc.colours !== key) {
      // the same pixels in other colours
      pc.colours = key;
      all = true;
    }
    const dirty = plane.takeDirty();
    const rect = all ? whole : dirty;
    if (rect) {
      const x = Math.max(0, rect.x);
      const y = Math.max(0, rect.y);
      const w = Math.min(plane.width, rect.x + rect.w) - x;
      const h = Math.min(plane.height, rect.y + rect.h) - y;
      if (w > 0 && h > 0) pc.ctx.putImageData(new ImageData(plane.rgba({ x, y, w, h }, colours ?? undefined), w, h), x, y);
    }
    const { width, height } = this.canvas;
    // a DVD subpicture plane (non-square pixels) covers the video's display rectangle; any other keeps its own shape
    const shape = plane.fitVideo && this.frameSize ? this.frameSize : plane;
    const r = fitRect(shape.width, shape.height, width, height);
    // depth: the two eyes see the plane moved apart, right in the left eye for something in front of the screen
    const split = this.stereoMode === 'side-by-side' || this.stereoMode === 'top-bottom';
    const shift = split ? (depth * r.width) / PLANE_WIDTH : 0;
    this.eyes((eye) => this.ctx.drawImage(pc.canvas, r.x + (eye === 0 ? shift : -shift), r.y, r.width, r.height));
    return pc;
  }
}

/** Whether a frame's transfer is SMPTE ST 2084: 'pq' is what browsers report, though TypeScript's list of transfers doesn't have it yet. */
function isPq(frame: VideoFrame): boolean {
  return (frame.colorSpace?.transfer as string | null | undefined) === 'pq';
}
