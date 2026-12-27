import { afterEach, describe, expect, it, vi } from 'vitest';
import { OverlayPlane } from '@seikou/pg';
import { stereoFrames } from '../decode/video-decoder';
import type { ShaderStage } from '../shaders/stage';
import { Compositor, fitRect, type DrawnPicture } from './compositor';
import { pqPlaneColours } from './graphics-colour';
import { pqInverseEotf } from './tone-map';
import { BANDS, type VisualFrame } from '../visualizer/analysis';
import { RecordingContext } from '../visualizer/recording-context';

describe('fitRect', () => {
  it('letterboxes wide video into a square', () => {
    expect(fitRect(1920, 1080, 1000, 1000)).toEqual({ x: 0, y: 218, width: 1000, height: 563 });
  });

  it('pillarboxes 4:3 into 16:9', () => {
    expect(fitRect(1440, 1080, 1920, 1080)).toEqual({ x: 240, y: 0, width: 1440, height: 1080 });
  });

  it('scales up to fill an exact match', () => {
    expect(fitRect(1280, 720, 1920, 1080)).toEqual({ x: 0, y: 0, width: 1920, height: 1080 });
  });

  it('returns an empty rect for a frame with no size', () => {
    expect(fitRect(0, 1080, 1920, 1080)).toEqual({ x: 0, y: 0, width: 0, height: 0 });
  });
});

describe('Compositor.drawIg', () => {
  afterEach(() => vi.unstubAllGlobals());

  function fake(width: number, height: number) {
    const calls: Array<[string, ...unknown[]]> = [];
    const ctx = (name: string) => new Proxy({}, { get: (_t, prop: string) => (...args: unknown[]) => calls.push([`${name}.${prop}`, ...args]) });
    const igCtx = ctx('ig');
    const mainCtx = ctx('main');
    const igCanvas = { getContext: () => igCtx } as unknown as OffscreenCanvas;
    const main = { width, height, getContext: () => mainCtx } as unknown as OffscreenCanvas;
    vi.stubGlobal('ImageData', class { constructor(readonly data: Uint8ClampedArray, readonly width: number, readonly height: number) {} });
    return { calls, compositor: new Compositor(main, () => igCanvas), igCanvas };
  }

  const opaque = (x: number, y: number, w: number, h: number) => ({ cmd: 'draw' as const, pts: -1, x, y, w, h, palette: [{ y: 0, cr: 0, cb: 0, t: 0 }, { y: 100, cr: 128, cb: 128, t: 255 }], img: [{ color: 1, len: w }] });

  it('puts the dirty rect into the IG canvas once and draws it letterboxed over the video', () => {
    const { calls, compositor, igCanvas } = fake(1000, 1000);
    const plane = new OverlayPlane();
    plane.apply({ cmd: 'init', pts: -1, x: 0, y: 0, w: 1920, h: 1080 });
    plane.takeDirty();
    plane.apply(opaque(10, 20, 4, 1));
    compositor.drawIg(plane);
    const puts = calls.filter(([n]) => n === 'ig.putImageData');
    expect(puts).toHaveLength(1);
    const [, image, dx, dy] = puts[0]!;
    expect(image).toMatchObject({ width: 4, height: 1 });
    expect([dx, dy]).toEqual([10, 20]);
    const draws = calls.filter(([n]) => n === 'main.drawImage');
    expect(draws).toEqual([['main.drawImage', igCanvas, 0, 218, 1000, 563]]);
    expect(plane.dirty()).toBeNull();
  });

  it('draws the picture again without copying when nothing changed', () => {
    const { calls, compositor } = fake(1920, 1080);
    const plane = new OverlayPlane();
    plane.apply(opaque(0, 0, 2, 1));
    compositor.drawIg(plane);
    calls.length = 0;
    compositor.drawIg(plane);
    expect(calls.map(([n]) => n)).toEqual(['main.drawImage']);
  });
});

describe('Compositor.drawPg', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('copies the dirty rect into its own canvas, separate from the IG one, and draws it fitted', () => {
    const calls: Array<[string, ...unknown[]]> = [];
    const ctx = (name: string) => new Proxy({}, { get: (_t, prop: string) => (...args: unknown[]) => calls.push([`${name}.${prop}`, ...args]) });
    const canvases: OffscreenCanvas[] = [];
    const main = { width: 1000, height: 1000, getContext: () => ctx('main') } as unknown as OffscreenCanvas;
    vi.stubGlobal('ImageData', class { constructor(readonly data: Uint8ClampedArray, readonly width: number, readonly height: number) {} });
    const compositor = new Compositor(main, () => {
      const name = `c${canvases.length}`;
      const c = { getContext: () => ctx(name) } as unknown as OffscreenCanvas;
      canvases.push(c);
      return c;
    });
    const pg = new OverlayPlane();
    pg.apply({ cmd: 'draw', pts: -1, x: 10, y: 900, w: 4, h: 1, palette: [{ y: 0, cr: 0, cb: 0, t: 0 }, { y: 100, cr: 128, cb: 128, t: 255 }], img: [{ color: 1, len: 4 }] });
    const ig = new OverlayPlane();
    ig.apply({ cmd: 'draw', pts: -1, x: 0, y: 0, w: 2, h: 1, palette: [{ y: 0, cr: 0, cb: 0, t: 0 }, { y: 100, cr: 128, cb: 128, t: 255 }], img: [{ color: 1, len: 2 }] });
    compositor.drawPg(pg);
    compositor.drawIg(ig);
    expect(canvases).toHaveLength(2);
    const puts = calls.filter(([n]) => n.endsWith('.putImageData'));
    expect(puts.map(([n]) => n)).toEqual(['c0.putImageData', 'c1.putImageData']);
    expect(puts[0]!.slice(2)).toEqual([10, 900]);
    expect(calls.filter(([n]) => n === 'main.drawImage')).toEqual([['main.drawImage', canvases[0], 0, 218, 1000, 563], ['main.drawImage', canvases[1], 0, 218, 1000, 563]]);
    calls.length = 0;
    compositor.drawPg(pg);
    expect(calls.map(([n]) => n)).toEqual(['main.drawImage']);
  });
});

describe('Compositor.drawPg with a DVD subpicture plane', () => {
  afterEach(() => vi.unstubAllGlobals());

  function fake(width: number, height: number) {
    const calls: Array<[string, ...unknown[]]> = [];
    const ctx = (name: string) => new Proxy({}, { get: (_t, prop: string) => (...args: unknown[]) => calls.push([`${name}.${prop}`, ...args]) });
    const pgCanvas = { getContext: () => ctx('pg') } as unknown as OffscreenCanvas;
    const main = { width, height, getContext: () => ctx('main') } as unknown as OffscreenCanvas;
    vi.stubGlobal('ImageData', class { constructor(readonly data: Uint8ClampedArray, readonly width: number, readonly height: number) {} });
    return { calls, compositor: new Compositor(main, () => pgCanvas), pgCanvas };
  }
  const opaque = { cmd: 'draw' as const, pts: -1, x: 0, y: 0, w: 2, h: 1, palette: [{ y: 235, cr: 128, cb: 128, t: 255 }], img: [{ color: 0, len: 2 }] };

  it('stretches a 720×480 plane over 16:9 video to fill the video rectangle', () => {
    const { calls, compositor, pgCanvas } = fake(1920, 1080);
    // 720×480 coded, shown 16:9
    compositor.drawVideo({ displayWidth: 864, displayHeight: 486, codedWidth: 720, codedHeight: 480 } as unknown as VideoFrame);
    const plane = new OverlayPlane(720, 480, { matrix: 'bt601', fitVideo: true });
    plane.apply(opaque);
    calls.length = 0;
    compositor.drawPg(plane);
    expect(calls.filter(([n]) => n === 'main.drawImage')).toEqual([['main.drawImage', pgCanvas, 0, 0, 1920, 1080]]);
  });

  it('stretches it over 4:3 video pillarboxed in a 16:9 canvas', () => {
    const { calls, compositor, pgCanvas } = fake(1920, 1080);
    compositor.drawVideo({ displayWidth: 640, displayHeight: 480, codedWidth: 720, codedHeight: 480 } as unknown as VideoFrame);
    const plane = new OverlayPlane(720, 480, { fitVideo: true });
    plane.apply(opaque);
    calls.length = 0;
    compositor.drawPg(plane);
    expect(calls.filter(([n]) => n === 'main.drawImage')).toEqual([['main.drawImage', pgCanvas, 240, 0, 1440, 1080]]);
  });

  it('keeps a plane without the flag fitted to its own shape', () => {
    const { calls, compositor, pgCanvas } = fake(1920, 1080);
    compositor.drawVideo({ displayWidth: 864, displayHeight: 486, codedWidth: 720, codedHeight: 480 } as unknown as VideoFrame);
    const plane = new OverlayPlane(720, 480);
    plane.apply(opaque);
    calls.length = 0;
    compositor.drawPg(plane);
    expect(calls.filter(([n]) => n === 'main.drawImage')).toEqual([['main.drawImage', pgCanvas, 150, 0, 1620, 1080]]);
  });
});

