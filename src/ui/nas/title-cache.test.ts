// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it, vi } from 'vitest';
import type { TitleDetail, TitleSummary } from '@seikou/nas/nas-api';
import type { NasClient } from './nas-client';
import { TitleCache, filterQuery, titleCacheOf } from './title-cache';

const detail = { title: { id: 'lantern', name: 'Lantern Road' } } as unknown as TitleDetail;
const summaries = [{ id: 'orchard', name: 'The Glass Orchard' }] as unknown as TitleSummary[];

const client = () => ({
  titles: vi.fn<NasClient['titles']>(() => Promise.resolve(summaries)),
  title: vi.fn<NasClient['title']>(() => Promise.resolve(detail)),
});

describe('TitleCache', () => {
  it('asks for the list once until everything is forgotten', async () => {
    const nas = client();
    const cache = new TitleCache(nas);
    expect(await cache.titles()).toBe(summaries);
    await cache.titles();
    expect(nas.titles).toHaveBeenCalledTimes(1);
    cache.forgetTitles();
    await cache.titles();
    expect(nas.titles).toHaveBeenCalledTimes(2);
  });

  it('asks for a title once until it is forgotten', async () => {
    const nas = client();
    const cache = new TitleCache(nas);
    expect(await cache.title('lantern')).toBe(detail);
    await cache.title('lantern');
    expect(nas.title).toHaveBeenCalledTimes(1);
    cache.forgetTitle('lantern');
    await cache.title('lantern');
    expect(nas.title).toHaveBeenCalledTimes(2);
  });

  it('forgets one title and keeps another cached', async () => {
    const nas = client();
    const cache = new TitleCache(nas);
    await cache.title('lantern');
    await cache.title('orchard');
    cache.forgetTitle('lantern');
    await cache.title('orchard');
    expect(nas.title).toHaveBeenCalledTimes(2);
    await cache.title('lantern');
    expect(nas.title).toHaveBeenCalledTimes(3);
  });

  it('keeps each set of filters its own entry, and forgets them together', async () => {
    const nas = client();
    const cache = new TitleCache(nas);
    const filters = { audio: 'jpn' };
    await cache.title('lantern');
    await cache.title('lantern', filters);
    expect(nas.title).toHaveBeenCalledTimes(2);
    expect(nas.title).toHaveBeenLastCalledWith('lantern', filters);
    cache.forgetTitle('lantern');
    await cache.title('lantern');
    await cache.title('lantern', filters);
    expect(nas.title).toHaveBeenCalledTimes(4);
  });

  it('does not cache a load that failed', async () => {
    const nas = client();
    nas.title.mockRejectedValueOnce(new Error('offline'));
    nas.titles.mockRejectedValueOnce(new Error('offline'));
    const cache = new TitleCache(nas);
    await expect(cache.title('lantern')).rejects.toThrow('offline');
    await expect(cache.titles()).rejects.toThrow('offline');
    expect(await cache.title('lantern')).toBe(detail);
    expect(await cache.titles()).toBe(summaries);
    expect(nas.title).toHaveBeenCalledTimes(2);
    expect(nas.titles).toHaveBeenCalledTimes(2);
  });
});

describe('titleCacheOf', () => {
  it('keeps one cache per client', () => {
    const a = client() as unknown as NasClient;
    const b = client() as unknown as NasClient;
    expect(titleCacheOf(a)).toBe(titleCacheOf(a));
    expect(titleCacheOf(a)).not.toBe(titleCacheOf(b));
  });
});

describe('filterQuery', () => {
  it('is empty with no filter set', () => {
    expect(filterQuery({})).toBe('');
  });
});
