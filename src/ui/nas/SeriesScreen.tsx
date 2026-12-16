import { Fragment, useCallback, useId, useMemo, useRef, useState, type ReactElement } from 'react';
import type { EditionSummary, FansubTitleState, SeasonDetail, TitleDetail } from '@seikou/nas/nas-api';
import { FormatBadges } from './DynamicRangeBadge';
import { EditionsSection } from './EditionsSection';
import { EditionSwitch } from './EditionSwitch';
import { FansubEpisodePanel } from './FansubEpisodePanel';
import { FansubLine } from './FansubLine';
import type { NasClient } from './nas-client';
import { Poster } from './Poster';
import type { OwnerFiling } from './FileDifferently';
import { DiscList, type OpenDisc } from './SeasonScreen';
import { SeasonLinkMenu } from './SeasonLinkMenu';
import { SubtitleList, useDiscKeys, useManifests, useStoredSubtitles } from './SubtitleList';
import { SubtitleUpload } from './SubtitleUpload';
import { ownerListing, subtitleTarget } from './subtitle-model';
import { displayName, seasonCounts, seasonGroups, seasonLabel, secondaryName, titleMeta } from './title-model';
import { JoinTitlePanel } from './JoinTitlePanel';
import { nameLang } from '../name-lang';
import { anyFilter, type OfferFilters } from '@seikou/nas/offers';
import { languageName } from './edition-model';
import { countryInText } from './filter-model';

/** The later end of a join key (`<earlier id>~><later id>`): the later series' id. */
const joinLaterId = (key: string): string => key.slice(key.indexOf('~>') + 2);

interface SeriesScreenProps {
  readonly nas: NasClient;
  readonly detail: TitleDetail;
  readonly onBack: () => void;
  readonly onSeason: (seasonId: string) => void;
  /** The title's own extras (no season known). */
  readonly onExtras: () => void;
  /** A related title: a movie or side story of the series. */
  readonly onTitle: (titleId: string) => void;
  readonly onOpen: OpenDisc;
  /** For owners: "File differently…" on a movie's or music title's discs, a movie's subtitles, and the Editions section. */
  readonly owner?: OwnerFiling;
  /** On a movie's or music title's season of two or more editions: saves this person's pick and shows the title again with it. */
  readonly onPickEdition?: (edition: EditionSummary) => Promise<void>;
  /** The library's filters the title was asked for with: a line says so, and the matching editions are marked. */
  readonly filters?: OfferFilters;
  /** Shows the title as the person normally sees it, without the filters. */
  readonly onShowAll?: () => void;
}

/** "Showing editions with Japanese audio, English subtitles, from Japan.": the filters set, in that order. */
function filterLine(filters: OfferFilters): string {
  const parts = [
    ...(filters.audio !== undefined ? [`${languageName(filters.audio)} audio`] : []),
    ...(filters.subtitles !== undefined ? [`${languageName(filters.subtitles)} subtitles`] : []),
  ];
  const withParts = parts.length > 0 ? ` with ${parts.join(', ')}` : '';
  const from = filters.country !== undefined ? `${parts.length > 0 ? ',' : ''} from ${countryInText(filters.country)}` : '';
  return `Showing editions${withParts}${from}.`;
}

/**
 * A title: banner, poster and names, then its seasons, related movies and extras; a movie or music title lists its discs.
 * A split-off title says what it was split from, and a joined title what was joined into it, each with the owner's way
 * back. A movie or music title of two or more editions has the edition switch above its discs, and owners get the
 * Editions section on any title that has editions.
 */
