// SPDX-License-Identifier: LGPL-3.0-or-later
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api';
import type { EncodeSettings, Profile } from '../api-types';
import type { AppApi } from './app-api';
import { exampleName, SettingsPage } from './SettingsPage';

afterEach(cleanup);

const defaults: EncodeSettings = { kind: 'encode', crf: 25, preset: 4, filmGrain: 4, extraSvtArgs: [], opusBitrate: null, pgs: true, web: false, namePattern: 'episode-{n}', destination: 'folder' };
const standard: Profile = { id: 'default', name: 'Default', builtIn: true, settings: defaults };
const smallSettings: EncodeSettings = { ...defaults, crf: 32, opusBitrate: 96, extraSvtArgs: ['--lookahead', '40'] };
const small: Profile = { id: 'ab12', name: 'Small files', builtIn: false, settings: smallSettings };

function fakeApi(profiles: Profile[] = [standard, small], overrides: Partial<AppApi> = {}): AppApi {
  return {
    profiles: vi.fn(async () => profiles),
    createProfile: vi.fn(async (name, settings) => ({ id: 'cd34', name, builtIn: false, settings })),
    updateProfile: vi.fn(async (id, name, settings) => ({ id, name, builtIn: false, settings })),
    deleteProfile: vi.fn(async () => undefined),
    nas: vi.fn(async () => ({ paired: false })),
    pairNas: vi.fn(async () => ({ paired: true, host: '127.0.0.1', personName: 'Mika Owner', reachable: true, encodes: 'ready' })),
    unpairNas: vi.fn(async () => undefined),
    build: vi.fn(async () => ({ version: '1.0.0', channel: 'dev', commit: 'abc1234', commitsSince: 0 })),
    ...overrides,
  } as unknown as AppApi;
}