describe('Compositor.drawText', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('forgets the last frame when a playlist starts, and lays text over the 1920×1080 screen only without a picture', () => {
    const mainCtx = new Proxy({}, { get: () => () => undefined });
    const main = { width: 1000, height: 1000, getContext: () => mainCtx } as unknown as OffscreenCanvas;
    const compositor = new Compositor(main, () => ({}) as OffscreenCanvas);
    const calls: unknown[][] = [];
    const renderer = { render: (...args: unknown[]) => { calls.push(args); return 1; }, changed: () => false, visible: () => false };
    const opts = { offsetUs: 0, scale: 1 };
    compositor.drawVideo({ displayWidth: 640, displayHeight: 480, codedWidth: 640, codedHeight: 480 } as unknown as VideoFrame);
    compositor.startPlaylist(false);
    compositor.drawText(renderer, 5, opts);
    expect(calls.map((c) => c.slice(2))).toEqual([[{ x: 0, y: 218, width: 1000, height: 563 }, { ...opts, storage: null }]]);
    compositor.startPlaylist(true); // a playlist with a picture: nothing until its first frame
    compositor.drawText(renderer, 5, opts);
    expect(calls).toHaveLength(1);
  });

  it('hands the renderer the main context and the fitted rectangle of the last frame', () => {
    const mainCtx = new Proxy({}, { get: () => () => undefined });
    const main = { width: 1000, height: 1000, getContext: () => mainCtx } as unknown as OffscreenCanvas;
    const compositor = new Compositor(main, () => ({}) as OffscreenCanvas);
    const calls: unknown[][] = [];
    const renderer = { render: (...args: unknown[]) => { calls.push(args); return 1; }, changed: () => false, visible: () => false };
    const opts = { offsetUs: 0, scale: 1 };
    compositor.drawText(renderer, 5, opts);
    expect(calls).toEqual([]); // no frame yet: no video rectangle
    compositor.drawVideo({ displayWidth: 1920, displayHeight: 1080, codedWidth: 1440, codedHeight: 1088, visibleRect: { width: 1440, height: 1080 } } as unknown as VideoFrame);
    compositor.drawText(renderer, 5, opts);
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toBe(mainCtx);
    // the frame's visible coded size goes along as the storage size (anamorphic ASS layout)
    expect(calls[0]!.slice(1)).toEqual([5, { x: 0, y: 218, width: 1000, height: 563 }, { ...opts, storage: { width: 1440, height: 1080 } }]);
  });
});

describe('Compositor.drawVideo with a shader stage', () => {
  function fake() {
    const calls: Array<[string, ...unknown[]]> = [];
    const mainCtx = new Proxy({}, { get: (_t, prop: string) => (...args: unknown[]) => calls.push([`main.${prop}`, ...args]) });
    const main = { width: 1000, height: 1000, getContext: () => mainCtx } as unknown as OffscreenCanvas;
    return { calls, compositor: new Compositor(main, () => ({}) as OffscreenCanvas) };
  }
  const frame = { displayWidth: 1920, displayHeight: 1080, codedWidth: 1440, codedHeight: 1088, visibleRect: { width: 1440, height: 1080 } } as unknown as VideoFrame;

  it('draws the shaded image in the fitted rectangle, asking for it at that size', () => {
    const { calls, compositor } = fake();
    const shaded = { shaded: true } as unknown as OffscreenCanvas;
    const asked: unknown[][] = [];
    const stage = { process: (...args: unknown[]) => { asked.push(args); return shaded; } } as unknown as ShaderStage;
    compositor.setShaderStage(stage);
    compositor.drawVideo(frame);
    expect(asked).toEqual([[frame, { width: 1000, height: 563 }]]);
    expect(calls.filter(([n]) => n === 'main.drawImage')).toEqual([['main.drawImage', shaded, 0, 218, 1000, 563]]);
    // text is still laid out from the frame
    const text: unknown[][] = [];
    compositor.drawText({ render: (...args: unknown[]) => { text.push(args); return 0; }, changed: () => false, visible: () => false }, 0, { offsetUs: 0, scale: 1 });
    expect(text[0]!.slice(2)).toEqual([{ x: 0, y: 218, width: 1000, height: 563 }, { offsetUs: 0, scale: 1, storage: { width: 1440, height: 1080 } }]);
  });

  it('draws the raw frame when the stage has no image, and after the stage is removed', () => {
    const { calls, compositor } = fake();
    compositor.setShaderStage({ process: () => null } as unknown as ShaderStage);
    compositor.drawVideo(frame);
    compositor.setShaderStage(null);
    compositor.drawVideo(frame);
    expect(calls.filter(([n]) => n === 'main.drawImage')).toEqual([['main.drawImage', frame, 0, 218, 1000, 563], ['main.drawImage', frame, 0, 218, 1000, 563]]);
  });
});

describe('Compositor.drawVideo with a tone mapper', () => {
  function fake() {
    const calls: Array<[string, ...unknown[]]> = [];
    const mainCtx = new Proxy({}, { get: (_t, prop: string) => (...args: unknown[]) => calls.push([`main.${prop}`, ...args]) });
    const main = { width: 1000, height: 1000, getContext: () => mainCtx } as unknown as OffscreenCanvas;
    const sdr = { sdr: true } as unknown as OffscreenCanvas;
    const asked: unknown[][] = [];
    const mapper = { result: sdr as OffscreenCanvas | null, process: (...args: unknown[]) => { asked.push(args); return mapper.result; }, dispose: () => undefined };
    const drawn = (): unknown[] => calls.filter(([n]) => n === 'main.drawImage').map((c) => c[1]);
    return { calls, asked, sdr, mapper, drawn, compositor: new Compositor(main, () => ({}) as OffscreenCanvas, { toneMapper: mapper }) };
  }
  const size = { displayWidth: 1920, displayHeight: 1080, codedWidth: 1920, codedHeight: 1080 };
  const pq = { ...size, colorSpace: { transfer: 'pq', primaries: 'bt2020' } } as unknown as VideoFrame;
  const sdrFrame = { ...size, colorSpace: { transfer: 'bt709', primaries: 'bt709' } } as unknown as VideoFrame;

  it('draws a PQ frame converted, for the peak of 1000 cd/m² until the stream gives one', () => {
    const t = fake();
    t.compositor.drawVideo(pq);
    expect(t.asked).toEqual([[pq, 1000]]);
    expect(t.calls.filter(([n]) => n === 'main.drawImage')).toEqual([['main.drawImage', t.sdr, 0, 218, 1000, 563]]);
    t.compositor.setHdrPeak(650);
    t.compositor.drawVideo(pq);
    expect(t.asked[1]).toEqual([pq, 650]);
    t.compositor.setHdrPeak(null);
    t.compositor.drawVideo(pq);
    expect(t.asked[2]).toEqual([pq, 1000]);
  });

  it('leaves SDR frames, HLG frames and frames that say nothing of their colours alone', () => {
    const t = fake();
    const hlg = { ...size, colorSpace: { transfer: 'hlg' } } as unknown as VideoFrame;
    const bare = { ...size } as unknown as VideoFrame;
    for (const frame of [sdrFrame, hlg, bare]) t.compositor.drawVideo(frame);
    expect(t.asked).toEqual([]);
    expect(t.drawn()).toEqual([sdrFrame, hlg, bare]);
  });

  it('draws the frame as it is when the tone mapper has no image', () => {
    const t = fake();
    t.mapper.result = null;
    t.compositor.drawVideo(pq);
    expect(t.drawn()).toEqual([pq]);
  });

  it('hands the converted picture to the shader stage, named by its frame', () => {
    const t = fake();
    const shaded = { shaded: true } as unknown as OffscreenCanvas;
    const staged: unknown[][] = [];
    t.compositor.setShaderStage({ process: (...args: unknown[]) => { staged.push(args); return shaded; } } as unknown as ShaderStage);
    t.compositor.drawVideo(pq);
    expect(staged).toEqual([[t.sdr, { width: 1000, height: 563 }, pq]]);
    expect(t.drawn()).toEqual([shaded]);
    t.compositor.drawVideo(sdrFrame);
    expect(staged[1]).toEqual([sdrFrame, { width: 1000, height: 563 }]);
  });
});

