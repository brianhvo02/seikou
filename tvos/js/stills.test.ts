// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { BackgroundStill } from '@seikou/bdj/background';
import { fakeNatives } from './fake-natives';
import { StillScreen, tellingUnits } from './stills';

/** A PNG's first 24 bytes: enough for a size. */
function png(width: number, height: number): Uint8Array {
  const b = new Uint8Array(24);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, width);
  new DataView(b.buffer).setUint32(20, height);
  return b;
}
const whole = { x: 0, y: 0, width: 1, height: 1 };
const left = { x: 0, y: 0, width: 0.5, height: 1 };
function setUp() {
  const fake = fakeNatives(fetch);
  const lines: string[] = [];
  const screen = new StillScreen(fake.natives, (line) => void lines.push(line));
  /** The engine's own still over the screen, with room for two 1920×1080 pictures. */
  const still = new BackgroundStill({ decode: screen.decode, onChange: (s) => screen.setBackground(s), onError: (m) => void lines.push(m), maxDecodedBytes: () => 16 * 1024 * 1024 });
  return { fake, lines, screen, still };
}
const turns = async (): Promise<void> => { for (let i = 0; i < 4; i++) await Promise.resolve(); };

it('keeps a decoded still in the app and frees it once', async () => {
  const { fake, screen } = setUp();
  const image = await screen.decode(png(64, 36));
  expect(image).toMatchObject({ width: 64, height: 36 });
  expect([...fake.stills.kept]).toEqual([[1, { width: 64, height: 36 }]]);
  image.close();
  image.close();
  expect(fake.calls).toEqual(['stillFree 1']);
});
it('rejects a file the app refuses', async () => {
  const { fake, screen } = setUp();
  fake.stills.sizeOf = () => null;
  await expect(screen.decode(new Uint8Array(8))).rejects.toThrow('the app could not decode it');
});
it('shows a still where the engine puts it, the next before the last is freed, and hides it on a clear', async () => {
  const { fake, still } = setUp();
  still.show(png(1920, 1080), whole);
  await turns();
  still.show(png(64, 36), left);
  await turns();
  still.clear();
  expect(fake.calls).toEqual(['stillShow 1 0 0 1 1', 'stillShow 2 0 0 0.5 1', 'stillFree 1', 'stillHide', 'stillFree 2']);
  expect(fake.stills.kept.size).toBe(0);
});
it('never decodes a still over the engine’s budget', async () => {
  const { fake, lines, still } = setUp();
  still.show(png(3840, 2160), whole);
  await turns();
  expect(fake.stills.files).toEqual([]);
  expect(lines[0]).toMatch(/over the memory budget/);
});
it('frees a still that was decoded for nothing', async () => {
  const { fake, still } = setUp();
  still.show(png(64, 36), whole);
  still.clear();
  await turns();
  expect(fake.calls).toEqual(['stillFree 1']);
});
it('shows nothing in a rectangle with no width', async () => {
  const { fake, screen } = setUp();
  screen.setBackground({ image: await screen.decode(png(64, 36)), rect: { x: 0, y: 0, width: 0, height: 1 } });
  expect(fake.calls).toEqual(['stillHide']);
});
it('hides the still in place of one that is closed', async () => {
  const { fake, screen } = setUp();
  const image = await screen.decode(png(64, 36));
  image.close();
  screen.setBackground({ image, rect: whole });
  expect(fake.calls).toEqual(['stillFree 1', 'stillHide']);
});
it('rejects a file whose decoding throws', async () => {
  const { fake, screen } = setUp();
  fake.stills.sizeOf = () => {
    throw new Error('no memory');
  };
  await expect(screen.decode(png(64, 36))).rejects.toThrow('no memory');
});
it('puts the video where Java has it, and says once when a clip is left out', () => {
  const { fake, lines, screen } = setUp();
  screen.setVideoArea({ area: { x: 0.25, y: 0.5, width: 0.5, height: 0.5 }, clip: whole });
  screen.setVideoArea({ area: { x: NaN, y: 0, width: -1, height: 1 }, clip: { x: 0, y: 0.25, width: 1, height: 0.5 } });
  screen.setVideoArea({ area: whole, clip: { x: 0.1, y: 0, width: 0.5, height: 1 } });
  screen.setVideoArea(null);
  expect(fake.calls).toEqual(['videoPlace 0.25 0.5 0.5 0.5', 'videoPlace 0 0 0 1', 'videoPlace 0 0 1 1', 'videoWhole']);
  expect(lines).toEqual(['BD-J: the clip region of the video is not applied']);
});
describe('the last picture of a playlist that has ended', () => {
  const shown = async (screen: StillScreen) => screen.setBackground({ image: await screen.decode(png(64, 36)), rect: whole });
  const clears = (calls: string[]) => calls.filter((c) => c === 'vtClear').length;
  it('goes when the playlist ends under a still, once', async () => {
    const { fake, screen } = setUp();
    screen.unitGiven();
    await shown(screen);
    expect(clears(fake.calls)).toBe(0);
    screen.playlistCleared();
    screen.playlistCleared();
    expect(clears(fake.calls)).toBe(1);
  });
  it('goes when a still comes after the playlist ended', async () => {
    const { fake, screen } = setUp();
    screen.unitGiven();
    screen.playlistCleared();
    expect(clears(fake.calls)).toBe(0);
    await shown(screen);
    expect(fake.calls.at(-1)).toBe('vtClear');
  });
  it('leaves a stream that has begun alone', async () => {
    const { fake, screen } = setUp();
    screen.unitGiven();
    screen.playlistCleared();
    screen.unitGiven();
    await shown(screen);
    expect(clears(fake.calls)).toBe(0);
  });
  it('is never asked for where nothing played, or with no still', async () => {
    const { fake, screen } = setUp();
    await shown(screen);
    screen.playlistCleared();
    screen.setBackground(null);
    screen.unitGiven();
    screen.playlistCleared();
    expect(clears(fake.calls)).toBe(0);
  });
});
it('leaves nothing of a closed disc, and asks nothing where nothing was set', async () => {
  const { fake, screen } = setUp();
  screen.reset();
  expect(fake.calls).toEqual([]);
  const image = await screen.decode(png(64, 36));
  screen.setBackground({ image, rect: whole });
  screen.setVideoArea({ area: left, clip: whole });
  fake.calls.length = 0;
  screen.reset();
  image.close();
  expect(fake.calls).toEqual(['stillHide', 'stillFree 1', 'videoWhole']);
});
it('starts the next disc afresh: no picture to take away, and a clip is told of again', async () => {
  const { fake, lines, screen } = setUp();
  const clipped = { area: whole, clip: left };
  screen.unitGiven();
  screen.setVideoArea(clipped);
  screen.reset();
  screen.setBackground({ image: await screen.decode(png(64, 36)), rect: whole });
  screen.playlistCleared();
  screen.setVideoArea(clipped);
  expect(fake.calls).not.toContain('vtClear');
  expect(lines).toEqual(Array(2).fill('BD-J: the clip region of the video is not applied'));
});
it('tells of each unit handed to the app, and passes every call on', () => {
  const { fake } = setUp();
  let given = 0;
  const told = tellingUnits(fake.natives, () => void given++);
  told.vtDecode(new Uint8Array(1), 100, true, false);
  told.vtKeep(new Uint8Array(1), 200, true);
  told.vtClear();
  expect(given).toBe(2);
  expect(fake.deinterlace.decoded).toEqual([100]);
  expect(fake.deinterlace.kept).toEqual([200]);
  expect(fake.calls).toContain('vtClear');
});