export function SeriesScreen({ nas, detail, onBack, onSeason, onExtras, onTitle, onOpen, owner, onPickEdition, filters, onShowAll }: SeriesScreenProps): ReactElement {
  const { title } = detail;
  const name = displayName(title);
  const native = secondaryName(title);
  const romaji = title.names.romaji !== null && title.names.romaji !== name ? title.names.romaji : null;
  const isSeries = title.kind === 'series';
  // A movie's subtitles, for owners: the upload sheet and the list (attached to a disc and chapter).
  const movieOwner = title.kind === 'movie' ? owner : undefined;
  const { subs, error: subsError, reload } = useStoredSubtitles(nas, title.id, movieOwner !== undefined);
  const target = useMemo(() => subtitleTarget(title.id, detail.seriesId, detail.seasons, { episodes: false, extras: detail.extras }), [title.id, detail.seriesId, detail.seasons, detail.extras]);
  const manifestOf = useManifests(movieOwner?.nas ?? null);
  const discKeys = useDiscKeys(manifestOf, target, movieOwner !== undefined && (subs ?? []).length > 0);
  const [fansub, setFansub] = useState<FansubTitleState | null>(null);
  const movieFansubs = useMemo(() => (subs ?? []).filter((s) => s.source !== undefined && s.attached !== false), [subs]);
  const [adding, setAdding] = useState(false);
  const [uploading, setUploading] = useState(false);
  const uploadPanel = useId();
  const [linkError, setLinkError] = useState<string | null>(null);
  const [undoing, setUndoing] = useState(false);
  const { splitFrom, joinedWith } = detail;
  const [joining, setJoining] = useState(false);
  // closing the join panel puts the focus back on the button that opened it
  const refocusJoin = useRef(false);
  const joinOpen = useCallback((el: HTMLButtonElement | null) => {
    if (el && refocusJoin.current) {
      refocusJoin.current = false;
      el.focus();
    }
  }, []);
  /** An owner can join an AniList series title with another by hand. */
  const canJoin = owner !== undefined && title.kind === 'series' && /^anilist:\d+$/.test(title.id);
  const [separating, setSeparating] = useState(false);
  /** Keeps the two series of a joined title apart; the title is fetched again, and now holds only its own series. */
  const separate = (): void => {
    if (!joinedWith || !owner) return;
    setSeparating(true);
    setLinkError(null);
    owner.nas.admin.setSeriesJoin(joinedWith.key, 'separate').then(
      () => {
        setSeparating(false);
        owner.onChanged();
      },
      (err: unknown) => {
        setSeparating(false);
        setLinkError(err instanceof Error ? err.message : String(err));
      },
    );
  };
  /** The join key a season row can undo: the row starts the later series of the title's join, after a row of the earlier one. */
  const separateKeyOf = (s: SeasonDetail): string | null => {
    if (!joinedWith) return null;
    const at = detail.seasons.findIndex((x) => x.id === s.id);
    const before = at > 0 ? detail.seasons[at - 1] : undefined;
    return before !== undefined && before.seriesId !== s.seriesId && joinLaterId(joinedWith.key) === s.seriesId ? joinedWith.key : null;
  };
  const sameShow = (): void => {
    if (!splitFrom) return;
    setUndoing(true);
    setLinkError(null);
    owner?.nas.admin.setSeriesLink(splitFrom.key, 'same-show').then(
      () => {
        setUndoing(false);
        // this title joins the other: show that one, or, when the other has no title yet, this one fetched again (a
        // title that answers 404 then leaves for the library)
        owner.onChanged();
        if (splitFrom.titleId !== null) onTitle(splitFrom.titleId);
      },
      (err: unknown) => {
        setUndoing(false);
        setLinkError(err instanceof Error ? err.message : String(err));
      },
    );
  };

  return (
    <section className="titles series-screen" data-testid="series-screen" data-title-id={title.id}>
      <div className="series-banner">
        {detail.banner !== null && <Poster nas={nas} artId={detail.banner} name={name} size="large" className="series-banner-art" />}
        <button type="button" className="title-back on-banner" aria-label="Back" onClick={onBack}>
          <span aria-hidden="true">‹</span>
        </button>
      </div>
      <div className="series-head">
        <Poster nas={nas} artId={title.poster} name={name} size="large" className="series-poster" />
        <div className="series-names">
          <h2 data-testid="series-name" tabIndex={-1} data-focus-heading="" lang={nameLang(name)}>
            {name}
          </h2>
          {romaji && <span className="title-muted">{romaji}</span>}
          {native && native !== romaji && <span className="title-muted" lang="ja">{native}</span>}
          <span className="series-meta">{titleMeta(detail)}</span>
          <FormatBadges range={title.dynamicRange} threeD={title.threeD} dvd={title.dvd} />
          {movieOwner && (
            <button type="button" className="subtitle-add" data-testid="subtitle-add" aria-expanded={adding} aria-controls={uploadPanel} disabled={uploading} onClick={() => setAdding((a) => !a)}>
              ＋ Subtitles
            </button>
          )}
        </div>
      </div>
      {splitFrom && (
        <div className="split-line" data-testid="split-line">
          <span>
            Split from{' '}
            {splitFrom.titleId !== null ? (
              <button type="button" className="split-link" data-testid="split-from" data-title-id={splitFrom.titleId} onClick={() => onTitle(splitFrom.titleId!)}>
                {splitFrom.titleName}
              </button>
            ) : (
              <span data-testid="split-from-name" lang={nameLang(splitFrom.titleName)}>{splitFrom.titleName}</span>
            )}
          </span>
          {owner && (
            <button type="button" className="subtitle-add" data-testid="same-show" disabled={undoing} onClick={sameShow}>
              Same show
            </button>
          )}
        </div>
      )}
      {canJoin && !joining && (
        <div className="split-line">
          <button type="button" className="subtitle-add" data-testid="join-open" ref={joinOpen} onClick={() => setJoining(true)}>
            Join with another title…
          </button>
        </div>
      )}
      {canJoin && joining && (
        <JoinTitlePanel
          nas={owner.nas}
          title={title}
          onCancel={() => {
            refocusJoin.current = true;
            setJoining(false);
          }}
          onJoined={(firstId) => {
            setJoining(false);
            owner.onChanged();
            if (firstId !== title.id) onTitle(firstId);
          }}
        />
      )}
      {joinedWith && (
        <div className="split-line" data-testid="joined-line">
          <span>
            Joined with <span data-testid="joined-with-name" lang={nameLang(joinedWith.titleName)}>{joinedWith.titleName}</span>
          </span>
          {owner && (
            <button type="button" className="subtitle-add" data-testid="separate-shows" disabled={separating} onClick={separate}>
              Separate shows
            </button>
          )}
        </div>
      )}
      {movieOwner && adding && (
        <div id={uploadPanel}>
          <SubtitleUpload
            nas={movieOwner.nas}
            target={target}
            manifestOf={manifestOf}
            onDone={() => {
              setAdding(false);
              reload();
            }}
            onCancel={() => setAdding(false)}
            onBusy={setUploading}
            onUploaded={reload}
          />
        </div>
      )}
      {movieOwner && detail.seasons[0] && (
        <>
          <FansubLine nas={movieOwner.nas} titleId={title.id} seasonId={detail.seasons[0].id} onChanged={reload} onState={setFansub} />
          {(movieFansubs.length > 0 || Object.keys(fansub?.episodes ?? {}).length > 0) && (
            <FansubEpisodePanel nas={movieOwner.nas} target={target} manifestOf={manifestOf} tracks={movieFansubs} mark={Object.values(fansub?.episodes ?? {})[0]} onChanged={reload} />
          )}
        </>
      )}
      {filters !== undefined && anyFilter(filters) && (
        <div className="split-line filter-line" data-testid="filter-line">
          <span>{filterLine(filters)}</span>
          {onShowAll && (
            <button
              type="button"
              className="subtitle-add"
              data-testid="filter-line-clear"
              onClick={(e) => {
                // the button goes with the line: the focus goes to the title's name, which stays
                e.currentTarget.closest('section')?.querySelector<HTMLElement>('[data-focus-heading]')?.focus();
                onShowAll();
              }}
            >
              Show all
            </button>
          )}
        </div>
      )}
      {isSeries ? (
        <div className="season-groups">
          {seasonGroups(detail.seasons).map((g) => {
            const grouped = g.rows[0]!.part !== null && g.seasonNumber !== null;
            const list = (
              <ul className="title-list">
                {g.rows.map((s) => {
                  const label = seasonLabel(s);
                  const rowName = grouped ? `Part ${s.part}` : label;
                  // the menu only where the NAS says a link can move the row: `joins` names the season it would join
                  const separateKey = separateKeyOf(s);
                  const entryId = s.id.endsWith('#season') && (s.joins !== null || s.prequelId !== null || separateKey !== null) ? s.id.slice(0, -'#season'.length) : null;
                  return (
                    <li key={s.id} className={owner && entryId ? 'season-row-item has-menu' : 'season-row-item'}>
                      <button type="button" className="title-row" data-testid="season-row" data-label={label} data-season-id={s.id} onClick={() => onSeason(s.id)}>
                        <Poster nas={nas} artId={title.poster} name={name} size="small" className="title-thumb" />
                        <span className="title-row-text">
                          <span className="title-row-name">{rowName}</span>
                          {s.label && s.label !== label && s.label !== name && <span className="title-muted">{s.label}</span>}
                          <span className="title-muted">{seasonCounts(s)}</span>
                        </span>
                        <span className="title-chevron" aria-hidden="true">›</span>
                      </button>
                      {owner && entryId && (
                        <SeasonLinkMenu nas={owner.nas} entryId={entryId} label={label} joinsSeason={s.joins?.season ?? null} prequelId={s.prequelId} separateKey={separateKey} onChanged={owner.onChanged} onError={setLinkError} />
                      )}
                    </li>
                  );
                })}
              </ul>
            );
            return grouped ? (
              <section key={g.rows[0]!.id} className="season-group" data-testid="season-group">
                <h3 className="season-group-name">{`Season ${g.seasonNumber}`}</h3>
                {list}
              </section>
            ) : (
              <div key={g.rows[0]!.id}>{list}</div>
            );
          })}
        </div>
      ) : (
        detail.seasons.map((s) => (
          <Fragment key={s.id}>
            {onPickEdition && <EditionSwitch titleId={title.id} season={s} onPick={onPickEdition} />}
            <DiscList season={s} discs={s.discs} onOpen={onOpen} owner={owner} {...(title.kind !== 'music' ? { title: { id: title.id, name } } : {})} />
          </Fragment>
        ))
      )}
      {owner && <EditionsSection nas={owner.nas} detail={detail} onChanged={owner.onChanged} />}
      {linkError && (
        <p className="owner-message" role="alert">
          {linkError}
        </p>
      )}
      {movieOwner && (subs || subsError) && (
        <SubtitleList nas={movieOwner.nas} target={target} listing={subs ? ownerListing(subs, null, new Set(detail.seasons.map((s) => s.id))) : null} error={subsError} manifestOf={manifestOf} discKeys={discKeys} onChanged={reload} />
      )}
      {detail.related.length > 0 && (
        <ul className="title-list">
          {detail.related.map((r) => {
            const text = (
              <>
                <Poster nas={nas} artId={r.poster} name={displayName(r)} size="small" className="title-thumb" />
                <span className="title-row-text">
                  <span className="title-row-name" lang={nameLang(displayName(r))}>
                    {displayName(r)}
                  </span>
                  <span className="title-muted">{[r.kind === 'movie' ? 'Movie' : r.kind === 'music' ? 'Music' : 'Series', r.year].filter((x) => x !== null).join(' · ')}</span>
                  <FormatBadges range={r.dynamicRange} threeD={r.threeD} dvd={r.dvd} />
                </span>
              </>
            );
            // a film or special a joined title passes through, with no disc in the library, has no title to open
            return (
              <li key={r.id}>
                {r.discs === 0 ? (
                  <div className="title-row title-row-static" data-testid="related-unopenable" data-title-id={r.id}>
                    {text}
                  </div>
                ) : (
                  <button type="button" className="title-row" data-testid="related-row" data-title-id={r.id} onClick={() => onTitle(r.id)}>
                    {text}
                    <span className="title-chevron" aria-hidden="true">›</span>
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {detail.extras.length > 0 && (
        <button type="button" className="title-row extras-row" data-testid="extras-row" onClick={onExtras}>
          <span className="title-row-text">
            <span className="title-row-name">Extras</span>
            <span className="title-muted">{detail.extras.length === 1 ? '1 disc' : `${detail.extras.length} discs`}</span>
          </span>
          <span className="title-chevron" aria-hidden="true">›</span>
        </button>
      )}
    </section>
  );
}
