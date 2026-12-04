// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { AlbumVisualizer, VISUALIZER_FRAME_MS, VisualizerPacer } from './visualizer';

describe('VisualizerPacer', () => {
  const late = VISUALIZER_FRAME_MS * 1.5 + 1;
  it('counts an interval up to one and a half frames as on time', () => {
    const p = new VisualizerPacer(0);
    for (let i = 1; i <= 6; i++) p.note(VISUALIZER_FRAME_MS * 1.5, i * 25);
    expect(p.step).toBe(0);
  });

  it('steps down after three late frames in a row, and not after two', () => {
    const p = new VisualizerPacer(0);
    let t = 0;
    // a 60 Hz display, seen
    for (let i = 0; i < 30; i++) p.note(VISUALIZER_FRAME_MS, (t += VISUALIZER_FRAME_MS));
    p.note(late, (t += 20));
    p.note(late, (t += 20));
    p.note(1, (t += 16));
    p.note(late, (t += 20));
    p.note(late, (t += 20));
    expect(p.step).toBe(0);
    p.note(late, (t += 20));
    expect(p.step).toBe(1);
    for (let i = 0; i < 3; i++) p.note(late, (t += 20));
    expect(p.step).toBe(2);
    for (let i = 0; i < 3; i++) p.note(late, (t += 20));
    expect(p.step).toBe(2);
  });

  it('steps back up after a second of frames on time', () => {
    const p = new VisualizerPacer(2);
    let t = 0;
    for (let i = 0; i < 60; i++) p.note(16, (t += 16));
    expect(p.step).toBe(2);
    p.note(16, (t += 60));
    expect(p.step).toBe(1);
    // a late frame starts the second again
    for (let i = 0; i < 30; i++) p.note(16, (t += 16));
    p.note(late, (t += 16));
    for (let i = 0; i < 40; i++) p.note(16, (t += 16));
    expect(p.step).toBe(1);
    for (let i = 0; i < 30; i++) p.note(16, (t += 16));
    expect(p.step).toBe(0);
  });

  it('takes the display interval from the pictures it sees: a steady 30 Hz display is on time', () => {
    const p = new VisualizerPacer(0);
    let t = 0;
    for (let i = 0; i < 120; i++) p.note(1000 / 30, (t += 1000 / 30));
    expect(p.step).toBe(0);
    expect(p.frameMs).toBeCloseTo(1000 / 30, 6);
    // on it, three intervals of 70 ms in a row are late
    for (let i = 0; i < 3; i++) p.note(70, (t += 70));
    expect(p.step).toBe(1);
  });

  it('judges a steady 60 Hz display as before: three intervals of 26 ms step down', () => {
    const p = new VisualizerPacer(0);
    let t = 0;
    for (let i = 0; i < 60; i++) p.note(1000 / 60, (t += 1000 / 60));
    expect(p.frameMs).toBeCloseTo(1000 / 60, 6);
    for (let i = 0; i < 2; i++) p.note(26, (t += 26));
    expect(p.step).toBe(0);
    p.note(26, (t += 26));
    expect(p.step).toBe(1);
  });

  it('keeps the estimate between 120 Hz and 24 Hz, and forgets it on a reset', () => {
    const p = new VisualizerPacer(0);
    let t = 0;
    for (let i = 0; i < 30; i++) p.note(2, (t += 2));
    expect(p.frameMs).toBeCloseTo(1000 / 120, 6);
    for (let i = 0; i < 30; i++) p.note(100, (t += 100));
    expect(p.frameMs).toBeCloseTo(1000 / 24, 6);
    p.resetInterval();
    expect(p.frameMs).toBe(VISUALIZER_FRAME_MS);
  });

  it('never goes past the steps it is given', () => {
    const p = new VisualizerPacer(1, 1);
    let t = 0;
    for (let i = 0; i < 9; i++) p.note(late, (t += 50));
    expect(p.step).toBe(1);
  });
});

describe('AlbumVisualizer', () => {
  it('reports the frame it last gave, its level and its peak band, and -1 with none', () => {
    const v = new AlbumVisualizer(48_000, 'beam', 0);
    expect(v.telemetry()).toEqual({ mode: 'beam', step: 0, level: 0, peakBand: -1 });
    const pcm = new Float32Array(48_000 * 2);
    for (let f = 0; f < 48_000; f++) pcm[2 * f] = pcm[2 * f + 1] = 0.25 * Math.sin((2 * Math.PI * 440 * f) / 48_000);
    v.push(pcm, 2, 0);
    const frame = v.frameAt(30_000);
    expect(frame?.peak).toBe(52);
    expect(v.telemetry()).toMatchObject({ mode: 'beam', peakBand: 52 });
    expect(v.telemetry().level).toBeGreaterThan(0.5);
    v.clear();
    expect(v.frameAt(30_000)).toBeNull();
    expect(v.telemetry().peakBand).toBe(-1);
  });

  it('keeps analysing while off, so a switch back has the sound already in the ring, and reports nothing shown', () => {
    const v = new AlbumVisualizer(48_000, 'beam', 0);
    const pcm = new Float32Array(48_000 * 2);
    for (let f = 0; f < 48_000; f++) pcm[2 * f] = pcm[2 * f + 1] = 0.25 * Math.sin((2 * Math.PI * 440 * f) / 48_000);
    v.frameAt(0);
    v.mode = 'off';
    v.push(pcm, 2, 0);
    expect(v.analysis.held).toBeGreaterThan(0);
    expect(v.telemetry()).toEqual({ mode: 'off', step: 0, level: 0, peakBand: -1 });
    v.mode = 'score';
    expect(v.frameAt(30_000)?.peak).toBe(52);
  });
});