describe('Compositor.drawVideo with a deinterlaced picture', () => {
  function fake() {
    const calls: Array<[string, ...unknown[]]> = [];
    const mainCtx = new Proxy({}, { get: (_t, prop: string) => (...args: unknown[]) => calls.push([`main.${prop}`, ...args]) });
    const main = { width: 1000, height: 1000, getContext: () => mainCtx } as unknown as OffscreenCanvas;
    return { calls, compositor: new Compositor(main, () => ({}) as OffscreenCanvas) };
  }
  const image = { width: 1440, height: 1080 } as unknown as ImageBitmap;
  const key = {};
  const picture: DrawnPicture = { image, displayWidth: 1920, displayHeight: 1080, key };

  it('draws the picture canvas at its display size, with the canvas size as the storage size', () => {
    const { calls, compositor } = fake();
    compositor.drawVideo(picture);
    expect(calls.filter(([n]) => n === 'main.drawImage')).toEqual([['main.drawImage', image, 0, 218, 1000, 563]]);
    const text: unknown[][] = [];
    compositor.drawText({ render: (...args: unknown[]) => { text.push(args); return 0; }, changed: () => false, visible: () => false }, 0, { offsetUs: 0, scale: 1 });
    expect(text[0]!.slice(2)).toEqual([{ x: 0, y: 218, width: 1000, height: 563 }, { offsetUs: 0, scale: 1, storage: { width: 1440, height: 1080 } }]);
  });

  it('hands the shader stage the picture canvas with its key', () => {
    const { calls, compositor } = fake();
    const shaded = { shaded: true } as unknown as OffscreenCanvas;
    const asked: unknown[][] = [];
    compositor.setShaderStage({ process: (...args: unknown[]) => { asked.push(args); return shaded; } } as unknown as ShaderStage);
    compositor.drawVideo(picture);
    expect(asked).toEqual([[image, { width: 1000, height: 563 }, key]]);
    expect(calls.filter(([n]) => n === 'main.drawImage')).toEqual([['main.drawImage', shaded, 0, 218, 1000, 563]]);
  });
});

describe('Compositor background still (BD-J displayImage)', () => {
  function fake(width: number, height: number) {
    const calls: Array<[string, ...unknown[]]> = [];
    const mainCtx = new Proxy({}, { get: (_t, prop: string) => (...args: unknown[]) => calls.push([`main.${prop}`, ...args]) });
    const main = { width, height, getContext: () => mainCtx } as unknown as OffscreenCanvas;
    return { calls, compositor: new Compositor(main, () => ({}) as OffscreenCanvas) };
  }
  const frame = { displayWidth: 1440, displayHeight: 1080, codedWidth: 1440, codedHeight: 1080 } as unknown as VideoFrame;
  const image = { still: true } as unknown as ImageBitmap;

  it('draws the still in its part of the 16:9 screen rectangle, after the black fill and before the video', () => {
    const { calls, compositor } = fake(1000, 1000);
    compositor.setBackground({ image, rect: { x: 0.5, y: 0.25, width: 0.5, height: 0.5 } });
    compositor.drawVideo(null);
    // 16:9 in 1000×1000 is (0, 218) 1000×563
    expect(calls).toEqual([['main.fillRect', 0, 0, 1000, 1000], ['main.drawImage', image, 500, 218 + 563 * 0.25, 500, 563 * 0.5]]);
    // the 4:3 frame (pillarboxed at 240..1680 of 1920×1080) leaves the right of the still showing: still first, then video
    const wide = fake(1920, 1080);
    wide.compositor.setBackground({ image, rect: { x: 0.5, y: 0.25, width: 0.5, height: 0.5 } });
    wide.compositor.drawVideo(frame);
    expect(wide.calls.map(([n]) => n)).toEqual(['main.fillRect', 'main.drawImage', 'main.drawImage']);
    expect(wide.calls[1]).toEqual(['main.drawImage', image, 960, 270, 960, 540]);
    expect(wide.calls[2]).toEqual(['main.drawImage', frame, 240, 0, 1440, 1080]);
  });

  it('shows with no video (a menu without a playlist), and not after it is cleared', () => {
    const { calls, compositor } = fake(1920, 1080);
    compositor.setBackground({ image, rect: { x: 0, y: 0, width: 1, height: 1 } });
    compositor.drawVideo(null);
    expect(calls.filter(([n]) => n === 'main.drawImage')).toEqual([['main.drawImage', image, 0, 0, 1920, 1080]]);
    calls.length = 0;
    compositor.setBackground(null);
    compositor.drawVideo(null);
    expect(calls.map(([n]) => n)).toEqual(['main.fillRect']);
  });

  it('draws nothing for an empty rectangle', () => {
    const { calls, compositor } = fake(1920, 1080);
    compositor.setBackground({ image, rect: { x: 0, y: 0, width: 0, height: 1 } });
    compositor.drawVideo(null);
    expect(calls.map(([n]) => n)).toEqual(['main.fillRect']);
  });

  it('skips the still where a frame covers it (a full-screen feature over a full-screen still)', () => {
    const { calls, compositor } = fake(1920, 1080);
    const hd = { displayWidth: 1920, displayHeight: 1080, codedWidth: 1920, codedHeight: 1080 } as unknown as VideoFrame;
    compositor.setBackground({ image, rect: { x: 0, y: 0, width: 1, height: 1 } });
    compositor.drawVideo(hd);
    expect(calls.filter(([n]) => n === 'main.drawImage')).toEqual([['main.drawImage', hd, 0, 0, 1920, 1080]]);
    // a pillarboxed 4:3 frame leaves the sides of the still showing
    calls.length = 0;
    compositor.drawVideo(frame);
    expect(calls.filter(([n]) => n === 'main.drawImage').map(([, src]) => src)).toEqual([image, frame]);
  });
});

describe('Compositor video area (a BD-J title placing its video)', () => {
  function fake(width: number, height: number) {
    const calls: Array<[string, ...unknown[]]> = [];
    const mainCtx = new Proxy({}, { get: (_t, prop: string) => (...args: unknown[]) => calls.push([`main.${prop}`, ...args]) });
    const main = { width, height, getContext: () => mainCtx } as unknown as OffscreenCanvas;
    return { calls, compositor: new Compositor(main, () => ({}) as OffscreenCanvas) };
  }
  const hd = { displayWidth: 1920, displayHeight: 1080, codedWidth: 1920, codedHeight: 1080 } as unknown as VideoFrame;
  const whole = { x: 0, y: 0, width: 1, height: 1 };
  const draws = (calls: Array<[string, ...unknown[]]>) => calls.filter(([n]) => n === 'main.drawImage');

  it('draws the picture at half size where Java put it, and over the whole screen again after', () => {
    const { calls, compositor } = fake(1920, 1080);
    compositor.setVideoArea({ area: { x: 0.25, y: 0.5, width: 0.5, height: 0.5 }, clip: whole });
    compositor.drawVideo(hd);
    expect(draws(calls)).toEqual([['main.drawImage', hd, 0, 0, 1920, 1080, 480, 540, 960, 540]]);
    calls.length = 0;
    compositor.setVideoArea(null);
    compositor.drawVideo(hd);
    expect(draws(calls)).toEqual([['main.drawImage', hd, 0, 0, 1920, 1080]]);
  });

  it('places it inside the 16:9 menu rectangle of a canvas of another shape', () => {
    const { calls, compositor } = fake(1000, 1000);
    compositor.setVideoArea({ area: { x: 0.5, y: 0, width: 0.5, height: 0.5 }, clip: whole });
    compositor.drawVideo(hd);
    // 16:9 in 1000×1000 is (0, 218) 1000×563; its top right quarter is 500×281.5, which a 16:9 picture fits as 500×281
    expect(draws(calls)).toEqual([['main.drawImage', hd, 0, 0, 1920, 1080, 500, 218, 500, 281]]);
  });

  it('keeps the shape of a picture that is not the shape of its area', () => {
    const { calls, compositor } = fake(1920, 1080);
    const sd = { displayWidth: 1440, displayHeight: 1080, codedWidth: 720, codedHeight: 480 } as unknown as VideoFrame;
    compositor.setVideoArea({ area: { x: 0, y: 0, width: 0.5, height: 0.5 }, clip: whole });
    compositor.drawVideo(sd);
    expect(draws(calls)).toEqual([['main.drawImage', sd, 0, 0, 1440, 1080, 120, 0, 720, 540]]);
  });

  it('draws only the clip region, fitted into the area', () => {
    const { calls, compositor } = fake(1920, 1080);
    compositor.setVideoArea({ area: whole, clip: { x: 0.5, y: 0.5, width: 0.5, height: 0.5 } });
    compositor.drawVideo(hd);
    expect(draws(calls)).toEqual([['main.drawImage', hd, 960, 540, 960, 540, 0, 0, 1920, 1080]]);
  });

  it('asks the shader stage for the whole picture at the size that puts the clip region at its place', () => {
    const { calls, compositor } = fake(1920, 1080);
    const shaded = { width: 1920, height: 1080 } as unknown as OffscreenCanvas;
    const asked: unknown[][] = [];
    compositor.setShaderStage({ process: (...args: unknown[]) => { asked.push(args); return shaded; } } as unknown as ShaderStage);
    compositor.setVideoArea({ area: { x: 0, y: 0, width: 0.5, height: 0.5 }, clip: { x: 0, y: 0, width: 0.5, height: 0.5 } });
    compositor.drawVideo(hd);
    expect(asked).toEqual([[hd, { width: 1920, height: 1080 }]]);
    expect(draws(calls)).toEqual([['main.drawImage', shaded, 0, 0, 960, 540, 0, 0, 960, 540]]);
  });

  it('draws no picture for an empty area or clip region, and shows the background still around a small one', () => {
    const { calls, compositor } = fake(1920, 1080);
    const image = { still: true } as unknown as ImageBitmap;
    compositor.setVideoArea({ area: { x: 0, y: 0, width: 0, height: 0 }, clip: whole });
    compositor.drawVideo(hd);
    compositor.setVideoArea({ area: whole, clip: { x: 0, y: 0, width: 0, height: 1 } });
    compositor.drawVideo(hd);
    expect(draws(calls)).toEqual([]);
    compositor.setBackground({ image, rect: whole });
    compositor.setVideoArea({ area: { x: 0.5, y: 0.5, width: 0.5, height: 0.5 }, clip: whole });
    compositor.drawVideo(hd);
    expect(draws(calls).map(([, src]) => src)).toEqual([image, hd]);
  });
});

