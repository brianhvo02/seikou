// SPDX-License-Identifier: LGPL-3.0-or-later
import type { ContinueItem, TitleSummary } from '@seikou/nas/nas-api';
import { discLanguageMarks } from '../../../src/ui/nas/language-model';
import { discCountText, dynamicRangeBadge } from '../../../src/ui/nas/library-model';
import { NAS_MESSAGES, type NasClient } from '../../../src/ui/nas/nas-client';
import { continueCard, continueTarget, needsDiscName } from '../../../src/ui/nas/resume-model';
import type { TitleCache } from '../../../src/ui/nas/title-cache';
import { ENGLISH_KEYS, englishKey, firstOfEach } from '../../../src/ui/nas/title-index';
import { displayName, emptyLibraryText, seasonCountText, secondaryName, watchable } from '../../../src/ui/nas/title-model';
import { isGateClosed } from '../../../src/ui/nas/title-screen-model';
import type { Navigator, Screen, ScreenFactories } from '../app-model';
import type { Host } from '../host';
import { idleOrder } from '../idle-cycle';
import { nasErrorText } from '../nas-host';
import type { Action, Art, Card, Lead, ViewState } from '../view-state';

/** How much there is of a title: a film is one, a series counts its seasons, and anything else its discs. */
function sizeOf(t: TitleSummary): string {
  if (t.kind === 'movie') return 'Film';
  return t.seasons > 0 ? seasonCountText(t.seasons) : discCountText(t.discs);
}

/** Where a started title was left, worded as its Continue watching card; an Up next episode has no progress yet. */
function leftOf(item: ContinueItem): NonNullable<Lead['left']> {
  const { line, percent } = continueCard(item, null);
  return { line, percent: percent ?? 0 };
}

/** What the top of the library says about `t`, with where it was `left` if it was started; `art` gives a picture by id. */
export function leadOf(t: TitleSummary, left: ContinueItem | null, art: (id: string) => Art): Lead {
  const languages = discLanguageMarks(t.languages, Infinity).shown.map((l) => l.name).join(', ');
  const badge = dynamicRangeBadge(t.dynamicRange);
  return {
    titleId: t.id,
    name: displayName(t),
    nameJa: secondaryName(t),
    facts: [...(t.year === null ? [] : [String(t.year)]), sizeOf(t), ...(languages ? [languages] : [])],
    badges: badge ? [badge] : [],
    left: left ? leftOf(left) : null,
    art: t.poster === null ? null : art(t.poster),
  };
}

type LibraryState = Extract<ViewState, { screen: 'library' }>;
/** What a load gives: the state but for what changes between loads. */
type Rows = Omit<LibraryState, 'screen' | 'message' | 'focus'>;

const NOTHING: Rows = { who: '', continuing: [], titles: [], letters: [], leads: {}, idle: [] };

/**
 * The library: Continue watching, then every series and film A to Z, each card with its lead. It loads when made; after
 * a load that failed, which leaves what was shown, the next action loads again. A NAS that has forgotten this device
 * gives way to pairing.
 */
export class LibraryScreen implements Screen {
  private rows = NOTHING;
  private message: string | null = null;
  private focus: string | null = null;
  /** The Continue watching list as the NAS last gave it. */
  private items: readonly ContinueItem[] = [];
  private loading = false;
  private failed = false;
  private disposed = false;
  private readonly unsubscribe: () => void;

  constructor(
    private readonly host: Host,
    private readonly nas: NasClient,
    private readonly cache: TitleCache,
    private readonly app: Navigator,
    private readonly make: Pick<ScreenFactories, 'pair' | 'title' | 'continue'>,
    private readonly random: () => number = Math.random,
  ) {
    this.unsubscribe = nas.onUnpaired(() => this.toPair());
    void this.load();
  }

  state(): ViewState {
    return { screen: 'library', ...this.rows, message: this.message, focus: this.focus };
  }

  /** Opens a title or a Continue watching card, which keeps the focus; any action first retries a load that failed. */
  act(a: Action): void {
    if (this.disposed) return;
    if (this.failed) void this.load();
    if (a.do === 'openTitle') {
      this.focus = a.id;
      this.app.push(this.make.title(this.app, a.id));
    } else if (a.do === 'continue') {
      const item = this.items.find((i) => {
        const target = continueTarget(i);
        return target.discKey === a.discKey && target.playlistId === a.playlistId;
      });
      if (!item) return;
      this.focus = `${a.discKey}/${a.playlistId}`;
      this.app.push(this.make.continue(this.app, item));
    }
  }

