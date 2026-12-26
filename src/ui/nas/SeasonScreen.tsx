import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode } from 'react';
import type { DiscRef, DiscSlot, EditionSummary, EpisodeRef, FansubTitleState, PlaylistProgress, SeasonDetail, StoredSubtitle } from '@seikou/nas/nas-api';
import { FormatBadges } from './DynamicRangeBadge';
import { LanguageMarks } from './LanguageMarks';
import { EditionSwitch } from './EditionSwitch';
import { hasEditions } from './edition-model';
import { FansubEpisodePanel } from './FansubEpisodePanel';
import { FansubLine } from './FansubLine';
import { episodeMark, trackChip } from './fansub-model';
import { DiscListingsPanel } from './DiscListingsPanel';
import { FileDifferently, type OwnerFiling } from './FileDifferently';
import type { NasClient } from './nas-client';
import { episodePart, episodeProgress, type EpisodePart } from './resume-model';
import { SubtitleList, useDiscKeys, useManifests, useStoredSubtitles } from './SubtitleList';
import { SubtitleUpload } from './SubtitleUpload';
import { languageTag, ownerListing, seasonSubtitleTarget, shownEditionSubs, tagsByEpisode } from './subtitle-model';
import type { PreflightDisc } from './Preflight';
import { copiesLabel, discHeading, episodeMeta, seasonLabel } from './title-model';
import { nameLang } from '../name-lang';
import { seasonTabs, type SeasonTab } from './title-screen-model';

/** Opens a disc's pre-flight, at an episode's playlist when one is given, and at its part of that playlist when it is one. */
export type OpenDisc = (disc: PreflightDisc, playlistId?: string, part?: EpisodePart) => void;

const lastSegment = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** A title's disc as the pre-flight shows it: its display name or folder name; its size comes from the manifest. */
export function preflightDisc(ref: DiscRef): PreflightDisc {
  return { id: ref.discId, name: ref.displayName ?? lastSegment(ref.folder), kind: ref.folder.toLowerCase().endsWith('.iso') ? 'iso' : 'folder', sizeBytes: null };
}

interface DiscListProps {
  readonly season: SeasonDetail;
  readonly discs: readonly DiscSlot[];
  readonly onOpen: OpenDisc;
  /** For owners: "File differently…" on each copy. */
  readonly owner?: OwnerFiling;
  /** The title these discs are listed under: owners then get "Where this disc is listed…" on each copy. */
  readonly title?: { readonly id: string; readonly name: string };
}

/**
 * Disc cards: the disc and its episodes, how many copies, then one line per copy (drive and folder) that opens it, and
 * for owners a way to file that copy differently and, on a disc shown elsewhere than it was filed, a "Re-filed" mark
 * with the reason.
 */
export function DiscList({ season, discs, onOpen, owner, title }: DiscListProps): ReactElement {
  const current = title && { ...title, season: season.number, seriesId: season.seriesId, seasonLabel: season.seasonNumber === null ? null : seasonLabel(season) };
  return (
    <ul className="title-list">
      {discs.map((d, i) => {
        const copies = copiesLabel(d);
        return (
          <li key={`${d.label}:${i}`} className="disc-card" data-testid="disc-card">
            <div className="disc-card-head">
              <span className="title-row-name">{discHeading(season, d)}</span>
              {copies && <span className="title-muted">{copies}</span>}
            </div>
            {owner && d.rereadReason && (
              // shown elsewhere than the owner filed it: the mark says why, for owners only
              <p className="disc-refiled" data-testid="disc-refiled">
                <span className="tag">Re-filed</span> <span className="title-muted">{d.rereadReason}</span>
              </p>
            )}
            {d.copies.map((c) => {
              const copy = (
                <button key={c.discId} type="button" className="disc-copy" data-testid="disc-copy" onClick={() => onOpen(preflightDisc(c), d.playlistId)}>
                  <span className="disc-copy-drive">{c.root}</span>
                  <span className="disc-copy-folder" lang={nameLang(c.folder)}>
                    {c.folder}
                  </span>
                  <FormatBadges range={c.dynamicRange} threeD={c.threeD} format={c.format} />
                  <LanguageMarks languages={c.languages} />
                </button>
              );
              if (!owner) return copy;
              return (
                <div key={c.discId} className="disc-copy-owned">
                  {copy}
                  <FileDifferently owner={owner} disc={c} label={c.displayName ?? lastSegment(c.folder)} />
                  {current && <DiscListingsPanel owner={owner} disc={c} title={current} label={c.displayName ?? lastSegment(c.folder)} />}
                </div>
              );
            })}
          </li>
        );
      })}
    </ul>
  );
}

