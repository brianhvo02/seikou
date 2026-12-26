// SPDX-License-Identifier: LGPL-3.0-or-later
import type { ContinueItem, TitleSummary } from '@seikou/nas/nas-api';
import { discLanguageMarks } from '../../../src/ui/nas/language-model';
import { discCountText, dynamicRangeBadge } from '../../../src/ui/nas/library-model';
import { NAS_MESSAGES, type NasClient } from '../../../src/ui/nas/nas-client';
import { continueCard, continueTarget, needsDiscName } from '../../../src/ui/nas/resume-model';
import type { TitleCache } from '../../../src/ui/nas/title-cache';
import { ENGLISH_KEYS, englishKey, firstOfEach } from '../../../src/ui/nas/title-index';
import { displayName, emptyLibraryText, isWatchable, seasonCountText, secondaryName, watchable } from '../../../src/ui/nas/title-model';
import { isGateClosed } from '../../../src/ui/nas/title-screen-model';
import type { Navigator, Screen, ScreenFactories } from '../app-model';
import type { Host } from '../host';
import { idleOrder } from '../idle-cycle';
import { nasErrorText } from '../nas-host';
import type { Action, Card, Lead, ViewState } from '../view-state';

/**
 * What the library says to a person its title gate is closed to. The site has no words for it: it shows its folders
 * there instead.
 */
export const CLOSED_GATE_TEXT = "The title library isn't available on this NAS yet.";

/** How much there is of a title: a film is one, a series counts its seasons, and anything else its discs. */
function sizeOf(t: TitleSummary): string {
  if (t.kind === 'movie') return 'Film';
  return t.seasons > 0 ? seasonCountText(t.seasons) : discCountText(t.discs);
}

/** Where a started title was left, worded as its Continue watching card. */
function leftOf(item: ContinueItem): NonNullable<Lead['left']> {
  const { line, percent } = continueCard(item, null);
  return { line, percent };
}

/** What the top of the library says about `t`, with where it was `left` if it was started. */
export function leadOf(t: TitleSummary, left: ContinueItem | null): Lead {
  const languages = discLanguageMarks(t.languages, Infinity).shown.map((l) => l.name).join(', ');
  const badge = dynamicRangeBadge(t.dynamicRange);
  return {
    titleId: t.id,
    name: displayName(t),
    nameJa: secondaryName(t),
    facts: [...(t.year === null ? [] : [String(t.year)]), sizeOf(t), ...(languages ? [languages] : [])],
    badges: badge ? [badge] : [],
    left: left ? leftOf(left) : null,
    art: t.poster === null ? null : { id: t.poster },
  };
}

type LibraryState = Extract<ViewState, { screen: 'library' }>;
/** What a load gives: the state but for what changes between loads. */
type Rows = Omit<LibraryState, 'screen' | 'message' | 'focus'>;

const NOTHING: Rows = { who: '', continuing: [], titles: [], letters: [], leads: {}, idle: [] };

/**
 * The library: Continue watching, then every series and film A to Z, each card with its lead. It loads when made; a
 * load that failed leaves what was shown, and `retry` loads again. Each time the screen is uncovered it asks Continue
 * watching again, and for the titles too while it has none. A NAS that has forgotten this device gives way to pairing.
 */
export class LibraryScreen implements Screen {
  private rows = NOTHING;
  private message: string | null = null;
  private focus: string | null = null;
  /** The series and films the rows were made from; null until a load has succeeded. */
  private listed: readonly TitleSummary[] | null = null;
  /** The Continue watching list as the NAS last gave it, without music. */
  private items: readonly ContinueItem[] = [];
  private loading = false;
  /** Counts what has been asked of the NAS, so that only the latest answer is shown. */
  private asks = 0;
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