describe('SettingsPage', () => {
  it("shows the encoder's version", async () => {
    render(<SettingsPage api={fakeApi()} />);
    expect((await screen.findByTestId('encoder-version')).textContent).toBe('Seikou encoder 1.0.0 dev · abc1234');
  });

  it('lists the default first, with Duplicate instead of Edit', async () => {
    render(<SettingsPage api={fakeApi()} />);
    const items = await screen.findAllByRole('listitem');
    expect(within(items[0]!).getByText('Default')).toBeTruthy();
    expect(within(items[0]!).getByRole('button', { name: 'Duplicate Default' })).toBeTruthy();
    expect(within(items[0]!).queryByRole('button', { name: /Edit|Delete/ })).toBeNull();
    expect(within(items[1]!).getByRole('button', { name: 'Edit Small files' })).toBeTruthy();
  });

  it('editing a profile saves it', async () => {
    const api = fakeApi();
    render(<SettingsPage api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Small files' }));
    expect((screen.getByLabelText('Extra SVT-AV1 arguments') as HTMLInputElement).value).toBe('--lookahead 40');
    fireEvent.change(screen.getByLabelText('CRF'), { target: { value: '30' } });
    fireEvent.change(screen.getByLabelText('Opus bitrate (kb/s)'), { target: { value: '' } });
    fireEvent.click(screen.getByLabelText('Web package'));
    fireEvent.change(screen.getByLabelText('Extra SVT-AV1 arguments'), { target: { value: ' --lookahead   60 ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateProfile).toHaveBeenCalledTimes(1));
    expect(api.updateProfile).toHaveBeenCalledWith('ab12', 'Small files', {
      ...small.settings,
      crf: 30,
      opusBitrate: null,
      web: true,
      extraSvtArgs: ['--lookahead', '60'],
    });
  });

  it('a profile can send its episodes to the NAS by default, which turns the web package off', async () => {
    const api = fakeApi([standard, { ...small, settings: { ...smallSettings, web: true } }]);
    render(<SettingsPage api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Small files' }));
    expect((screen.getByLabelText('A folder on this Mac') as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByLabelText('The NAS (Encodes library)'));
    const web = screen.getByLabelText('Web package') as HTMLInputElement;
    expect(web.disabled).toBe(true);
    expect(web.checked).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateProfile).toHaveBeenCalledWith('ab12', 'Small files', { ...small.settings, web: false, destination: 'nas' }));
    expect(await screen.findByText(/no web package, episode-03\.mkv, to the NAS/)).toBeTruthy();
  });

  it('shows a server error next to the field it names', async () => {
    const api = fakeApi([standard, small], {
      updateProfile: vi.fn(async () => {
        throw new ApiError(400, 'bad-setting', 'CRF must be a whole number from 0 to 63.', { field: 'crf' });
      }),
    });
    render(<SettingsPage api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Small files' }));
    fireEvent.change(screen.getByLabelText('CRF'), { target: { value: '99' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const message = await screen.findByText('CRF must be a whole number from 0 to 63.');
    expect(screen.getByLabelText('CRF').getAttribute('aria-describedby')).toContain(message.id);
  });

  it('duplicating the default makes "Default (copy)" and opens it for editing', async () => {
    const api = fakeApi();
    render(<SettingsPage api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Duplicate Default' }));
    await waitFor(() => expect(api.createProfile).toHaveBeenCalledWith('Default (copy)', defaults));
    expect(((await screen.findByLabelText('Name')) as HTMLInputElement).value).toBe('Default (copy)');
  });

  it('Duplicate can be used twice', async () => {
    const api = fakeApi();
    render(<SettingsPage api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Duplicate Default' }));
    await waitFor(() => expect(api.createProfile).toHaveBeenCalledTimes(1));
    const again = screen.getByRole('button', { name: 'Duplicate Default' }) as HTMLButtonElement;
    await waitFor(() => expect(again.disabled).toBe(false));
    fireEvent.click(again);
    await waitFor(() => expect(api.createProfile).toHaveBeenCalledTimes(2));
  });

  it('deleting asks first', async () => {
    const api = fakeApi();
    render(<SettingsPage api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Small files' }));
    expect(api.deleteProfile).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Keep it' }));
    expect(api.deleteProfile).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete Small files' }));
    fireEvent.click(screen.getByRole('button', { name: 'Yes, delete' }));
    await waitFor(() => expect(api.deleteProfile).toHaveBeenCalledWith('ab12'));
    await waitFor(() => expect(screen.queryByText('Small files')).toBeNull());
  });

  it('pairing with the NAS posts the code and address and shows the pairing', async () => {
    const api = fakeApi();
    render(<SettingsPage api={api} />);
    const pair = (await screen.findByRole('button', { name: 'Pair' })) as HTMLButtonElement;
    expect(pair.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Pairing code'), { target: { value: ' K7QM-4XP2-R9TD ' } });
    fireEvent.change(screen.getByLabelText('NAS address'), { target: { value: 'http://127.0.0.1:4192/api/' } });
    fireEvent.click(pair);
    await waitFor(() => expect(api.pairNas).toHaveBeenCalledWith({ code: 'K7QM-4XP2-R9TD', base: 'http://127.0.0.1:4192/api/' }));
    expect((await screen.findByText(/Paired with/)).textContent).toBe('Paired with 127.0.0.1 as Mika Owner');
  });

  it('a pasted link is sent alone, and a refusal is shown', async () => {
    const api = fakeApi([standard], {
      pairNas: vi.fn(async () => {
        throw new ApiError(409, 'not-owner', 'That code is for a person who is not an owner.');
      }),
    });
    render(<SettingsPage api={api} />);
    fireEvent.change(await screen.findByLabelText('Or paste the pairing link'), { target: { value: 'https://seikou.example/?pair=K7QM4XP2R9TD&nas=x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Pair' }));
    expect((await screen.findByRole('alert')).textContent).toBe('That code is for a person who is not an owner.');
    expect(api.pairNas).toHaveBeenCalledWith({ link: 'https://seikou.example/?pair=K7QM4XP2R9TD&nas=x' });
  });

  it('says when the NAS keeps no encodes, and Unpair asks first', async () => {
    const api = fakeApi([standard], {
      nas: vi.fn(async () => ({ paired: true as const, host: 'nas.example', personName: 'Mika Owner', reachable: true, encodes: 'not-configured' as const })),
    });
    render(<SettingsPage api={api} />);
    expect(await screen.findByText(/ENCODES_MOUNT isn't set/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Unpair' }));
    expect(api.unpairNas).not.toHaveBeenCalled();
    expect(screen.getByText(/still lists it until an owner removes it/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Keep it' }));
    fireEvent.click(screen.getByRole('button', { name: 'Unpair' }));
    fireEvent.click(screen.getByRole('button', { name: 'Yes, unpair' }));
    await waitFor(() => expect(api.unpairNas).toHaveBeenCalledTimes(1));
    expect(await screen.findByLabelText('Pairing code')).toBeTruthy();
  });

  it('creates a remux profile', async () => {
    const api = fakeApi();
    render(<SettingsPage api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: 'New profile' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Remux grp' } });
    fireEvent.click(screen.getByLabelText("Remuxes (the disc's streams)"));
    expect(screen.queryByLabelText('CRF')).toBeNull();
    expect(screen.queryByLabelText('Output name pattern')).toBeNull();
    expect(screen.queryByLabelText('The NAS (Encodes library)')).toBeNull();
    expect(screen.getByText('Tokens: {res}, {audio}, {video}. The folder and files start with the release base you give when queueing.')).toBeTruthy();
    const tail = screen.getByLabelText('Release tail') as HTMLInputElement;
    expect(tail.value).toBe('{res}.BluRay.Remux.{audio}.{video}');
    fireEvent.change(tail, { target: { value: '{res}.BluRay.Remux.{audio}.{video}-grp' } });
    expect((screen.getByLabelText("Include the disc's PGS subtitles") as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText("Add a second release's tracks") as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText('A Japanese disc\'s remux also takes the English dub and English subtitles of the same episode from a US disc.')).toBeTruthy();
    expect((screen.getByLabelText('A folder on this Mac') as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.createProfile).toHaveBeenCalledWith('Remux grp', { kind: 'remux', tail: '{res}.BluRay.Remux.{audio}.{video}-grp', pgs: true, second: true, destination: 'folder' }));
    expect(await screen.findByText('Remux · {res}.BluRay.Remux.{audio}.{video}-grp')).toBeTruthy();
  });

  it("sends a remux profile's releases to the NAS's remux folder", async () => {
    const api = fakeApi();
    render(<SettingsPage api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: 'New profile' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Remux to NAS' } });
    fireEvent.click(screen.getByLabelText("Remuxes (the disc's streams)"));
    fireEvent.click(screen.getByLabelText('The NAS (remux folder)'));
    expect(screen.getByText("Each episode is uploaded once remuxed, then deleted here. The NAS needs pairing in Your NAS below and a remux folder (REMUX_MOUNT).")).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.createProfile).toHaveBeenCalledWith('Remux to NAS', { kind: 'remux', tail: '{res}.BluRay.Remux.{audio}.{video}', pgs: true, second: true, destination: 'nas' }));
    expect(await screen.findByText('Remux · {res}.BluRay.Remux.{audio}.{video}, to the NAS')).toBeTruthy();
  });

  it('shows a tail error beside the field', async () => {
    const remux: Profile = { id: 'ef56', name: 'Remux', builtIn: false, settings: { kind: 'remux', tail: '{res}.BluRay.Remux.{audio}.{video}', pgs: false } };
    const api = fakeApi([standard, remux], {
      updateProfile: vi.fn(async () => {
        throw new ApiError(400, 'bad-setting', 'A release tail has no dots at its ends.', { field: 'tail' });
      }),
    });
    render(<SettingsPage api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Remux' }));
    expect((screen.getByLabelText("Remuxes (the disc's streams)") as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText("Include the disc's PGS subtitles") as HTMLInputElement).checked).toBe(false);
    // settings saved before the switch read as on
    expect((screen.getByLabelText("Add a second release's tracks") as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByLabelText("Add a second release's tracks"));
    fireEvent.change(screen.getByLabelText('Release tail'), { target: { value: '.bad.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const message = await screen.findByText('A release tail has no dots at its ends.');
    expect(message.classList.contains('field-error')).toBe(true);
    expect(screen.getByLabelText('Release tail').getAttribute('aria-describedby')).toContain(message.id);
    expect(api.updateProfile).toHaveBeenCalledWith('ef56', 'Remux', { kind: 'remux', tail: '.bad.', pgs: false, second: false, destination: 'folder' });
  });

  it('shows the file name a pattern gives', () => {
    expect(exampleName('Show S01E{n}')).toBe('Show S01E03.mkv');
    expect(exampleName('plain')).toBe('plain.mkv');
  });
});
