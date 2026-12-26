// SPDX-License-Identifier: LGPL-3.0-or-later
import type { NasClient } from '../../../src/ui/nas/nas-client';
import type { Navigator, Screen } from '../app-model';
import type { Host } from '../host';
import { forgetSpareKeys, nasErrorText } from '../nas-host';
import type { Action, ViewState } from '../view-state';

/**
 * The pairing screen: the viewer types the code their NAS owner gave them, and once the NAS takes it the library
 * replaces this screen. The NAS client reads the code by the site's rules and looks it up.
 */
export class PairScreen implements Screen {
  private busy = false;

  constructor(
    private readonly host: Host,
    private readonly nas: NasClient,
    private readonly app: Navigator,
    private readonly library: (app: Navigator) => Screen,
    private error: string | null = null,
  ) {}

  state(): ViewState {
    return { screen: 'pair', busy: this.busy, error: this.error };
  }

  /** Pairs with the code of a `pair` action; one that arrives while a code is being tried is ignored. */
  async act(a: Action): Promise<void> {
    if (a.do !== 'pair' || this.busy) return;
    this.busy = true;
    this.error = null;
    this.app.refresh();
    try {
      await this.nas.pair(a.code, this.host.deviceName);
    } catch (err) {
      this.error = nasErrorText(err);
      this.busy = false;
      this.host.log(`pair failed: ${this.error}`);
      forgetSpareKeys(this.host);
      this.app.refresh();
      return;
    }
    this.app.replaceAll(this.library(this.app));
  }
}
