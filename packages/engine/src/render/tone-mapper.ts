// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The HDR to SDR conversion of the canvas path on WebGL2: a decoded PQ frame is uploaded as the browser hands it over
 * (PQ-coded BT.2020 R'G'B', 8 bits a channel) and one pass turns it into an sRGB picture (`tone-map.ts` has the maths
 * and the shader). The rules are in docs/superpowers/specs/2026-12-03-hdr-to-sdr-design.md.
 * @internal
 */
import { TONE_MAP_FRAGMENT, TONE_MAP_VERTEX } from './tone-map';

/** Converts decoded HDR frames to SDR pictures (the WebGL2 one, or a fake in tests). */
export interface ToneMapper {
  /**
   * The frame as an SDR picture at its visible size, for a stream whose peak is `peakNits` cd/m²; null when it can't
   * be made (no WebGL2, a lost context), and the caller draws the frame itself. The picture is on one canvas, the
   * same every call, valid until the next call; asking again for the same frame and peak draws nothing new.
   */
  process(frame: VideoFrame, peakNits: number): OffscreenCanvas | null;
  /** Frees the GPU resources; the next `process` makes them again. */
  dispose(): void;
}

interface Gl {
  readonly canvas: OffscreenCanvas;
  readonly gl: WebGL2RenderingContext;
  readonly program: WebGLProgram;
  readonly texture: WebGLTexture;
  readonly peak: WebGLUniformLocation | null;
}

/** How many times in a row making the context may fail before the tone mapper stops trying. */
const MAX_FAILURES = 3;

/**
 * The WebGL2 tone mapper, on its own canvas from `createCanvas`, made at the first HDR frame. A lost context is made
 * again at the next frame; after three failures in a row it gives up and answers null from then on.
 */
export function createWebGlToneMapper(createCanvas: (width: number, height: number) => OffscreenCanvas): ToneMapper {
  let state: Gl | null = null;
  let failures = 0;
  let last: { readonly frame: VideoFrame; readonly peak: number } | null = null;

  const open = (width: number, height: number): Gl | null => {
    const canvas = createCanvas(width, height);
    // preserveDrawingBuffer: the picture is read by a 2D drawImage after this call returns
    const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, premultipliedAlpha: false, preserveDrawingBuffer: true }) as WebGL2RenderingContext | null;
    if (!gl) return null;
    const compile = (type: number, source: string): WebGLShader | null => {
      const shader = gl.createShader(type);
      if (!shader) return null;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      return shader;
    };
    const vertex = compile(gl.VERTEX_SHADER, TONE_MAP_VERTEX);
    const fragment = compile(gl.FRAGMENT_SHADER, TONE_MAP_FRAGMENT);
    const program = gl.createProgram();
    const texture = gl.createTexture();
    if (!vertex || !fragment || !program || !texture) return null;
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
    gl.useProgram(program);
    gl.bindVertexArray(gl.createVertexArray());
    gl.bindTexture(gl.TEXTURE_2D, texture);
    for (const [name, value] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]] as const) {
      gl.texParameteri(gl.TEXTURE_2D, name, value);
    }
    gl.uniform1i(gl.getUniformLocation(program, 'frame'), 0);
    return { canvas, gl, program, texture, peak: gl.getUniformLocation(program, 'peak') };
  };

  const close = (): void => {
    if (state) {
      state.gl.deleteTexture(state.texture);
      state.gl.deleteProgram(state.program);
      state.canvas.width = state.canvas.height = 0;
    }
    state = null;
    last = null;
  };

  return {
    process(frame, peakNits) {
      const width = frame.visibleRect?.width ?? frame.codedWidth;
      const height = frame.visibleRect?.height ?? frame.codedHeight;
      if (!(width > 0 && height > 0)) return null;
      if (state?.gl.isContextLost()) close();
      if (!state) {
        if (failures >= MAX_FAILURES) return null;
        state = open(width, height);
        if (!state) {
          failures++;
          return null;
        }
      }
      const { canvas, gl } = state;
      if (last?.frame === frame && last.peak === peakNits && canvas.width === width && canvas.height === height) return canvas;
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      gl.viewport(0, 0, width, height);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, frame);
      gl.uniform1f(state.peak, peakNits);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      if (gl.isContextLost()) {
        close();
        failures++;
        return null;
      }
      failures = 0;
      last = { frame, peak: peakNits };
      return canvas;
    },
    dispose: close,
  };
}
