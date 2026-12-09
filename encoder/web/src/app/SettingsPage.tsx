// SPDX-License-Identifier: LGPL-3.0-or-later
import { formatBuild, type BuildInfo } from '@seikou/nas/build-info';
import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ApiError } from '../api';
import type { EncodeSettings, Profile, ProfileSettings, RemuxSettings } from '../api-types';
import type { AppApi } from './app-api';
import { NasPairing } from './NasPairing';
import { useDocumentTitle } from './place';

/** What the page needs: the backend client. */
export interface SettingsPageProps {
  /** The backend client. */
  readonly api: AppApi;
}

/** The file name a pattern gives episode 3, as the encode writes it (the number is padded to two digits). */
export function exampleName(pattern: string): string {
  return `${pattern.trim().replaceAll('{n}', '03')}.mkv`;
}

/** The settings of the built-in profile, which a new profile starts from. */
export const STARTING_SETTINGS: EncodeSettings = {
  kind: 'encode',
  crf: 25,
  preset: 4,
  filmGrain: 4,
  extraSvtArgs: [],
  opusBitrate: null,
  pgs: true,
  web: false,
  namePattern: 'episode-{n}',
  destination: 'folder',
};

/** The release tail a new remux profile starts with: no release group. */
export const STARTING_TAIL = '{res}.BluRay.Remux.{audio}.{video}';

/** The settings as one line of plain words, for a profile's row: "Remux · <tail>" for a remux (", to the NAS" for one to the NAS). */
export function profileSummary(s: ProfileSettings): string {
  if (s.kind === 'remux') return `Remux · ${s.tail}${s.destination === 'nas' ? ', to the NAS' : ''}`;
  const parts = [
    `CRF ${s.crf}`,
    `preset ${s.preset}`,
    `film grain ${s.filmGrain}`,
    s.opusBitrate === null ? 'Opus default' : `Opus ${s.opusBitrate} kb/s`,
    s.pgs ? 'with PGS' : 'no PGS',
    s.web ? 'web package' : 'no web package',
    exampleName(s.namePattern),
    ...(s.destination === 'nas' ? ['to the NAS'] : []),
  ];
  return parts.join(', ');
}

/** A field's text as the number it stands for; NaN (refused by the server, naming the field) when blank or not a number. */
const numberOf = (text: string): number => (text.trim() === '' ? Number.NaN : Number(text));

interface Draft {
  name: string;
  /** What the profile makes. */
  kind: ProfileSettings['kind'];
  /** A remux's release tail. */
  tail: string;
  crf: string;
  preset: string;
  filmGrain: string;
  opusBitrate: string;
  pgs: boolean;
  /** A remux's switch for a second release's tracks. */
  second: boolean;
  web: boolean;
  namePattern: string;
  extraSvtArgs: string;
  /** Where the episodes go by default; the queue dialog starts on it. */
  destination: EncodeSettings['destination'];
}

function draftOf(name: string, settings: ProfileSettings): Draft {
  // a remux's draft keeps the starting encode fields, so switching to Encodes shows them filled in
  const s = settings.kind === 'encode' ? settings : { ...STARTING_SETTINGS, pgs: settings.pgs };
  return {
    name,
    kind: settings.kind,
    tail: settings.kind === 'remux' ? settings.tail : STARTING_TAIL,
    crf: String(s.crf),
    preset: String(s.preset),
    filmGrain: String(s.filmGrain),
    opusBitrate: s.opusBitrate === null ? '' : String(s.opusBitrate),
    pgs: s.pgs,
    second: settings.kind === 'remux' ? settings.second !== false : true,
    web: s.web,
    namePattern: s.namePattern,
    extraSvtArgs: s.extraSvtArgs.join(' '),
    destination: settings.kind === 'remux' ? (settings.destination ?? 'folder') : s.destination,
  };
}

function settingsOf(d: Draft): ProfileSettings {
  if (d.kind === 'remux') return { kind: 'remux', tail: d.tail, pgs: d.pgs, second: d.second, destination: d.destination } satisfies RemuxSettings;
  return {
    kind: 'encode',
    crf: numberOf(d.crf),
    preset: numberOf(d.preset),
    filmGrain: numberOf(d.filmGrain),
    extraSvtArgs: d.extraSvtArgs.split(/\s+/).filter((a) => a !== ''),
    // text that is not a number goes as typed, so the server refuses it and names the field (null would mean "default")
    opusBitrate: d.opusBitrate.trim() === '' ? null : Number.isNaN(Number(d.opusBitrate)) ? (d.opusBitrate as never) : Number(d.opusBitrate),
    pgs: d.pgs,
    // the NAS takes MKVs only, so a NAS profile makes no web package
    web: d.destination === 'nas' ? false : d.web,
    namePattern: d.namePattern,
    destination: d.destination,
  };
}