interface EpisodeRowProps {
  readonly number: number;
  /** The episode's own title, after "Episode N"; null for none. */
  readonly name: string | null;
  /** Under the name: its length, its disc. */
  readonly meta: string;
  /** How far into the episode this person is, 0–100; null for no bar. */
  readonly percent: number | null;
  readonly onClick: () => void;
  /** `data-*` attributes for the row (tests and focus find rows by them). */
  readonly data?: Readonly<Record<string, string>>;
  /** Shown after the name, before the progress bar (subtitle tags, a watched mark). */
  readonly children?: ReactNode;
}

/** An episode's row: its number, "Episode N · title", a line under it and the progress bar; a click plays it. */
export function EpisodeRow({ number, name, meta, percent, onClick, data = {}, children }: EpisodeRowProps): ReactElement {
  const attrs = Object.fromEntries(Object.entries(data).map(([k, v]) => [`data-${k}`, v]));
  return (
    <button type="button" className="episode-row" data-testid="episode-row" data-number={number} {...attrs} onClick={onClick}>
      <span className="episode-number">{number}</span>
      <span className="title-row-text">
        <span className="title-row-name">
          Episode {number}
          {name && <span className="title-muted"> · {name}</span>}
        </span>
        {meta && <span className="title-muted">{meta}</span>}
      </span>
      {children}
      {percent !== null && (
        <span className="episode-progress" data-testid="episode-progress" role="img" aria-label={`${percent}% watched`}>
          <i style={{ width: `${percent}%` }} />
        </span>
      )}
    </button>
  );
}

interface SeasonScreenProps {
  /**
   * For this person's progress through the title's episodes, the languages stored for them, and on a season of two or
   * more editions the manifests of the shown edition's discs (which of the stored subtitles are on them).
   */
  readonly nas: Pick<NasClient, 'titleProgress' | 'subtitlesForTitle' | 'manifest'>;
  readonly titleId: string;
  readonly seriesName: string;
  /** 'Season 2', 'Extras', … */
  readonly heading: string;
  readonly season: SeasonDetail;
  /** The title's seasons' ids: an episode upload naming none of them is listed to owners as not attached. */
  readonly seasonIds: readonly string[];
  /** The episodes in the seasons ahead of this one (`seasonBefore`), for a release's running numbers. */
  readonly seasonsBefore?: number;
  readonly onBack: () => void;
  readonly onOpen: OpenDisc;
  /** For owners: "File differently…" on the discs, and uploading and managing subtitles. */
  readonly owner?: OwnerFiling;
  /** On a season of two or more editions: saves this person's pick and shows the title again with it. */
  readonly onPickEdition?: (edition: EditionSummary) => Promise<void>;
  /** The library's filters' line (`FilterLine`) while the title was asked for with them, under the heading. */
  readonly filterLine?: ReactNode;
}

type Tab = SeasonTab;
const TABS: readonly Tab[] = ['episodes', 'discs'];

/**
 * A season: Episodes and Discs tabs, or the discs alone when its episodes aren't known; on a season of two or more
 * editions, the edition switch above them, and only the shown edition's discs, episodes and stored subtitles.
 */