describe('Compositor on the element path', () => {
  function fake(width: number, height: number) {
    const calls: Array<[string, ...unknown[]]> = [];
    const options: unknown[] = [];
    const mainCtx = new Proxy({}, { get: (_t, prop: string) => (...args: unknown[]) => calls.push([`main.${prop}`, ...args]) });
    const main = {
      width,
      height,
      getContext: (_kind: string, opts: unknown) => {
        options.push(opts);
        return mainCtx;
      },
    } as unknown as OffscreenCanvas;
    return { calls, options, compositor: new Compositor(main, () => ({}) as OffscreenCanvas) };
  }
  const frame = { displayWidth: 1920, displayHeight: 1080, codedWidth: 1920, codedHeight: 1080 } as unknown as VideoFrame;

  it('creates its context with alpha, and the canvas path still fills black', () => {
    const { calls, options, compositor } = fake(1000, 1000);
    expect(options).toEqual([{ alpha: true }]);
    compositor.startPlaylist(true);
    compositor.drawVideo(frame);
    expect(calls.map(([n]) => n)).toEqual(['main.fillRect', 'main.drawImage']);
    expect(calls.some(([n]) => n === 'main.clearRect')).toBe(false);
  });

  it('clears to transparent in element mode and draws no video, laying text out on the element size', () => {
    const { calls, compositor } = fake(1000, 1000);
    compositor.startPlaylist(true, { element: { width: 1920, height: 1080, codedWidth: 1920, codedHeight: 1080 } });
    compositor.drawVideo(frame);
    compositor.drawVideo(null);
    expect(calls).toEqual([['main.clearRect', 0, 0, 1000, 1000], ['main.clearRect', 0, 0, 1000, 1000]]);
    const text: unknown[][] = [];
    const renderer = { render: (...args: unknown[]) => { text.push(args); return 0; }, changed: () => false, visible: () => false };
    compositor.drawText(renderer, 0, { offsetUs: 0, scale: 1 });
    expect(text[0]!.slice(2)).toEqual([{ x: 0, y: 218, width: 1000, height: 563 }, { offsetUs: 0, scale: 1, storage: { width: 1920, height: 1080 } }]);
    // a new init with another size moves the text
    compositor.setElementSize({ width: 1440, height: 1080, codedWidth: 1440, codedHeight: 1080 });
    compositor.drawText(renderer, 0, { offsetUs: 0, scale: 1 });
    expect(text[1]!.slice(2)).toEqual([fitRect(1440, 1080, 1000, 1000), { offsetUs: 0, scale: 1, storage: { width: 1440, height: 1080 } }]);
    // the next playlist on the canvas path fills black again
    calls.length = 0;
    compositor.startPlaylist(true);
    compositor.drawVideo(null);
    expect(calls).toEqual([['main.fillRect', 0, 0, 1000, 1000]]);
  });

  it('draws the BD-J background still while no element frame shows, and stops once one does', () => {
    const { calls, compositor } = fake(1920, 1080);
    const image = { still: true } as unknown as ImageBitmap;
    compositor.setBackground({ image, rect: { x: 0, y: 0, width: 1, height: 1 } });
    compositor.startPlaylist(true, { element: { width: 1920, height: 1080, codedWidth: 1920, codedHeight: 1080 } });
    compositor.drawVideo(null);
    expect(calls).toEqual([['main.clearRect', 0, 0, 1920, 1080], ['main.drawImage', image, 0, 0, 1920, 1080]]);
    calls.length = 0;
    compositor.elementFrameShown();
    compositor.drawVideo(null);
    expect(calls).toEqual([['main.clearRect', 0, 0, 1920, 1080]]);
    // the next element session has shown nothing yet: the still is back until its first frame
    calls.length = 0;
    compositor.startPlaylist(true, { element: { width: 1920, height: 1080, codedWidth: 1920, codedHeight: 1080 } });
    compositor.drawVideo(null);
    expect(calls.map(([n]) => n)).toEqual(['main.clearRect', 'main.drawImage']);
  });

  it('after a fallback to the canvas, draws the still under the video again, over black, once the element had shown a frame', () => {
    const { calls, compositor } = fake(1920, 1080);
    const image = { still: true } as unknown as ImageBitmap;
    const frame = { displayWidth: 1440, displayHeight: 1080, codedWidth: 1440, codedHeight: 1080 } as unknown as VideoFrame;
    compositor.setBackground({ image, rect: { x: 0, y: 0, width: 1, height: 1 } });
    compositor.startPlaylist(true, { element: { width: 1920, height: 1080, codedWidth: 1920, codedHeight: 1080 } });
    compositor.elementFrameShown();
    compositor.drawVideo(null);
    expect(calls.map(([n]) => n)).toEqual(['main.clearRect']);
    // the element failed: the same playlist reopens on the canvas path
    calls.length = 0;
    compositor.startPlaylist(true);
    compositor.drawVideo(frame);
    expect(calls).toEqual([
      ['main.fillRect', 0, 0, 1920, 1080],
      ['main.drawImage', image, 0, 0, 1920, 1080],
      ['main.drawImage', frame, 240, 0, 1440, 1080],
    ]);
  });

  it('an element frame shown before the session is in element mode is not carried into it', () => {
    const { calls, compositor } = fake(1920, 1080);
    const image = { still: true } as unknown as ImageBitmap;
    compositor.setBackground({ image, rect: { x: 0, y: 0, width: 1, height: 1 } });
    compositor.elementFrameShown();
    compositor.startPlaylist(true, { element: { width: 1920, height: 1080, codedWidth: 1920, codedHeight: 1080 } });
    compositor.drawVideo(null);
    expect(calls.map(([n]) => n)).toEqual(['main.clearRect', 'main.drawImage']);
  });

  it('places text on the display size of an anamorphic stream and gives ASS its coded size, as the canvas path does', () => {
    const text: unknown[][] = [];
    const renderer = { render: (...args: unknown[]) => { text.push(args); return 0; }, changed: () => false, visible: () => false };
    // the canvas path: a 1440×1080 frame shown at 1920×1080
    const canvas = fake(1000, 1000).compositor;
    canvas.startPlaylist(true);
    canvas.drawVideo({ displayWidth: 1920, displayHeight: 1080, codedWidth: 1440, codedHeight: 1080 } as unknown as VideoFrame);
    canvas.drawText(renderer, 0, { offsetUs: 0, scale: 1 });
    // the element path: the same stream from its init segment
    const element = fake(1000, 1000).compositor;
    element.startPlaylist(true, { element: { width: 1920, height: 1080, codedWidth: 1440, codedHeight: 1080 } });
    element.drawText(renderer, 0, { offsetUs: 0, scale: 1 });
    expect(text[1]!.slice(2)).toEqual(text[0]!.slice(2));
    expect(text[1]![3]).toMatchObject({ storage: { width: 1440, height: 1080 } });
    element.setElementSize({ width: 1920, height: 1080, codedWidth: 1440, codedHeight: 1080 });
    element.drawText(renderer, 0, { offsetUs: 0, scale: 1 });
    expect(text[2]!.slice(2)).toEqual(text[0]!.slice(2));
  });
});