  /** Asks the NAS for the rows and shows them; one that is asked for while loading is the load under way. */
  async load(): Promise<void> {
    if (this.disposed || this.loading) return;
    this.loading = true;
    this.failed = false;
    try {
      const loaded = await this.read();
      if (this.disposed) return;
      ({ rows: this.rows, message: this.message, items: this.items } = loaded);
    } catch (err) {
      if (this.disposed) return;
      const message = nasErrorText(err);
      // a pairing gone from this device, which the NAS client tells no listener of
      if (message === NAS_MESSAGES.unpaired) return this.toPair();
      this.host.log(`library failed: ${message}`);
      this.message = message;
      this.failed = true;
    } finally {
      this.loading = false;
    }
    this.app.refresh();
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
    // the next library may be another person's
    this.cache.forgetTitles();
  }

  private toPair(): void {
    if (!this.disposed) this.app.replaceAll(this.make.pair(this.app, NAS_MESSAGES.unpaired));
  }

  private async read(): Promise<{ rows: Rows; message: string | null; items: readonly ContinueItem[] }> {
    const [pairing, titles, items] = await Promise.all([
      this.nas.pairing(),
      // null: the library's gate is closed to this person
      this.cache.titles().catch((err: unknown) => {
        if (isGateClosed(err)) return null;
        throw err;
      }),
      // as on the site, a list that doesn't come is no error
      this.nas.continueWatching().catch(() => this.items),
    ]);
    const listed = watchable(titles ?? []);

    let message: string | null = null;
    if (titles === null) message = emptyLibraryText(false, null);
    else if (listed.length === 0) {
      const owner = pairing?.owner === true;
      message = emptyLibraryText(owner, owner ? await this.nas.admin.titleStatus().catch(() => null) : null);
    }

    const posters = new Set([...listed, ...items].map((x) => x.poster).filter((id) => id !== null));
    const urls = new Map(await Promise.all([...posters].map(async (id) => [id, await this.nas.artUrl(id, 'large')] as const)));
    const art = (id: string): Art => ({ id, url: urls.get(id)! });

    const byId = new Map(listed.map((t) => [t.id, t]));
    const leads: Record<string, Lead> = {};
    /** The newest place of each started title: the list is newest first. */
    const left = new Map<string, ContinueItem>();
    for (const item of items) if (item.titleId !== null && !left.has(item.titleId)) left.set(item.titleId, item);
    const cards = listed.map((t): Card => {
      const lead = (leads[t.id] = leadOf(t, left.get(t.id) ?? null, art));
      return { id: t.id, name: lead.name, nameJa: lead.nameJa, poster: lead.art, action: { do: 'openTitle', id: t.id } };
    });

    const continuing = await Promise.all(
      items.map(async (item): Promise<Card> => {
        const discName = needsDiscName(item) ? await this.nas.resolveDisc(item.discKey).then((d) => d?.name ?? null, () => null) : null;
        const name = continueCard(item, discName).title;
        const title = item.titleId === null ? undefined : byId.get(item.titleId);
        const poster = item.poster === null ? null : art(item.poster);
        const { discKey, playlistId } = continueTarget(item);
        const id = `${discKey}/${playlistId}`;
        leads[id] = title
          ? leadOf(title, item, art)
          : { titleId: item.titleId ?? '', name, nameJa: null, facts: [], badges: [], left: leftOf(item), art: poster };
        return { id, name, nameJa: title ? secondaryName(title) : null, poster, action: { do: 'continue', discKey, playlistId } };
      }),
    );

    const firsts = firstOfEach(listed, englishKey);
    const at = new Map(listed.map((t, index) => [t.id, index]));
    const letters = ENGLISH_KEYS.flatMap((letter) => {
      const id = firsts.get(letter);
      return id === undefined ? [] : [{ letter, index: at.get(id)! }];
    });
    const who = pairing?.personName ?? '';
    return { rows: { who, continuing, titles: cards, letters, leads, idle: idleOrder(listed, items, this.random) }, message, items };
  }
}
