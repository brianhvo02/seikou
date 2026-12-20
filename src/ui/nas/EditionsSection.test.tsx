// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { DiscSlot, EditionSummary, SeasonDetail, TitleDetail } from '@seikou/nas/nas-api';
import { EditionsSection } from './EditionsSection';
import { NasHttpError } from './nas-client';

afterEach(cleanup);

const edition = (key: string, label: string, over: Partial<EditionSummary> = {}): EditionSummary => ({
  key, label, region: null, publisher: null, catalogueNumbers: [], languages: { audio: ['jpn'], subtitles: [] }, discCount: 2, preferred: false, shown: false, ...over,
});
const JP = edition('set:jp', 'Japan · 6 discs', { region: 'JP', preferred: true, shown: true });
const US = edition('set:us', 'US · 2 discs', { region: 'US', languages: { audio: ['jpn', 'eng'], subtitles: ['eng'] } });
const slot = (n: number, id: string): DiscSlot => ({ number: n, label: `Disc ${n}`, copies: [{ discId: id, root: 'Anime', folder: `Paper Kite Vol.${n}`, displayName: null }], rereadReason: null, episodes: null });
const season = (editions: EditionSummary[]): SeasonDetail => ({
  id: 'anilist:900#season', label: 'Paper Kite', number: 1, seasonNumber: 1, part: null, joins: null, prequelId: null, seriesId: 'anilist:900',
  discs: [slot(1, 'jp1'), slot(2, 'jp2')], episodes: null, extras: [], editions,
});
const detail = (editions: EditionSummary[], kind: TitleDetail['title']['kind'] = 'series'): TitleDetail => ({
  title: { id: 'anilist:900', kind, names: { display: null, english: 'Paper Kite', romaji: null, native: null, synonyms: [] }, poster: null, year: 2020, seasons: 1, discs: 8, addedAt: 1, own: false },
  banner: null, seasons: [season(editions)], related: [], extras: [], seriesId: 'anilist:900', splitFrom: null, joinedWith: null,
});

function fakeAdmin(editions: EditionSummary[] = [JP, US]) {
  return {
    editions: vi.fn(async () => ({ seasons: [{ seasonId: 'anilist:900#season', editions }] })),
    renameEdition: vi.fn(async () => {}),
    moveDiscEdition: vi.fn(async () => {}),
    setPreferredEdition: vi.fn(async () => {}),
  };
}

it('a title whose seasons hold one edition each shows no editions section and asks nothing', async () => {
  const one = fakeAdmin([JP]);
  const { container: c1 } = render(<EditionsSection nas={{ admin: one }} detail={detail([JP])} onChanged={() => {}} />);
  await Promise.resolve();
  expect(c1.innerHTML).toBe('');
  expect(one.editions).not.toHaveBeenCalled();
  cleanup();
  const admin = fakeAdmin([]);
  const { container } = render(<EditionsSection nas={{ admin }} detail={detail([])} onChanged={() => {}} />);
  await Promise.resolve();
  expect(container.innerHTML).toBe('');
  expect(admin.editions).not.toHaveBeenCalled();
});

it("shows how far a season's other-release line-ups have got, and nothing without any", async () => {
  const admin = { ...fakeAdmin(), editions: vi.fn(async () => ({ seasons: [{ seasonId: 'anilist:900#season', editions: [JP, US], lineUps: { ready: 9, pending: 2, refused: 1 } }] })) };
  render(<EditionsSection nas={{ admin }} detail={detail([JP, US])} onChanged={() => {}} />);
  expect((await screen.findByTestId('edition-lineups')).textContent).toBe('Other-release tracks: 9 lined up, 2 waiting, 1 can’t be lined up');
  cleanup();
  render(<EditionsSection nas={{ admin: fakeAdmin() }} detail={detail([JP, US])} onChanged={() => {}} />);
  await screen.findAllByTestId('edition-row');
  expect(screen.queryByTestId('edition-lineups')).toBeNull();
});