describe('Compositor HDR overlays', () => {
  afterEach(() => vi.unstubAllGlobals());

  function fake(width: number, height: number) {
    const calls: Array<[string, ...unknown[]]> = [];
    const ctx = (name: string) => new Proxy({}, { get: (_t, prop: string) => (...args: unknown[]) => calls.push([`${name}.${prop}`, ...args]) });
    const main = { width, height, getContext: () => ctx('main') } as unknown as OffscreenCanvas;
    const made: Array<{ width: number; height: number }> = [];
    vi.stubGlobal('ImageData', class { constructor(readonly data: Uint8ClampedArray, readonly width: number, readonly height: number) {} });
    const compositor = new Compositor(main, (w, h) => {
      const name = made.length === 0 ? 'layer' : `c${made.length}`;
      const c = { width: w, height: h, getContext: () => ctx(name) };
      made.push(c);
      return c as unknown as OffscreenCanvas;
    });
    const presented: Array<[string, ...unknown[]]> = [];
    const presenter = {
      present: (source: OffscreenCanvas, gain: number) => presented.push(['present', source, gain]),
      clear: () => presented.push(['clear']),
      dispose: () => presented.push(['dispose']),
    };
    const places: Array<{ x: number; y: number; width: number; height: number }> = [];
    const ups: boolean[] = [];
    const pictures: unknown[] = [];
    const opts = (gain = 2.03, maxPixels = Infinity) => ({ gain, maxPixels, place: (r: { x: number; y: number; width: number; height: number }, picture: unknown, up: boolean) => { places.push(r); pictures.push(picture); ups.push(up); } });
    return { calls, compositor, presenter, presented, made, places, pictures, ups, opts };
  }
  const size = { width: 1920, height: 1080, codedWidth: 1920, codedHeight: 1080 };
  const plane = () => {
    const p = new OverlayPlane();
    p.apply({ cmd: 'draw', pts: -1, x: 0, y: 0, w: 2, h: 1, palette: [{ y: 0, cr: 0, cb: 0, t: 0 }, { y: 100, cr: 128, cb: 128, t: 255 }], img: [{ color: 1, len: 2 }] });
    return p;
  };

  it('draws over HDR video on a layer of the overlay rectangle, keeps the visible canvas clear and presents the layer', () => {
    const { calls, compositor, presenter, presented, made, places, opts } = fake(1000, 1000);
    compositor.setHdrPresenter(presenter, opts());
    expect(compositor.hdrActive()).toBe(false); // not before an HDR element session
    compositor.startPlaylist(true, { element: size, hdr: true });
    expect(compositor.hdrActive()).toBe(true);
    // 16:9 in a square: the layer is the letterboxed rectangle only, and the page is told where it goes
    expect(compositor.hdrLayerSize()).toEqual({ width: 1000, height: 563 });
    expect(places.at(-1)).toEqual({ x: 0, y: 0.218, width: 1, height: 0.563 });
    expect(calls).toContainEqual(['layer.setTransform', 1, 0, 0, 1, -0, -218]);
    expect(calls.filter(([n]) => n.startsWith('main.'))).toEqual([['main.clearRect', 0, 0, 1000, 1000]]);
    calls.length = 0;
    compositor.drawVideo(null);
    compositor.drawPg(plane());
    compositor.present();
    expect(calls.filter(([n]) => n.startsWith('main.'))).toEqual([]);
    expect(calls[0]).toEqual(['layer.clearRect', 0, 0, 1000, 1000]);
    // drawn at the visible canvas's coordinates: the layer's transform moves it
    expect(calls).toContainEqual(['layer.drawImage', made[1], 0, 218, 1000, 563]);
    expect(presented).toEqual([['present', made[0], 2.03]]);
    // the layer follows the canvas's size, and the page the new place
    compositor.resize(800, 450);
    expect(compositor.hdrLayerSize()).toEqual({ width: 800, height: 450 });
    expect(places.at(-1)).toEqual({ x: 0, y: 0, width: 1, height: 1 });
  });

  it("tells the page to put the video element where a BD-J title placed its video, and back", () => {
    const { compositor, presenter, pictures, opts } = fake(1920, 1080);
    compositor.setHdrPresenter(presenter, opts());
    compositor.startPlaylist(true, { element: size, hdr: true });
    expect(pictures.at(-1)).toEqual({ x: 0, y: 0, width: 1, height: 1 });
    compositor.setVideoArea({ area: { x: 0.5, y: 0.25, width: 0.5, height: 0.5 }, clip: { x: 0, y: 0, width: 1, height: 1 } });
    expect(pictures.at(-1)).toEqual({ x: 0.5, y: 0.25, width: 0.5, height: 0.5 });
    compositor.setVideoArea(null);
    expect(pictures.at(-1)).toEqual({ x: 0, y: 0, width: 1, height: 1 });
  });

  it('draws a layer larger than the memory profile allows smaller, at the same aspect', () => {
    const { calls, compositor, presenter, opts } = fake(3840, 2160);
    compositor.setHdrPresenter(presenter, opts(2.03, 1920 * 1080));
    compositor.startPlaylist(true, { element: size, hdr: true });
    expect(compositor.hdrLayerSize()).toEqual({ width: 1920, height: 1080 });
    expect(calls).toContainEqual(['layer.setTransform', 0.5, 0, 0, 0.5, -0, -0]);
  });

  it('keeps the BD-J background still on the visible canvas, without the gain, and clears it once the element shows', () => {
    const { calls, compositor, presenter, opts } = fake(1920, 1080);
    const image = {} as ImageBitmap;
    compositor.setBackground({ image, rect: { x: 0, y: 0, width: 1, height: 1 } } as never);
    compositor.setHdrPresenter(presenter, opts());
    compositor.startPlaylist(true, { element: size, hdr: true });
    calls.length = 0;
    compositor.drawVideo(null);
    expect(calls).toContainEqual(['main.drawImage', image, 0, 0, 1920, 1080]);
    expect(calls.some(([n]) => n === 'layer.drawImage')).toBe(false);
    compositor.elementFrameShown();
    calls.length = 0;
    compositor.drawVideo(null);
    expect(calls.filter(([n]) => n.startsWith('main.'))).toEqual([['main.clearRect', 0, 0, 1920, 1080]]);
    calls.length = 0;
    compositor.drawVideo(null);
    expect(calls.filter(([n]) => n.startsWith('main.'))).toEqual([]);
  });

  it('stays SDR for an SDR element stream, the canvas path, or without a presenter', () => {
    const { calls, compositor, presenter, presented, opts } = fake(1000, 1000);
    compositor.setHdrPresenter(presenter, opts());
    compositor.startPlaylist(true, { element: size });
    expect(compositor.hdrActive()).toBe(false);
    compositor.startPlaylist(true, { hdr: true }); // no element: the canvas path
    expect(compositor.hdrActive()).toBe(false);
    compositor.drawVideo(null);
    compositor.present();
    expect(calls.map(([n]) => n)).toEqual(['main.fillRect']);
    expect(presented).toEqual([]);
    const bare = fake(1000, 1000);
    bare.compositor.startPlaylist(true, { element: size, hdr: true });
    expect(bare.compositor.hdrActive()).toBe(false);
    bare.compositor.drawVideo(null);
    expect(bare.calls.map(([n]) => n)).toEqual(['main.clearRect']);
  });

  it('tells the page the picture\'s rectangle in whole canvas pixels with the layer\'s, and that there is none when the layer goes', () => {
    // 16:9 in 3456×978: the picture is 1738.67 wide from 858.67, which no screen pixel edge matches
    const { compositor, presenter, places, pictures, ups, opts } = fake(3456, 978);
    compositor.setHdrPresenter(presenter, opts());
    compositor.startPlaylist(true, { element: { width: 3840, height: 2160, codedWidth: 3840, codedHeight: 2160 }, hdr: true });
    const rect = { x: 858 / 3456, y: 0, width: 1739 / 3456, height: 1 };
    expect(places.at(-1)).toEqual(rect);
    expect(pictures.at(-1)).toEqual(rect);
    expect(ups.at(-1)).toBe(true);
    // a 4:3 picture: the layer still covers the menu rectangle, the picture its own
    compositor.setElementSize({ width: 1440, height: 1080, codedWidth: 1440, codedHeight: 1080 });
    expect(places.at(-1)).toEqual(rect);
    expect(pictures.at(-1)).toEqual({ x: 1076 / 3456, y: 0, width: 1304 / 3456, height: 1 });
    const count = pictures.length;
    compositor.setElementSize({ width: 1440, height: 1080, codedWidth: 1440, codedHeight: 1080 });
    expect(pictures).toHaveLength(count);
    compositor.startPlaylist(true);
    expect(pictures.at(-1)).toBeNull();
    // the page hides the HDR canvas with the layer gone
    expect(ups.at(-1)).toBe(false);
  });

  it('clears the HDR canvas and draws on the visible one again when HDR ends or the presenter goes', () => {
    const { calls, compositor, presenter, presented, opts } = fake(1000, 1000);
    compositor.setHdrPresenter(presenter, opts());
    compositor.startPlaylist(true, { element: size, hdr: true });
    compositor.startPlaylist(true); // the element failed over to the canvas
    expect(compositor.hdrActive()).toBe(false);
    expect(compositor.hdrLayerSize()).toBeNull();
    expect(presented).toEqual([['clear']]);
    calls.length = 0;
    compositor.drawVideo(null);
    expect(calls.map(([n]) => n)).toEqual(['main.fillRect']);
    // the presenter is taken away mid-session (the display stopped reporting HDR)
    presented.length = 0;
    compositor.startPlaylist(true, { element: size, hdr: true });
    expect(compositor.hdrActive()).toBe(true);
    compositor.setHdrPresenter(null, opts());
    expect(compositor.hdrActive()).toBe(false);
    expect(presented).toEqual([['clear']]);
    // and given back: HDR again in the same session
    compositor.setHdrPresenter(presenter, opts(2.5));
    expect(compositor.hdrActive()).toBe(true);
    compositor.present();
    expect(presented.at(-1)).toEqual(['present', expect.anything(), 2.5]);
  });
});