  /** Opens a title or a Continue watching card, which keeps the focus; `retry` loads again. */
  act(a: Action): void | Promise<void> {
    if (this.disposed) return;
    if (a.do === 'retry') return this.retry();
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
      this.app.push(this.make.continue(this.app, item, () => this.state()));
    }
  }

  /** Loads again, with nothing said meanwhile, so that failing the same way shows as a new attempt. */
  private retry(): Promise<void> {
    if (!this.loading) {
      this.message = null;
      this.app.refresh();
    }
    return this.reload();
  }

  /** Loads, asking for the titles anew when there are none: a list that came empty is kept as any other. */
  private reload(): Promise<void> {
    if (!this.loading && !this.listed?.length) this.cache.forgetTitles();
    return this.load();
  }

  /** Asks the NAS for the rows and shows them; one that is asked for while loading is the load under way. */
  async load(): Promise<void> {
    if (this.disposed || this.loading) return;
    this.loading = true;
    this.asks++;
    try {
      const loaded = await this.read();
      if (this.disposed) return;
      this.show(loaded.rows);
      ({ message: this.message, listed: this.listed, items: this.items } = loaded);
    } catch (err) {
      if (this.disposed) return;
      const message = nasErrorText(err);
      // a pairing gone from this device, which the NAS client tells no listener of
      if (message === NAS_MESSAGES.unpaired) return this.toPair();
      this.host.log(`library failed: ${message}`);
      this.message = message;
    } finally {
      this.loading = false;
    }
    this.app.refresh();
  }

  /**
   * Asks Continue watching again, as what was opened from here may have changed it, and shows the rows anew if it did.
   * The titles are not asked for, but by a library that has none, which loads again. As on the site, a list that
   * doesn't come changes nothing.
   */
  async resume(): Promise<void> {
    const { listed } = this;
    if (this.disposed || this.loading) return;
    if (!listed?.length) return this.reload();
    const ask = ++this.asks;
    const items = await this.continuing().catch(() => null);
    if (items === null || this.disposed || ask !== this.asks || JSON.stringify(items) === JSON.stringify(this.items)) return;
    const rows = await this.build(this.rows.who, listed, items);
    if (this.disposed || ask !== this.asks) return;
    this.show(rows);
    this.items = items;
    this.app.refresh();
  }

  /**
   * Takes new rows. When the card in focus is not among them (a place's card is named for the place), the focus goes to
   * its title's card, in Continue watching first, else to the first card.
   */
  private show(rows: Rows): void {
    const { focus } = this;
    if (focus !== null && !rows.leads[focus]) {
      const titleId = this.rows.leads[focus]?.titleId;
      const place = titleId ? rows.continuing.find((c) => rows.leads[c.id]!.titleId === titleId) : undefined;
      this.focus = (place ?? rows.titles.find((c) => c.id === titleId) ?? rows.continuing[0] ?? rows.titles[0])?.id ?? null;
    }
    this.rows = rows;
  }

  /** Continue watching as the NAS has it now, but for music, which the titles leave out too. */
  private async continuing(): Promise<readonly ContinueItem[]> {
    return (await this.nas.continueWatching()).filter((i) => i.kindOfTitle === null || isWatchable(i.kindOfTitle));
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

  private async read(): Promise<{ rows: Rows; message: string | null; listed: readonly TitleSummary[]; items: readonly ContinueItem[] }> {
    const [pairing, titles, items] = await Promise.all([
      this.nas.pairing(),
      // null: the library's gate is closed to this person
      this.cache.titles().catch((err: unknown) => {
        if (isGateClosed(err)) return null;
        throw err;
      }),
      // as on the site, a list that doesn't come is no error
      this.continuing().catch(() => this.items),
    ]);
    const listed = watchable(titles ?? []);

    let message: string | null = null;
    if (titles === null) message = CLOSED_GATE_TEXT;
    else if (listed.length === 0) {
      const owner = pairing?.owner === true;
      message = emptyLibraryText(owner, owner ? await this.nas.admin.titleStatus().catch(() => null) : null);
    }
    return { rows: await this.build(pairing?.personName ?? '', listed, items), message, listed, items };
  }

  /** The rows of `who`'s library of `listed` titles, with `items` to continue. */
  private async build(who: string, listed: readonly TitleSummary[], items: readonly ContinueItem[]): Promise<Rows> {
    const byId = new Map(listed.map((t) => [t.id, t]));
    const leads: Record<string, Lead> = {};
    /** The newest place of each started title: the list is newest first. */
    const left = new Map<string, ContinueItem>();
    for (const item of items) if (item.titleId !== null && !left.has(item.titleId)) left.set(item.titleId, item);
    const cards = listed.map((t): Card => {
      const lead = (leads[t.id] = leadOf(t, left.get(t.id) ?? null));
      return { id: t.id, name: lead.name, nameJa: lead.nameJa, poster: lead.art, action: { do: 'openTitle', id: t.id } };
    });

    const continuing = await Promise.all(
      items.map(async (item): Promise<Card> => {
        const discName = needsDiscName(item) ? await this.nas.resolveDisc(item.discKey).then((d) => d?.name ?? null, () => null) : null;
        const name = continueCard(item, discName).title;
        const title = item.titleId === null ? undefined : byId.get(item.titleId);
        const poster = item.poster === null ? null : { id: item.poster };
        const { discKey, playlistId } = continueTarget(item);
        const id = `${discKey}/${playlistId}`;
        leads[id] = title
          ? leadOf(title, item)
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
    return { who, continuing, titles: cards, letters, leads, idle: idleOrder(listed, items, this.random) };
  }
}