export function SeasonScreen({ nas, titleId, seriesName, heading, season, seasonIds, seasonsBefore, onBack, onOpen, owner, onPickEdition, filterLine }: SeasonScreenProps): ReactElement {
  const episodes = season.episodes;
  /** Places by disc id and playlist id; null until known (or when the NAS has none to give). */
  const [progress, setProgress] = useState<Readonly<Record<string, Readonly<Record<string, PlaylistProgress>>>> | null>(null);
  useEffect(() => {
    if (!episodes) return;
    let live = true;
    nas.titleProgress(titleId).then(
      (p) => live && setProgress(p),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [nas, titleId, episodes]);
  // Stored subtitles: language tags on the episodes for everyone; the upload sheet and the list for owners.
  const { subs, error: subsError, reload } = useStoredSubtitles(nas, titleId, episodes !== null || owner !== undefined);
  // attachments name the season's own raw series, which in a joined title may not be the title's
  const target = useMemo(() => seasonSubtitleTarget(titleId, season), [titleId, season]);
  const editions = hasEditions(season);
  // the shown edition's disc keys tell its episode uploads from another edition's, so everyone reads its manifests
  const manifestOf = useManifests(owner?.nas ?? (editions ? nas : null));
  const discKeys = useDiscKeys(
    manifestOf,
    target,
    (owner !== undefined && (subs ?? []).some((s) => s.attachment.kind === 'chapter')) || (editions && (subs ?? []).some((s) => s.attachment.kind === 'episode' && s.attachment.seasonId === season.id)),
  );
  const shown = useMemo(() => (subs ? shownEditionSubs(subs, season, discKeys.loaded ? new Set(discKeys.keys.keys()) : null) : null), [subs, season, discKeys]);
  const tags = useMemo(() => tagsByEpisode((shown ?? []).filter((s) => s.attached !== false), season.id), [shown, season.id]);
  const listing = useMemo(() => (shown ? ownerListing(shown, { id: season.id, discKeys: new Set(discKeys.keys.keys()) }, new Set(seasonIds)) : null), [shown, season.id, discKeys, seasonIds]);
  // Fansubs, for owners: the run's state (the line reports it), the fansub tracks of each episode and the open panel.
  const [fansub, setFansub] = useState<FansubTitleState | null>(null);
  const [panelFor, setPanelFor] = useState<number | null>(null);
  const fansubsByEpisode = useMemo(() => {
    const byEpisode = new Map<number, StoredSubtitle[]>();
    if (!owner) return byEpisode;
    for (const s of shown ?? []) {
      if (s.source === undefined || s.attached === false || s.attachment.kind !== 'episode' || s.attachment.seasonId !== season.id) continue;
      byEpisode.set(s.attachment.episode, [...(byEpisode.get(s.attachment.episode) ?? []), s]);
    }
    return byEpisode;
  }, [shown, season.id, owner]);
  const [adding, setAdding] = useState(false);
  const [uploading, setUploading] = useState(false);
  const uploadPanel = useId();
  const [tab, setTab] = useState<Tab>(seasonTabs(season)[0]!);
  const ids = useId();
  const tabId = (t: Tab): string => `${ids}-tab-${t}`;
  const panelId = (t: Tab): string => `${ids}-panel-${t}`;
  const tabRefs = useRef<Partial<Record<Tab, HTMLButtonElement | null>>>({});
  /** Arrow keys, Home and End move between the tabs, selecting as they go (roving tabIndex). */
  const onTabKey = (e: KeyboardEvent<HTMLButtonElement>): void => {
    const at = TABS.indexOf(tab);
    const next = e.key === 'ArrowRight' ? (at + 1) % TABS.length : e.key === 'ArrowLeft' ? (at + TABS.length - 1) % TABS.length : e.key === 'Home' ? 0 : e.key === 'End' ? TABS.length - 1 : -1;
    if (next < 0) return;
    e.preventDefault();
    setTab(TABS[next]!);
    tabRefs.current[TABS[next]!]?.focus();
  };

  const playEpisode = (e: EpisodeRef): void => {
    const copy = season.discs.flatMap((d) => d.copies).find((c) => c.discId === e.discId);
    const disc = copy ? preflightDisc(copy) : { id: e.discId, name: '', kind: 'folder' as const, sizeBytes: null };
    onOpen({ ...disc, name: disc.name ? `Episode ${e.number} · ${disc.name}` : `Episode ${e.number}` }, e.playlistId, episodePart(e));
  };

  return (
    <section className="titles season-screen" data-testid="season-screen">
      <header className="season-head">
        <button type="button" className="title-back" aria-label={`Back to ${seriesName}`} onClick={onBack}>
          <span aria-hidden="true">‹</span>
        </button>
        <div className="season-head-text">
          <span className="title-muted">{seriesName}</span>
          <h2 tabIndex={-1} data-focus-heading="">
            {heading}
          </h2>
        </div>
        {owner && (
          <button type="button" className="subtitle-add" data-testid="subtitle-add" aria-expanded={adding} aria-controls={uploadPanel} disabled={uploading} onClick={() => setAdding((a) => !a)}>
            ＋ Subtitles
          </button>
        )}
      </header>
      {filterLine}
      {owner && adding && (
        <div id={uploadPanel}>
          <SubtitleUpload
            nas={owner.nas}
            target={target}
            manifestOf={manifestOf}
            onDone={() => {
              setAdding(false);
              reload();
            }}
            onCancel={() => setAdding(false)}
            onBusy={setUploading}
            onUploaded={reload}
            seasonsBefore={seasonsBefore}
            searchName={seriesName}
          />
        </div>
      )}
      {owner && episodes && <FansubLine nas={owner.nas} titleId={titleId} seasonId={season.id} onChanged={reload} onState={setFansub} />}
      {onPickEdition && <EditionSwitch titleId={titleId} season={season} onPick={onPickEdition} />}
      {episodes && (
        <div className="segmented" role="tablist" aria-label="Season view">
          {TABS.map((t) => (
            <button
              key={t}
              ref={(el) => {
                tabRefs.current[t] = el;
              }}
              type="button"
              role="tab"
              id={tabId(t)}
              aria-controls={panelId(t)}
              aria-selected={tab === t}
              tabIndex={tab === t ? 0 : -1}
              className={tab === t ? 'selected' : ''}
              data-testid="season-tab"
              data-tab={t}
              onClick={() => setTab(t)}
              onKeyDown={onTabKey}
            >
              {t === 'episodes' ? 'Episodes' : 'Discs'}
            </button>
          ))}
        </div>
      )}
      {episodes && (
        <ul className="title-list" role="tabpanel" id={panelId('episodes')} aria-labelledby={tabId('episodes')} hidden={tab !== 'episodes'}>
          {episodes.map((e) => {
            const percent = episodeProgress(progress, e.discId, e.playlistId, episodePart(e));
            const languages = tags.get(e.number) ?? [];
            const tracks = fansubsByEpisode.get(e.number) ?? [];
            const episodeKey = `${season.id}#${e.number}`;
            const mark = owner && fansub ? episodeMark(tracks, fansub.episodes[episodeKey], tracks.some((s) => s.stale === true)) : null;
            // an owner gets a button beside the row that opens the episode's fansubs; the row itself always plays
            const reviewing = owner !== undefined && (tracks.length > 0 || fansub?.episodes[episodeKey]?.status === 'not-found');
            return (
              <li key={`${e.discId}:${e.playlistId}:${e.number}`} className={reviewing ? 'episode-item' : undefined}>
                <EpisodeRow number={e.number} name={e.name} meta={episodeMeta(season, e)} percent={percent} onClick={() => playEpisode(e)}>
                  {languages.length > 0 && (
                    <span className="episode-tags" aria-label={`Subtitles: ${languages.join(', ')}`}>
                      {[...new Set(languages.map(languageTag))].map((t) => (
                        <span key={t} className="tag" data-testid="episode-subtitle-tag">
                          {t}
                        </span>
                      ))}
                    </span>
                  )}
                </EpisodeRow>
                {reviewing && (
                  <button type="button" className="fansub-open" data-testid="fansub-open" aria-label={`Fansubs for episode ${e.number}`} aria-expanded={panelFor === e.number} aria-controls={`${ids}-fansubs-${e.number}`} onClick={() => setPanelFor(panelFor === e.number ? null : e.number)}>
                    {tracks.map((t) => (
                      <span key={t.id} className="fansub-chip" data-testid="fansub-chip">{trackChip(t)}</span>
                    ))}
                    {mark && <span className="fansub-mark" data-testid="fansub-mark" data-tone={mark.tone}>{mark.text}</span>}
                    {!mark && tracks.length === 0 && <span className="fansub-chip">Fansubs</span>}
                  </button>
                )}
                {owner && reviewing && panelFor === e.number && (
                  <div id={`${ids}-fansubs-${e.number}`}>
                    <FansubEpisodePanel nas={owner.nas} target={target} manifestOf={manifestOf} tracks={tracks} mark={fansub?.episodes[episodeKey]} onChanged={reload} />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <div {...(episodes ? { role: 'tabpanel', id: panelId('discs'), 'aria-labelledby': tabId('discs'), hidden: tab !== 'discs' } : {})}>
        <DiscList season={season} discs={season.discs} onOpen={onOpen} owner={owner} title={{ id: titleId, name: seriesName }} />
        {season.extras.length > 0 && (
          <>
            <h3 className="title-section">Extras</h3>
            <DiscList season={{ ...season, episodes: null }} discs={season.extras} onOpen={onOpen} owner={owner} title={{ id: titleId, name: seriesName }} />
          </>
        )}
      </div>
      {owner && (subs || subsError) && (
        <SubtitleList nas={owner.nas} target={target} listing={listing} error={subsError} manifestOf={manifestOf} discKeys={discKeys} onChanged={reload} />
      )}
    </section>
  );
}