describe('Compositor.drawSecondaryVideo', () => {
  function fake() {
    const calls: Array<[string, ...unknown[]]> = [];
    const data = new Uint8ClampedArray(4 * 2 * 4).fill(255);
    const keyCtx = {
      drawImage: (...a: unknown[]) => calls.push(['key.drawImage', ...a]),
      getImageData: () => ({ data }),
      putImageData: (...a: unknown[]) => calls.push(['key.putImageData', ...a]),
    };
    const mainCtx = new Proxy({}, { get: (_t, prop: string) => (...args: unknown[]) => calls.push([`main.${prop}`, ...args]) });
    const keyCanvas = { getContext: () => keyCtx } as unknown as OffscreenCanvas;
    const main = { width: 960, height: 540, getContext: () => mainCtx } as unknown as OffscreenCanvas;
    const compositor = new Compositor(main, () => keyCanvas);
    // a 1920×1080 main picture on a 960×540 canvas
    compositor.drawVideo({ timestamp: 0, displayWidth: 1920, displayHeight: 1080, codedWidth: 1920, codedHeight: 1080 } as unknown as VideoFrame);
    calls.length = 0;
    return { calls, compositor, keyCanvas, data };
  }
  const frame = (format: string | null) => ({ timestamp: 1, codedWidth: 4, codedHeight: 2, format }) as unknown as VideoFrame;
  const rect = { x: 1125, y: 525, width: 720, height: 480 };

  it('draws a window without a key at once, at its place in the main picture scaled to the canvas', () => {
    const { calls, compositor } = fake();
    const f = frame('I420');
    compositor.drawSecondaryVideo(f, rect, null);
    expect(calls).toEqual([['main.drawImage', f, 562.5, 262.5, 360, 240]]);
    expect(compositor.secondaryDirty()).toBe(false);
  });

  it("reads the frame's luma for a keyed window, then draws its keyed copy", async () => {
    const { calls, compositor, keyCanvas, data } = fake();
    compositor.readLuma = async () => ({ luma: new Uint8Array([0, 200, 1, 200, 200, 200, 200, 3]), stride: 4, width: 4, height: 2 });
    const f = frame('I420');
    compositor.drawSecondaryVideo(f, rect, 2);
    expect(calls.filter(([n]) => n === 'main.drawImage')).toEqual([]); // nothing keyed yet
    await Promise.resolve();
    await Promise.resolve();
    expect(compositor.secondaryDirty()).toBe(true);
    expect([data[3], data[7], data[11], data[15], data[31]]).toEqual([0, 255, 0, 255, 255]);
    compositor.drawSecondaryVideo(f, rect, 2);
    expect(calls.at(-1)).toEqual(['main.drawImage', keyCanvas, 562.5, 262.5, 360, 240]);
    expect(compositor.secondaryDirty()).toBe(false);
  });

  it('draws windows whole once a frame has no planes to read', async () => {
    const { calls, compositor } = fake();
    compositor.readLuma = async () => null;
    const first = frame('BGRX');
    compositor.drawSecondaryVideo(first, rect, 2);
    await Promise.resolve();
    await Promise.resolve();
    const next = frame('BGRX');
    compositor.drawSecondaryVideo(next, rect, 2);
    expect(calls.at(-1)).toEqual(['main.drawImage', next, 562.5, 262.5, 360, 240]);
  });
});

