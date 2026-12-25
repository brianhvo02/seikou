// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * A gradient a {@link RecordingContext} made: its kind, its coordinates and the stops added to it.
 * @internal
 */
export interface RecordedGradient {
  readonly kind: 'linear' | 'radial';
  readonly coords: readonly number[];
  readonly stops: Array<[number, string]>;
  addColorStop(offset: number, colour: string): void;
}

/**
 * One drawing call a {@link RecordingContext} took, with the state it was drawn in: the path for a stroke, the
 * rectangle for a fill, the image and rectangles for a drawImage.
 * @internal
 */
export interface RecordedOp {
  readonly op: 'fillRect' | 'clearRect' | 'stroke' | 'drawImage';
  readonly args: readonly unknown[];
  readonly path: ReadonlyArray<readonly [number, number]>;
  readonly fillStyle: string | RecordedGradient;
  readonly strokeStyle: string | RecordedGradient;
  readonly shadowColor: string;
  readonly shadowBlur: number;
  readonly lineWidth: number;
  readonly composite: string;
}

interface DrawState {
  fillStyle: string | RecordedGradient;
  strokeStyle: string | RecordedGradient;
  shadowColor: string;
  shadowBlur: number;
  lineWidth: number;
  lineCap: string;
  globalCompositeOperation: string;
}

/**
 * A stand-in for a 2D canvas context that draws nothing and records every drawing call with the state it was made in,
 * so the visualizer's tests can check what would be painted (lines, fills, colours) without a canvas.
 * @internal
 */
export class RecordingContext {
  /** Every drawing call, in order. */
  readonly ops: RecordedOp[] = [];
  /** Every gradient made, in order. */
  readonly gradients: RecordedGradient[] = [];
  private state: DrawState = { fillStyle: '#000', strokeStyle: '#000', shadowColor: 'rgba(0, 0, 0, 0)', shadowBlur: 0, lineWidth: 1, lineCap: 'butt', globalCompositeOperation: 'source-over' };
  private readonly saved: DrawState[] = [];
  private path: Array<[number, number]> = [];

  /** The canvas this context draws on, when a test gives it one. */
  constructor(readonly canvas: { width: number; height: number } = { width: 0, height: 0 }) {}

  /** As CanvasRenderingContext2D's. */
  get fillStyle(): string | RecordedGradient { return this.state.fillStyle; }
  set fillStyle(v: string | RecordedGradient) { this.state.fillStyle = v; }
  /** As CanvasRenderingContext2D's. */
  get strokeStyle(): string | RecordedGradient { return this.state.strokeStyle; }
  set strokeStyle(v: string | RecordedGradient) { this.state.strokeStyle = v; }
  /** As CanvasRenderingContext2D's. */
  get shadowColor(): string { return this.state.shadowColor; }
  set shadowColor(v: string) { this.state.shadowColor = v; }
  /** As CanvasRenderingContext2D's. */
  get shadowBlur(): number { return this.state.shadowBlur; }
  set shadowBlur(v: number) { this.state.shadowBlur = v; }
  /** As CanvasRenderingContext2D's. */
  get lineWidth(): number { return this.state.lineWidth; }
  set lineWidth(v: number) { this.state.lineWidth = v; }
  /** As CanvasRenderingContext2D's. */
  get lineCap(): string { return this.state.lineCap; }
  set lineCap(v: string) { this.state.lineCap = v; }
  /** As CanvasRenderingContext2D's. */
  get globalCompositeOperation(): string { return this.state.globalCompositeOperation; }
  set globalCompositeOperation(v: string) { this.state.globalCompositeOperation = v; }

  /** The drawing state now (styles, line, shadow, compositing), as a copy. */
  stateSnapshot(): Readonly<Record<string, unknown>> {
    return { ...this.state, saved: this.saved.length };
  }

  /** As CanvasRenderingContext2D's. */
  save(): void {
    this.saved.push({ ...this.state });
  }

  /** As CanvasRenderingContext2D's. */
  restore(): void {
    const s = this.saved.pop();
    if (s) this.state = s;
  }

  /** As CanvasRenderingContext2D's. */
  beginPath(): void {
    this.path = [];
  }

  /** As CanvasRenderingContext2D's. */
  moveTo(x: number, y: number): void {
    this.path.push([x, y]);
  }

  /** As CanvasRenderingContext2D's. */
  lineTo(x: number, y: number): void {
    this.path.push([x, y]);
  }

  /** As CanvasRenderingContext2D's. */
  stroke(): void {
    this.record('stroke', []);
  }

  /** As CanvasRenderingContext2D's. */
  fillRect(x: number, y: number, w: number, h: number): void {
    this.record('fillRect', [x, y, w, h]);
  }

  /** As CanvasRenderingContext2D's. */
  clearRect(x: number, y: number, w: number, h: number): void {
    this.record('clearRect', [x, y, w, h]);
  }

  /** As CanvasRenderingContext2D's. */
  drawImage(...args: unknown[]): void {
    this.record('drawImage', args);
  }

  /** As CanvasRenderingContext2D's. */
  createLinearGradient(x0: number, y0: number, x1: number, y1: number): RecordedGradient {
    return this.gradient('linear', [x0, y0, x1, y1]);
  }

  /** As CanvasRenderingContext2D's. */
  createRadialGradient(x0: number, y0: number, r0: number, x1: number, y1: number, r1: number): RecordedGradient {
    return this.gradient('radial', [x0, y0, r0, x1, y1, r1]);
  }

  /** As CanvasRenderingContext2D's; the transform isn't recorded. */
  setTransform(): void {}

  private gradient(kind: 'linear' | 'radial', coords: number[]): RecordedGradient {
    const stops: Array<[number, string]> = [];
    const g: RecordedGradient = { kind, coords, stops, addColorStop: (offset, colour) => void stops.push([offset, colour]) };
    this.gradients.push(g);
    return g;
  }

  private record(op: RecordedOp['op'], args: unknown[]): void {
    const s = this.state;
    this.ops.push({ op, args, path: this.path.map(([x, y]) => [x, y] as const), fillStyle: s.fillStyle, strokeStyle: s.strokeStyle, shadowColor: s.shadowColor, shadowBlur: s.shadowBlur, lineWidth: s.lineWidth, composite: s.globalCompositeOperation });
  }
}

/** A recording context as the 2D context type the drawing takes. @internal */
export function asContext(ctx: RecordingContext): OffscreenCanvasRenderingContext2D {
  return ctx as unknown as OffscreenCanvasRenderingContext2D;
}

/** Whether a colour is the background, `--ice`, or on the ramp from `--laser` to `--cyan`, at any opacity. @internal */
export function inPalette(colour: string): boolean {
  if (colour === '#070e26') return true;
  const m = /^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/.exec(colour);
  if (!m) return false;
  const [r, g, b] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (r === 7 && g === 14 && b === 38) return true;
  if (r === 237 && g === 241 && b === 255) return true;
  if (b !== 255 || r < 91 || r > 94 || g < 140 || g > 224) return false;
  // on the line between the two ends, to rounding
  const t = (g - 140) / 84;
  return Math.abs(91 + 3 * t - r) <= 0.5;
}
