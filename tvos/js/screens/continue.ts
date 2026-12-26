// SPDX-License-Identifier: LGPL-3.0-or-later
import type { ContinueItem } from '@seikou/nas/nas-api';
import { NAS_MESSAGES } from '../../../src/ui/nas/nas-client';
import type { TitleCache } from '../../../src/ui/nas/title-cache';
import type { Navigator, Screen, ScreenFactories } from '../app-model';
import type { Host } from '../host';
import { nasErrorText } from '../nas-host';
import { NOT_PLAYABLE_TEXT } from '../playable';
import type { ViewState } from '../view-state';
import { continuePlayTarget, playableDisc } from './title';

/**
 * A Continue watching card on its way to the sheet before it plays: the screen it was chosen on, unchanged, while its
 * title is asked for, as that says which part of a playlist the episode is. The sheet then takes its place. When the
 * title does not come it goes back, saying why.
 */
export class ContinueScreen implements Screen {
  private disposed = false;

  constructor(
    private readonly host: Host,
    private readonly cache: Pick<TitleCache, 'title'>,
    private readonly app: Navigator,
    private readonly make: Pick<ScreenFactories, 'pair' | 'preflight'>,
    private readonly item: ContinueItem,
    private readonly under: () => ViewState,
  ) {
    void this.load();
  }

  state(): ViewState {
    return this.under();
  }

  /** Nothing can be chosen meanwhile. */
  act(): void {}

  dispose(): void {
    this.disposed = true;
  }

  private async load(): Promise<void> {
    const { app, item, make } = this;
    try {
      const detail = item.titleId === null ? null : await this.cache.title(item.titleId);
      // the screen is on the stack only once its maker has returned
      await Promise.resolve();
      if (this.disposed) return;
      if (detail && !playableDisc(detail, item.discId)) return app.pop({ message: NOT_PLAYABLE_TEXT });
      app.replaceTop(make.preflight(app, continuePlayTarget(item, detail), this.under));
    } catch (err) {
      if (this.disposed) return;
      const message = nasErrorText(err);
      if (message === NAS_MESSAGES.unpaired) return app.replaceAll(make.pair(app, message));
      this.host.log(`continue failed: ${message}`);
      app.pop({ message });
    }
  }
}