describe('Compositor: PG and IG palettes over HDR video', () => {
  afterEach(() => vi.unstubAllGlobals());

  function fake() {
    const puts: Array<{ canvas: string; data: number[]; x: number; y: number }> = [];
    const ctx = (name: string) => new Proxy({}, {
      get: (_t, prop: string) => (...args: unknown[]) => {
        if (prop === 'putImageData') puts.push({ canvas: name, data: Array.from((args[0] as { data: Uint8ClampedArray }).data.slice(0, 4)), x: args[1] as number, y: args[2] as number });
        return prop === 'getContext' ? null : undefined;
      },
    });
    const main = { width: 1000, height: 1000, getContext: () => ctx('main') } as unknown as OffscreenCanvas;
    vi.stubGlobal('ImageData', class { constructor(readonly data: Uint8ClampedArray, readonly width: number, readonly height: number) {} });
    let n = 0;
    const compositor = new Compositor(main, (w, h) => ({ width: w, height: h, getContext: () => ctx(`c${n++}`) }) as unknown as OffscreenCanvas);
    return { puts, compositor };
  }
  const size = { displayWidth: 3840, displayHeight: 2160, codedWidth: 3840, codedHeight: 2160 };
  const pq = { ...size, colorSpace: { transfer: 'pq', primaries: 'bt2020' } } as unknown as VideoFrame;
  const sdr = { ...size, colorSpace: { transfer: 'bt709', primaries: 'bt709' } } as unknown as VideoFrame;
  /** Graphics white as a UHD disc codes it: 203 cd/m² in PQ, which read as BT.709 is a mid grey. */
  const white = { y: Math.round(16 + 219 * pqInverseEotf(203)), cr: 128, cb: 128, t: 255 };
  const plane = (opts?: ConstructorParameters<typeof OverlayPlane>[2]) => {
    const p = new OverlayPlane(8, 8, opts);
    p.apply({ cmd: 'draw', pts: -1, x: 0, y: 0, w: 2, h: 1, palette: [{ y: 0, cr: 0, cb: 0, t: 0 }, white], img: [{ color: 1, len: 2 }] });
    return p;
  };
  const as = (peak: number): number[] => { const w = pqPlaneColours(peak).rgba(white); return [w & 0xff, (w >>> 8) & 0xff, (w >>> 16) & 0xff, w >>> 24]; };
  const bt709 = [148, 148, 148, 255];

  it('reads them as BT.709 over SDR video and as BT.2020 PQ over PQ video, with the video\'s curve', () => {
    const { puts, compositor } = fake();
    const pg = plane();
    compositor.drawVideo(sdr);
    compositor.drawPg(pg);
    expect(puts.at(-1)!.data).toEqual(bt709);
    compositor.setHdrPeak(600);
    compositor.drawVideo(pq);
    compositor.drawPg(pg);
    // nothing on the plane changed: the whole plane is converted again
    expect(puts.at(-1)).toEqual({ canvas: 'c0', data: as(600), x: 0, y: 0 });
    const count = puts.length;
    compositor.drawVideo(pq);
    compositor.drawPg(pg);
    expect(puts).toHaveLength(count);
    const ig = plane();
    compositor.drawIg(ig);
    expect(puts.at(-1)!.data).toEqual(as(600));
  });

  it('goes back to BT.709 at the next playlist, until a PQ frame is drawn', () => {
    const { puts, compositor } = fake();
    const pg = plane();
    compositor.drawVideo(pq);
    compositor.drawPg(pg);
    expect(puts.at(-1)!.data).toEqual(as(1000));
    compositor.startPlaylist(true);
    compositor.drawVideo(sdr);
    compositor.drawPg(pg);
    expect(puts.at(-1)!.data).toEqual(bt709);
  });

  it('leaves a plane with a matrix of its own (a DVD subpicture) alone', () => {
    const { puts, compositor } = fake();
    const spu = plane({ matrix: 'bt601' });
    compositor.drawVideo(pq);
    compositor.drawPg(spu);
    expect(puts.at(-1)!.data).toEqual(bt709); // a grey is the same in BT.601
  });

  it('over an HDR stream in the video element: the default curve without the HDR overlay, graphics white as white with it', () => {
    const el = { width: 3840, height: 2160, codedWidth: 3840, codedHeight: 2160 };
    const a = fake();
    a.compositor.startPlaylist(true, { element: el, hdr: true });
    a.compositor.drawVideo(null);
    a.compositor.drawPg(plane());
    expect(a.puts.at(-1)!.data).toEqual(as(1000));
    const b = fake();
    b.compositor.setHdrPresenter({ present: () => undefined, clear: () => undefined, dispose: () => undefined }, { gain: 2.03, maxPixels: Infinity });
    b.compositor.startPlaylist(true, { element: el, hdr: true });
    expect(b.compositor.hdrActive()).toBe(true);
    b.compositor.drawVideo(null);
    b.compositor.drawPg(plane());
    expect(b.puts.at(-1)!.data).toEqual(as(203));
    expect(as(203)[0]).toBeGreaterThan(252);
    const c = fake();
    c.compositor.startPlaylist(true, { element: el });
    c.compositor.drawVideo(null);
    c.compositor.drawPg(plane());
    expect(c.puts.at(-1)!.data).toEqual(bt709);
  });

  /** A disc's Java plane with graphics white at its first pixel; `copies` counts whole-plane copies. */
  const javaPlane = () => {
    const state = { pending: true, whole: 0 };
    const reader = {
      copyDirtyInto: (image: ImageData, all = false) => {
        if (!all && !state.pending) return null;
        state.pending = false;
        if (all) state.whole++;
        image.data.set([148, 148, 148, 255, 148, 148, 148, 0]);
        return { x: 0, y: 0, width: 2, height: 1 };
      },
      size: () => ({ width: 1920, height: 1080 }),
      visible: () => true,
    } as unknown as Parameters<Compositor['drawBdj']>[0];
    return { state, reader };
  };

  it('reads a disc\'s Java graphics as they are over SDR video and as BT.2020 PQ over PQ video', () => {
    const { puts, compositor } = fake();
    const { state, reader } = javaPlane();
    compositor.drawVideo(sdr);
    compositor.drawBdj(reader);
    expect(puts.at(-1)!.data).toEqual(bt709);
    compositor.setHdrPeak(600);
    compositor.drawVideo(pq);
    compositor.drawBdj(reader);
    // nothing was published: the whole plane is copied and converted again
    expect(state.whole).toBe(2);
    const [want] = as(600);
    for (const v of puts.at(-1)!.data.slice(0, 3)) expect(Math.abs(v - want!)).toBeLessThanOrEqual(1);
    const count = puts.length;
    compositor.drawVideo(pq);
    compositor.drawBdj(reader);
    expect(puts).toHaveLength(count);
  });

  it('leaves a Java plane drawn in ordinary colours as it is over PQ video, for good', () => {
    const { puts, compositor } = fake();
    const state = { pending: true, whole: 0, value: 240 };
    const reader = {
      copyDirtyInto: (image: ImageData, all = false) => {
        if (!all && !state.pending) return null;
        state.pending = false;
        if (all) state.whole++;
        image.data.fill(state.value, 0, 80 * 80 * 4);
        return { x: 0, y: 0, width: 80 * 80, height: 1 };
      },
      size: () => ({ width: 1920, height: 1080 }),
      visible: () => true,
    } as unknown as Parameters<Compositor['drawBdj']>[0];
    compositor.drawVideo(pq);
    compositor.drawBdj(reader);
    // counted, found ordinary, and copied again whole without the conversion
    expect(state.whole).toBe(2);
    expect(puts.at(-1)!.data).toEqual([240, 240, 240, 240]);
    state.pending = true;
    state.value = 100;
    compositor.drawBdj(reader);
    expect(puts.at(-1)!.data).toEqual([100, 100, 100, 100]);
  });

  it('keeps reading Java graphics as PQ between playlists, until a frame says otherwise', () => {
    const { puts, compositor } = fake();
    const { state, reader } = javaPlane();
    compositor.drawVideo(pq);
    compositor.drawBdj(reader);
    const count = puts.length;
    compositor.startPlaylist(true);
    compositor.drawBdj(reader);
    expect(puts).toHaveLength(count);
    compositor.drawVideo(sdr);
    compositor.drawBdj(reader);
    expect(puts.at(-1)!.data).toEqual(bt709);
    expect(state.whole).toBe(2);
  });
});