it('owners can rename, move and set preferred', async () => {
  const admin = fakeAdmin();
  const onChanged = vi.fn();
  render(<EditionsSection nas={{ admin }} detail={detail([JP, US])} onChanged={onChanged} />);
  const rows = await screen.findAllByTestId('edition-row');
  expect(rows.map((r) => r.getAttribute('data-key'))).toEqual(['set:jp', 'set:us']);
  expect(within(rows[0]!).getByTestId('edition-preferred').textContent).toBe('Preferred');
  expect(within(rows[1]!).getByTestId('edition-languages').textContent).toBe('English dub, English subs');

  // rename: only the fields that changed are sent, and an emptied label goes back to the built one
  fireEvent.click(within(rows[1]!).getByTestId('edition-rename'));
  fireEvent.change(screen.getByTestId('edition-label-input'), { target: { value: 'Paper Kite US Blu-ray' } });
  fireEvent.click(screen.getByTestId('edition-save'));
  await waitFor(() => expect(admin.renameEdition).toHaveBeenCalledWith('set:us', { label: 'Paper Kite US Blu-ray' }));
  await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  fireEvent.click(within(screen.getAllByTestId('edition-row')[1]!).getByTestId('edition-rename'));
  fireEvent.change(screen.getByTestId('edition-label-input'), { target: { value: '' } });
  fireEvent.change(screen.getByTestId('edition-region-input'), { target: { value: 'gb' } });
  fireEvent.click(screen.getByTestId('edition-save'));
  await waitFor(() => expect(admin.renameEdition).toHaveBeenLastCalledWith('set:us', { label: null, region: 'GB' }));

  // move a disc of the shown edition to the other edition
  const discs = await screen.findAllByTestId('edition-disc');
  expect(discs.map((d) => d.textContent)).toEqual([expect.stringContaining('Disc 1'), expect.stringContaining('Disc 2')]);
  fireEvent.change(within(discs[1]!).getByTestId('edition-move'), { target: { value: 'set:us' } });
  await waitFor(() => expect(admin.moveDiscEdition).toHaveBeenCalledWith('jp2', 'set:us'));
  expect(screen.getByTestId('edition-move-note').textContent).toBe('To move discs of another edition, open the season and pick it there first.');
  const back = within(screen.getAllByTestId('edition-disc')[0]!).getByTestId('edition-move') as HTMLSelectElement;
  const automatic = [...back.options].find((o) => o.textContent === 'Back to automatic')!;
  fireEvent.change(back, { target: { value: automatic.value } });
  await waitFor(() => expect(admin.moveDiscEdition).toHaveBeenLastCalledWith('jp1', null));

  // set the preferred edition, and give it back to the automatic rule
  fireEvent.click(within(screen.getAllByTestId('edition-row')[1]!).getByTestId('edition-prefer'));
  await waitFor(() => expect(admin.setPreferredEdition).toHaveBeenCalledWith('anilist:900', 'set:us'));
  fireEvent.click(screen.getByTestId('edition-prefer-auto'));
  await waitFor(() => expect(admin.setPreferredEdition).toHaveBeenLastCalledWith('anilist:900', null));
  await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(6));
});

it('merges an edition into another and says plainly when that would go in a circle', async () => {
  const admin = { ...fakeAdmin(), renameEdition: vi.fn(async () => { throw new NasHttpError(409, 'merge-cycle'); }) };
  render(<EditionsSection nas={{ admin }} detail={detail([JP, US])} onChanged={() => {}} />);
  const rows = await screen.findAllByTestId('edition-row');
  fireEvent.change(within(rows[1]!).getByTestId('edition-merge'), { target: { value: 'set:jp' } });
  await waitFor(() => expect(admin.renameEdition).toHaveBeenCalledWith('set:us', { mergeInto: 'set:jp' }));
  const error = await screen.findByTestId('editions-error');
  expect(error.textContent).toBe('That merge would go in a circle: Japan · 6 discs is already merged into US · 2 discs. Undo that merge first.');
  expect(error.textContent).not.toContain('409');
});

it('disables the buttons while a change is saved', async () => {
  let release = (): void => {};
  const admin = { ...fakeAdmin(), setPreferredEdition: vi.fn(() => new Promise<void>((r) => (release = r))) };
  render(<EditionsSection nas={{ admin }} detail={detail([JP, US])} onChanged={() => {}} />);
  const rows = await screen.findAllByTestId('edition-row');
  fireEvent.click(within(rows[1]!).getByTestId('edition-prefer'));
  await waitFor(() => expect((within(rows[1]!).getByTestId('edition-prefer') as HTMLButtonElement).disabled).toBe(true));
  release();
  await waitFor(() => expect((within(screen.getAllByTestId('edition-row')[1]!).getByTestId('edition-prefer') as HTMLButtonElement).disabled).toBe(false));
});

it('hides on a NAS without the editions routes, and says when the list did not load', async () => {
  const gone = { ...fakeAdmin(), editions: vi.fn(async () => { throw new NasHttpError(404, 'not found'); }) };
  const { container } = render(<EditionsSection nas={{ admin: gone }} detail={detail([JP, US])} onChanged={() => {}} />);
  await waitFor(() => expect(gone.editions).toHaveBeenCalled());
  await Promise.resolve();
  expect(container.innerHTML).toBe('');
  cleanup();
  const failed = { ...fakeAdmin(), editions: vi.fn(async () => { throw new Error('offline'); }) };
  render(<EditionsSection nas={{ admin: failed }} detail={detail([JP, US])} onChanged={() => {}} />);
  expect(await screen.findByText('The editions didn’t load.')).toBeTruthy();
});

it('on a movie or music title, the move note points at the switch above', async () => {
  for (const kind of ['movie', 'music'] as const) {
    render(<EditionsSection nas={{ admin: fakeAdmin() }} detail={detail([JP, US], kind)} onChanged={() => {}} />);
    expect((await screen.findByTestId('edition-move-note')).textContent).toBe('To move discs of another edition, pick it above first.');
    cleanup();
  }
});

it('marks the editions the title, asked for with filters, says match', async () => {
  // the owner's list carries no marks: they come from the detail, which was asked for with the filters
  const admin = fakeAdmin();
  render(<EditionsSection nas={{ admin }} detail={detail([{ ...JP, matches: false }, { ...US, matches: true }])} onChanged={() => {}} />);
  const rows = await screen.findAllByTestId('edition-row');
  expect(rows.map((r) => r.getAttribute('data-match'))).toEqual([null, 'true']);
  expect(within(rows[1]!).getByTestId('edition-match').textContent).toBe('Matches');
  expect(within(rows[0]!).queryByTestId('edition-match')).toBeNull();
});
