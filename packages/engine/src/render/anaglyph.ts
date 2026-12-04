// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * A 3D pair as one red and cyan picture, for coloured glasses, on WebGL2: the frame of a pair (the left eye's view in
 * its left half, the right eye's in its right half) is uploaded and one pass takes red from the left view and green
 * and blue from the right. The rules are in docs/superpowers/specs/2026-12-04-bluray-3d-design.md.
 * @internal
 */
import { TONE_MAP_VERTEX } from './tone-map';

/** Mixes the frames of 3D pairs into anaglyph pictures (the WebGL2 one, or a fake in tests). */
export interface AnaglyphStage {
  /**
   * The pair as a red and cyan picture of one view's size; null when it can't be made (no WebGL2, a lost context),
   * and the caller draws one view instead. The picture is on one canvas, the same every call, valid until the next
   * call; asking again for the same frame draws nothing new.
   */
  process(frame: VideoFrame): OffscreenCanvas | null;
  /** Frees the GPU resources; the next `process` makes them again. */
  dispose(): void;
}

/** One pixel of the anaglyph picture from the two views' pixels (R, G, B): the plain red and cyan mix. */
export function anaglyphPixel(left: readonly [number, number, number], right: readonly [number, number, number]): [number, number, number] {
  return [left[0], right[1], right[2]];
}

/** {@link anaglyphPixel} as a WebGL2 fragment shader over `pair`, the frame holding the two views side by side. */
export const ANAGLYPH_FRAGMENT = `#version 300 es
precision mediump float;
uniform sampler2D pair;
in vec2 uv;
out vec4 colour;
void main() {
  float red = texture(pair, vec2(uv.x * 0.5, uv.y)).r;
  vec2 cyan = texture(pair, vec2(uv.x * 0.5 + 0.5, uv.y)).gb;
  colour = vec4(red, cyan, 1.0);
}
`;

interface Gl {
  readonly canvas: OffscreenCanvas;
  readonly gl: WebGL2RenderingContext;
  readonly program: WebGLProgram;
  readonly texture: WebGLTexture;
}

/** How many times in a row making the context may fail before the stage stops trying. */
const MAX_FAILURES = 3;

/**
 * The WebGL2 anaglyph stage, on its own canvas from `createCanvas`, made at the first pair. A lost context is made
 * again at the next frame; after three failures in a row it gives up and answers null from then on.
 */
export function createWebGlAnaglyphStage(createCanvas: (width: number, height: number) => OffscreenCanvas): AnaglyphStage {
  let state: Gl | null = null;
  let failures = 0;
  let last: VideoFrame | null = null;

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
    const fragment = compile(gl.FRAGMENT_SHADER, ANAGLYPH_FRAGMENT);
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
    for (const [name, value] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]] as const) {
      gl.texParameteri(gl.TEXTURE_2D, name, value);
    }
    gl.uniform1i(gl.getUniformLocation(program, 'pair'), 0);
    return { canvas, gl, program, texture };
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
    process(frame) {
      const width = Math.floor((frame.visibleRect?.width ?? frame.codedWidth) / 2);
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
      if (last === frame && canvas.width === width && canvas.height === height) return canvas;
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      gl.viewport(0, 0, width, height);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, frame);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      if (gl.isContextLost()) {
        close();
        failures++;
        return null;
      }
      failures = 0;
      last = frame;
      return canvas;
    },
    dispose: close,
  };
}
