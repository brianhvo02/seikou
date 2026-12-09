import { describe, expect, it } from 'vitest';
import { remuxSegmentProblem } from './remux-name';

describe('remuxSegmentProblem', () => {
  it.each(['Lantern Road S01 [grp]', 'a', 'x'.repeat(240), '灯'.repeat(80), 'a.b', 'a..b'])('takes %j', (name) => {
    expect(remuxSegmentProblem(name)).toBeNull();
  });

  it.each([
    ['', 'empty'],
    ['.', 'dot'],
    ['..', 'dot'],
    ['.Lantern.Road.S01', 'dot'],
    ['a/b', 'slash'],
    ['a\\b', 'slash'],
    ['a\0b', 'control'],
    ['a\nb', 'control'],
    ['a\x7fb', 'control'],
    ['x'.repeat(241), 'bytes long'],
  ])('refuses %j', (name, why) => {
    expect(remuxSegmentProblem(name)).toContain(why === 'dot' ? 'dot' : why === 'empty' ? 'empty' : why);
  });

  it('counts UTF-8 bytes, not characters', () => {
    const name = '灯'.repeat(81); // 81 characters, 243 bytes
    expect(remuxSegmentProblem(name)).toContain('243 bytes');
  });
});