interface FormProps {
  /** The profile being edited, or null for a new one. */
  readonly profile: Profile | null;
  readonly onSave: (name: string, settings: ProfileSettings) => Promise<void>;
  readonly onCancel: () => void;
}

/** The fields of one profile, with the server's complaint beside the field it names. */
function ProfileForm({ profile, onSave, onCancel }: FormProps) {
  const id = useId();
  const [draft, setDraft] = useState<Draft>(draftOf(profile?.name ?? '', profile?.settings ?? STARTING_SETTINGS));
  const [busy, setBusy] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Readonly<Record<string, string>>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((d) => ({ ...d, [key]: value }));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setFieldErrors({});
    setProblem(null);
    try {
      await onSave(draft.name, settingsOf(draft));
    } catch (err) {
      const field = err instanceof ApiError ? err.details.field : undefined;
      const message = err instanceof Error ? err.message : String(err);
      if (typeof field === 'string') setFieldErrors({ [field]: message });
      else setProblem(message);
      setBusy(false);
    }
  };

  /** One labelled control with its hint and, when the server refused it, the message beside it. */
  const field = (key: keyof Draft, label: string, hint: ReactNode, control: 'text' | 'number', extra: { placeholder?: string; spellCheck?: boolean } = {}) => {
    const hintId = `${id}-${key}-hint`;
    const errorId = `${id}-${key}-error`;
    const error = fieldErrors[key];
    return (
      <div className="field">
        <label className="field-label" htmlFor={`${id}-${key}`}>
          {label}
        </label>
        <input
          id={`${id}-${key}`}
          type={control}
          value={String(draft[key])}
          onChange={(e) => set(key, e.target.value as never)}
          aria-invalid={error === undefined ? undefined : true}
          aria-describedby={error === undefined ? hintId : `${hintId} ${errorId}`}
          {...extra}
        />
        <span className="hint" id={hintId}>
          {hint}
        </span>
        {error !== undefined && (
          <span className="error field-error" id={errorId} role="alert">
            {error}
          </span>
        )}
      </div>
    );
  };

  const remux = draft.kind === 'remux';
  return (
    <form className="profile-form" onSubmit={(e) => void submit(e)}>
      {field('name', 'Name', remux ? 'Shown when you queue a remux.' : 'Shown when you queue an encode.', 'text')}
      <fieldset className="field profile-kind" aria-labelledby={`${id}-kind`}>
        <legend className="field-label" id={`${id}-kind`}>
          Makes
        </legend>
        <label className="check">
          <input type="radio" name={`${id}-kind`} checked={!remux} onChange={() => set('kind', 'encode')} />
          <span>Encodes (AV1)</span>
        </label>
        <label className="check">
          <input type="radio" name={`${id}-kind`} checked={remux} onChange={() => set('kind', 'remux')} />
          <span>Remuxes (the disc's streams)</span>
        </label>
        {fieldErrors.kind !== undefined && (
          <span className="error field-error" role="alert">
            {fieldErrors.kind}
          </span>
        )}
      </fieldset>
      {remux ? (
        <>
          {field('tail', 'Release tail', 'Tokens: {res}, {audio}, {video}. The folder and files start with the release base you give when queueing.', 'text', {
            spellCheck: false,
          })}
          <div className="field">
            <label className="check">
              <input type="checkbox" checked={draft.pgs} onChange={(e) => set('pgs', e.target.checked)} />
              <span>Include the disc's PGS subtitles</span>
            </label>
          </div>
          <div className="field">
            <label className="check">
              <input type="checkbox" checked={draft.second} onChange={(e) => set('second', e.target.checked)} />
              <span>Add a second release's tracks</span>
            </label>
            <span className="hint">A Japanese disc's remux also takes the English dub and English subtitles of the same episode from a US disc.</span>
          </div>
          <fieldset className="field profile-destination" aria-labelledby={`${id}-remux-destination`}>
            <legend className="field-label" id={`${id}-remux-destination`}>
              Where the remux goes
            </legend>
            <label className="check">
              <input type="radio" name={`${id}-remux-destination`} checked={draft.destination === 'folder'} onChange={() => set('destination', 'folder')} />
              <span>A folder on this Mac</span>
            </label>
            <label className="check">
              <input type="radio" name={`${id}-remux-destination`} checked={draft.destination === 'nas'} onChange={() => set('destination', 'nas')} />
              <span>The NAS (remux folder)</span>
            </label>
            <span className="hint">
              {draft.destination === 'nas'
                ? 'Each episode is uploaded once remuxed, then deleted here. The NAS needs pairing in Your NAS below and a remux folder (REMUX_MOUNT).'
                : 'The queue dialog asks for the folder.'}
            </span>
          </fieldset>
        </>
      ) : (
        <>
          <div className="field-pair">
            {field('crf', 'CRF', '0 to 63. Lower is better quality and bigger files.', 'number')}
            {field('preset', 'Preset', '-1 to 13. Lower is slower and better.', 'number')}
            {field('filmGrain', 'Film grain', '0 to 50. Grain the player adds back; 0 is none.', 'number')}
            {field('opusBitrate', 'Opus bitrate (kb/s)', '6 to 512 for each audio track. Blank lets opusenc choose.', 'number', { placeholder: "opusenc's default" })}
          </div>
          <div className="field">
            <label className="check">
              <input type="checkbox" checked={draft.pgs} onChange={(e) => set('pgs', e.target.checked)} />
              <span>PGS subtitles</span>
            </label>
            <span className="hint">Keep the disc's picture subtitles in each episode.</span>
            <label className="check">
              <input
                type="checkbox"
                checked={draft.web && draft.destination !== 'nas'}
                disabled={draft.destination === 'nas'}
                onChange={(e) => set('web', e.target.checked)}
              />
              <span>Web package</span>
            </label>
            <span className="hint">
              {draft.destination === 'nas' ? 'Not made for the NAS, which plays the MKV itself.' : 'Also write each episode as a folder for the web player.'}
            </span>
          </div>
          <fieldset className="field profile-destination" aria-labelledby={`${id}-destination`}>
            <legend className="field-label" id={`${id}-destination`}>
              Where the episodes go
            </legend>
            <label className="check">
              <input type="radio" name={`${id}-destination`} checked={draft.destination === 'folder'} onChange={() => set('destination', 'folder')} />
              <span>A folder on this Mac</span>
            </label>
            <label className="check">
              <input type="radio" name={`${id}-destination`} checked={draft.destination === 'nas'} onChange={() => set('destination', 'nas')} />
              <span>The NAS (Encodes library)</span>
            </label>
            <span className="hint">The queue dialog starts on this choice. The NAS needs pairing in Your NAS below.</span>
          </fieldset>
          {field(
            'namePattern',
            'Output name pattern',
            <>
              {'{n}'} is the episode number. Episode 3 is saved as <span className="num">{exampleName(draft.namePattern)}</span>.
            </>,
            'text',
          )}
          {field(
            'extraSvtArgs',
            'Extra SVT-AV1 arguments',
            "Separated by spaces and added after the encoder's own, so a value that contains a space isn't supported. Options set by the fields above are refused.",
            'text',
            { placeholder: '--lookahead 40', spellCheck: false },
          )}
        </>
      )}
      {problem !== null && (
        <p className="error" role="alert">
          {problem}
        </p>
      )}
      <div className="form-actions">
        <button type="submit" className="primary" disabled={busy}>
          Save
        </button>
        <button type="button" className="quiet" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

interface RowProps {
  readonly profile: Profile;
  readonly editing: boolean;
  readonly onEdit: () => void;
  readonly onCancel: () => void;
  readonly onSave: (name: string, settings: ProfileSettings) => Promise<void>;
  readonly onDuplicate: () => Promise<void>;
  readonly onDelete: () => Promise<void>;
}

/** One profile: its name and settings in a line, then Edit (Duplicate for the built-in one) and Delete, or the form. */
function ProfileRow({ profile, editing, onEdit, onCancel, onSave, onDuplicate, onDelete }: RowProps) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  /** False once the row is gone (a deleted profile), so a late answer sets no state. */
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const run =async (action: () => Promise<void>) => {
    setBusy(true);
    setProblem(null);
    try {
      await action();
    } catch (e) {
      if (mounted.current) {
        setProblem(e instanceof Error ? e.message : String(e));
        setConfirming(false);
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <li className="profile">
      <div className="profile-head">
        <div className="profile-text">
          <span className="profile-name">{profile.name}</span>
          {profile.builtIn && <span className="tag">Built in</span>}
          <span className="muted profile-summary">{profileSummary(profile.settings)}</span>
        </div>
        {!editing && (
          <div className="profile-actions">
            {profile.builtIn ? (
              <button type="button" className="quiet" disabled={busy} aria-label={`Duplicate ${profile.name}`} onClick={() => void run(onDuplicate)}>
                Duplicate
              </button>
            ) : confirming ? (
              <>
                <span className="muted">Delete this profile?</span>
                <button type="button" className="quiet danger" disabled={busy} onClick={() => void run(onDelete)}>
                  Yes, delete
                </button>
                <button type="button" className="quiet" disabled={busy} onClick={() => setConfirming(false)}>
                  Keep it
                </button>
              </>
            ) : (
              <>
                <button type="button" className="quiet" aria-label={`Edit ${profile.name}`} onClick={onEdit}>
                  Edit
                </button>
                <button type="button" className="quiet" aria-label={`Delete ${profile.name}`} onClick={() => setConfirming(true)}>
                  Delete
                </button>
              </>
            )}
          </div>
        )}
      </div>
      {problem !== null && (
        <p className="error" role="alert">
          {problem}
        </p>
      )}
      {editing && <ProfileForm profile={profile} onSave={onSave} onCancel={onCancel} />}
    </li>
  );
}

/**
 * The Settings page: the settings profiles. The built-in Default comes first and is only duplicated; the others
 * are edited in place, duplicated and deleted after a confirmation. A profile makes encodes (CRF, preset, film grain,
 * Opus bitrate, PGS, web package, where the episodes go by default, output name pattern, extra SVT-AV1 arguments) or
 * remuxes (the release tail, whether the disc's PGS and a second release's tracks go in, and whether the release goes to a
 * folder or the NAS's remux folder). A refused value is shown beside its field. Under them, "Your
 * NAS" pairs the encoder with the NAS (`NasPairing`).
 */
export function SettingsPage({ api }: SettingsPageProps) {
  useDocumentTitle('Settings · Seikou encoder');
  const [profiles, setProfiles] = useState<readonly Profile[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** The id of the profile open for editing, `new` for the form that makes one, or null. */
  const [editing, setEditing] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setProfiles(await api.profiles());
      setLoadError(null);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : String(e));
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  const [build, setBuild] = useState<BuildInfo | null>(null);
  useEffect(() => {
    api.build().then(setBuild, () => {});
  }, [api]);

  return (
    <main className="content wide">
      <div className="page-head">
        <h1 className="page-title">Settings</h1>
        <button type="button" className="quiet" disabled={profiles === null || editing === 'new'} onClick={() => setEditing('new')}>
          New profile
        </button>
      </div>
      <p className="muted content-lead">
        A profile is a named set of settings for encodes or remuxes. Queuing copies the profile you pick into the job, so changing a profile
        later leaves queued and finished jobs as they were.
      </p>
      {loadError !== null && (
        <p className="error" role="alert">
          {loadError}
        </p>
      )}
      {profiles !== null && (
        <ul className="profile-list">
          {profiles.map((p) => (
            <ProfileRow
              key={p.id}
              profile={p}
              editing={editing === p.id}
              onEdit={() => setEditing(p.id)}
              onCancel={() => setEditing(null)}
              onSave={async (name, settings) => {
                const saved = await api.updateProfile(p.id, name, settings);
                setProfiles((all) => all?.map((x) => (x.id === saved.id ? saved : x)) ?? null);
                setEditing(null);
              }}
              onDuplicate={async () => {
                const copy = await api.createProfile(`${p.name} (copy)`, p.settings);
                setProfiles((all) => [...(all ?? []), copy]);
                setEditing(copy.id);
              }}
              onDelete={async () => {
                await api.deleteProfile(p.id);
                setProfiles((all) => all?.filter((x) => x.id !== p.id) ?? null);
              }}
            />
          ))}
        </ul>
      )}
      {editing === 'new' && (
        <section className="profile-new" aria-labelledby="new-profile-heading">
          <h2 id="new-profile-heading">New profile</h2>
          <ProfileForm
            profile={null}
            onCancel={() => setEditing(null)}
            onSave={async (name, settings) => {
              const made = await api.createProfile(name, settings);
              setProfiles((all) => [...(all ?? []), made]);
              setEditing(null);
            }}
          />
        </section>
      )}
      <NasPairing api={api} />
      {build && (
        <p className="muted" data-testid="encoder-version">
          Seikou encoder {formatBuild(build)}
        </p>
      )}
    </main>
  );
}