describe('Compositor with a 3D pair', () => {
  function fake(anaglyph?: { process(frame: VideoFrame): OffscreenCanvas | null }) {
    const calls: Array<[string, ...unknown[]]> = [];
    const mainCtx = new Proxy({}, { get: (_t, prop: string) => (...args: unknown[]) => calls.push([prop, ...args]) });
    const main = { width: 1000, height: 1000, getContext: () => mainCtx } as unknown as OffscreenCanvas;
    const compositor = new Compositor(main, () => ({ getContext: () => new Proxy({}, { get: () => () => undefined }) }) as unknown as OffscreenCanvas, anaglyph ? { anaglyph: { ...anaglyph, dispose: () => undefined } } : {});
    const drawn = () => calls.filter(([n]) => n === 'drawImage' || n === 'setTransform');
    return { calls, compositor, drawn };
  }
  /** A pair of two 1920x1080 views side by side. */
  const pair = (): VideoFrame => {
    const frame = { displayWidth: 3840, displayHeight: 1080, codedWidth: 3840, codedHeight: 1080 } as unknown as VideoFrame;
    stereoFrames.add(frame);
    return frame;
  };
  const flat = { displayWidth: 1920, displayHeight: 1080, codedWidth: 1920, codedHeight: 1080 } as unknown as VideoFrame;
  const RECT = [0, 218, 1000, 563] as const; // one 16:9 view fitted into the square canvas
  const RESET = ['setTransform', 1, 0, 0, 1, 0, 0];

  it('draws the left view alone while 3D is off: the whole pair at twice the width, clipped to one view', () => {
    // no source rectangle: WebKit ignores one on a VideoFrame and would draw both views
    const { compositor, drawn, calls } = fake();
    const frame = pair();
    compositor.drawVideo(frame);
    expect(drawn()).toEqual([['drawImage', frame, 0, 218, 2000, 563]]);
    const names = calls.map(([n]) => n);
    const at = names.lastIndexOf('drawImage');
    expect(names.slice(at - 4, at + 2)).toEqual(['save', 'beginPath', 'rect', 'clip', 'drawImage', 'restore']);
    expect(calls[at - 2]).toEqual(['rect', ...RECT]);
  });

  it('draws the two views in the left and right halves, each the whole picture squeezed', () => {
    const { compositor, drawn } = fake();
    const frame = pair();
    compositor.setStereoMode('side-by-side');
    compositor.drawVideo(frame);
    expect(drawn()).toEqual([
      ['setTransform', 0.5, 0, 0, 1, 0, 0],
      ['drawImage', frame, 0, 218, 2000, 563],
      ['setTransform', 0.5, 0, 0, 1, 500, 0],
      ['drawImage', frame, -1000, 218, 2000, 563],
      RESET,
    ]);
  });

  it('draws the two views in the top and bottom halves', () => {
    const { compositor, drawn } = fake();
    const frame = pair();
    compositor.setStereoMode('top-bottom');
    compositor.drawVideo(frame);
    expect(drawn()).toEqual([
      ['setTransform', 1, 0, 0, 0.5, 0, 0],
      ['drawImage', frame, 0, 218, 2000, 563],
      ['setTransform', 1, 0, 0, 0.5, 0, 500],
      ['drawImage', frame, -1000, 218, 2000, 563],
      RESET,
    ]);
  });

  it('draws the anaglyph picture of the pair, and the left view where it cannot be made', () => {
    const mixed = { anaglyph: true } as unknown as OffscreenCanvas;
    const asked: VideoFrame[] = [];
    const yes = fake({ process: (f) => (asked.push(f), mixed) });
    const frame = pair();
    yes.compositor.setStereoMode('anaglyph');
    yes.compositor.drawVideo(frame);
    expect(asked).toEqual([frame]);
    expect(yes.drawn()).toEqual([['drawImage', mixed, ...RECT]]);
    for (const no of [fake({ process: () => null }), fake()]) {
      no.compositor.setStereoMode('anaglyph');
      no.compositor.drawVideo(frame);
      expect(no.drawn()).toEqual([['drawImage', frame, 0, 218, 2000, 563]]);
    }
  });

  it('draws a picture that is not a pair in both halves, so a 2D playlist shows flat on a 3D display', () => {
    const { compositor, drawn } = fake();
    compositor.setStereoMode('side-by-side');
    compositor.drawVideo(flat);
    expect(drawn()).toEqual([['setTransform', 0.5, 0, 0, 1, 0, 0], ['drawImage', flat, ...RECT], ['setTransform', 0.5, 0, 0, 1, 500, 0], ['drawImage', flat, ...RECT], RESET]);
  });

  it('draws a picture that is not a pair as ever in the other modes', () => {
    for (const mode of ['off', 'anaglyph'] as const) {
      const { compositor, drawn } = fake({ process: () => ({}) as OffscreenCanvas });
      compositor.setStereoMode(mode);
      compositor.drawVideo(flat);
      expect(drawn()).toEqual([['drawImage', flat, ...RECT]]);
    }
  });

  it('gives a pair to neither the shader stage nor the tone mapper, and lays text out over one view', () => {
    const { compositor } = fake();
    let shaded = 0;
    compositor.setShaderStage({ process: () => (shaded++, null) } as unknown as ShaderStage);
    compositor.drawVideo(pair());
    expect(shaded).toBe(0);
    const text: unknown[][] = [];
    compositor.drawText({ render: (...args: unknown[]) => { text.push(args); return 0; }, changed: () => false, visible: () => false }, 0, { offsetUs: 0, scale: 1 });
    expect(text[0]![2]).toEqual({ x: 0, y: 218, width: 1000, height: 563 });
    expect((text[0]![3] as { storage: unknown }).storage).toEqual({ width: 1920, height: 1080 });
  });

  it('moves the subtitle plane apart in the two eyes by its depth offset: in front of the screen, right in the left eye and left in the right', () => {
    vi.stubGlobal('ImageData', class { constructor(readonly data: Uint8ClampedArray, readonly width: number, readonly height: number) {} });
    try {
      const { compositor, drawn } = fake();
      compositor.setStereoMode('side-by-side');
      compositor.drawVideo(pair());
      compositor.setPgOffset(8); // pixels of the 1920-wide plane, drawn 1000 wide here
      const before = drawn().length;
      compositor.drawPg(new OverlayPlane(1920, 1080));
      const draws = drawn().slice(before).filter(([n]) => n === 'drawImage');
      expect(draws.map((d) => d[2] as number)[0]).toBeCloseTo((8 * 1000) / 1920, 3);
      expect(draws.map((d) => d[2] as number)[1]).toBeCloseTo((-8 * 1000) / 1920, 3);
      // with one picture for both eyes there is nothing to move apart
      compositor.setStereoMode('anaglyph');
      const again = drawn().length;
      compositor.drawPg(new OverlayPlane(1920, 1080));
      expect(drawn().slice(again).filter(([n]) => n === 'drawImage').map((d) => d[2])).toEqual([0]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('draws subtitles once for each eye in the split modes', () => {
    vi.stubGlobal('ImageData', class { constructor(readonly data: Uint8ClampedArray, readonly width: number, readonly height: number) {} });
    try {
      const { compositor, drawn } = fake();
      compositor.setStereoMode('top-bottom');
      compositor.drawVideo(pair());
      const before = drawn().length;
      const plane = new OverlayPlane(1920, 1080);
      compositor.drawPg(plane);
      const after = drawn().slice(before);
      expect(after.map(([n]) => n)).toEqual(['setTransform', 'drawImage', 'setTransform', 'drawImage', 'setTransform']);
      expect(after[1]!.slice(2)).toEqual([...RECT]);
      expect(after[3]!.slice(2)).toEqual([...RECT]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('Compositor.drawVisualizer', () => {
  function fake(width: number, height: number) {
    const main = new RecordingContext({ width, height });
    const made: Array<{ canvas: { width: number; height: number }; ctx: RecordingContext }> = [];
    const canvas = { width, height, getContext: () => main } as unknown as OffscreenCanvas;
    const compositor = new Compositor(canvas, (w, h) => {
      const c = { width: w, height: h, getContext: () => ctx };
      const ctx = new RecordingContext(c);
      made.push({ canvas: c, ctx });
      return c as unknown as OffscreenCanvas;
    });
    return { main, made, compositor };
  }
  const tone = (band: number): VisualFrame => {
    const bands = new Float32Array(BANDS);
    bands[band] = 0.8;
    return { stamp: 0, bands, level: 0.5, peak: band };
  };

  it('draws Beam over the whole canvas', () => {
    const { main, compositor } = fake(1280, 720);
    compositor.drawVisualizer('beam', tone(52), 1, 0);
    expect(main.ops[0]).toMatchObject({ op: 'fillRect', args: [0, 0, 1280, 720], fillStyle: '#070e26' });
    expect(main.ops.filter((o) => o.op === 'stroke').length).toBeGreaterThan(1);
  });

  it('draws only the background when off', () => {
    const { main, made, compositor } = fake(1280, 720);
    compositor.drawVisualizer('off', tone(52), 1, 0);
    expect(main.ops).toEqual([expect.objectContaining({ op: 'fillRect', args: [0, 0, 1280, 720], fillStyle: '#070e26' })]);
    expect(made).toEqual([]);
  });

  it("keeps Score's history on a canvas of its own, which clearVisualizer empties", () => {
    const { main, made, compositor } = fake(1280, 720);
    compositor.drawVisualizer('score', tone(52), 1, 0);
    compositor.drawVisualizer('score', tone(52), 1.5, 0);
    expect(made).toHaveLength(1);
    expect(made[0]!.ctx.ops.some((o) => o.op === 'fillRect')).toBe(true);
    expect(main.ops.some((o) => o.op === 'drawImage' && o.args[0] === made[0]!.canvas)).toBe(true);
    compositor.clearVisualizer();
    expect(made[0]!.ctx.ops.at(-1)?.op).toBe('clearRect');
    main.ops.length = 0;
    compositor.drawVisualizer('score', tone(52), 30, 0);
    expect(main.ops.some((o) => o.op === 'drawImage')).toBe(false);
  });

  it('lets its visualizer canvases go on releaseVisualizer, and makes them again for the next album', () => {
    const { main, made, compositor } = fake(1280, 720);
    compositor.drawVisualizer('score', tone(52), 1, 2);
    compositor.drawVisualizer('score', tone(52), 1.2, 2);
    expect(made).toHaveLength(2);
    compositor.releaseVisualizer();
    for (const m of made) expect(m.canvas).toMatchObject({ width: 0, height: 0 });
    compositor.drawVisualizer('score', tone(52), 1, 2);
    compositor.drawVisualizer('score', tone(52), 1.2, 2);
    expect(made).toHaveLength(4);
    expect(made.slice(2).map((m) => [m.canvas.width, m.canvas.height]).sort()).toEqual([[275, 360], [640, 360]]);
    expect(main.ops.at(-1)).toMatchObject({ op: 'drawImage', args: [made[2]!.canvas, 0, 0, 640, 360, 0, 0, 1280, 720] });
  });

  it('draws at half the resolution two steps down, stretched over the canvas', () => {
    const { main, made, compositor } = fake(1280, 720);
    compositor.drawVisualizer('beam', tone(52), 1, 2);
    expect(made).toHaveLength(1);
    expect(made[0]!.canvas).toMatchObject({ width: 640, height: 360 });
    expect(made[0]!.ctx.ops[0]).toMatchObject({ op: 'fillRect', args: [0, 0, 640, 360] });
    expect(main.ops.map((o) => o.op)).toEqual(['drawImage']);
    expect(main.ops[0]!.args).toEqual([made[0]!.canvas, 0, 0, 640, 360, 0, 0, 1280, 720]);
    // back at full resolution the canvas is drawn on directly
    main.ops.length = 0;
    compositor.drawVisualizer('beam', tone(52), 1, 1);
    expect(main.ops[0]).toMatchObject({ op: 'fillRect', args: [0, 0, 1280, 720] });
  });
});
