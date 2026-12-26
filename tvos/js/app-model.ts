// SPDX-License-Identifier: LGPL-3.0-or-later
import type { NasClient } from '../../src/ui/nas/nas-client';
import type { Host } from './host';
import type { Action, ViewState } from './view-state';

/** One screen of the app: what it shows now, and what it does with the viewer's actions. */
export interface Screen {
  state(): ViewState;
  /** Takes an action other than `back`, which the stack handles itself. */
  act(a: Action): void | Promise<void>;
  /** Called when the screen leaves the stack. */
  dispose?(): void;
}

/** What a screen is given to move between screens and to have itself shown again. */
export type Navigator = Pick<AppModel, 'push' | 'pop' | 'replaceAll' | 'refresh'>;

/** Makes the screens the app can start at. */
export interface ScreenFactories {
  pair(app: Navigator): Screen;
  library(app: Navigator): Screen;
}

/** A screen on the stack, with the message of its failed action, if one is to be shown. */
interface Entry {
  readonly screen: Screen;
  message: string | null;
}

/** `state` saying `message`, where it has a place for one: the pair screen's is `error`, and `starting` has none. */
function withMessage(state: ViewState, message: string): ViewState {
  if (state.screen === 'starting') return state;
  if (state.screen === 'pair') return { ...state, error: message };
  return { ...state, message };
}

/** The app's stack of screens. The top one is shown, and takes the viewer's actions. */
export class AppModel {
  private readonly stack: Entry[] = [];
  /** A `show` is due at the end of this turn. */
  private due = false;

  constructor(
    private readonly host: Host,
    private readonly nas: NasClient,
    private readonly make: ScreenFactories,
  ) {}

  /** Puts up the first screen: the library when the NAS client has a pairing, else pairing. */
  async start(): Promise<void> {
    const pairing = await this.nas.pairing();
    this.replaceAll(pairing ? this.make.library(this) : this.make.pair(this));
  }

  /**
   * Gives the viewer's action to the top screen; `back` pops it instead, and `unpair`, which any screen may send,
   * forgets the pairing and leaves only pairing. When an action fails, the top screen shows the error's message until
   * its next action; the failure of a screen that has left the stack is only logged.
   */
  act(a: Action): void {
    if (a.do === 'back') {
      this.pop();
      return;
    }
    const entry = this.top();
    if (!entry) return;
    if (entry.message !== null) {
      entry.message = null;
      this.refresh();
    }
    const failed = (err: unknown): void => {
      const message = err instanceof Error ? err.message : String(err);
      this.host.log(`${a.do} failed: ${message}`);
      const top = this.top();
      if (!top || !this.stack.includes(entry)) return;
      top.message = message;
      this.refresh();
    };
    try {
      void (a.do === 'unpair' ? this.unpair() : entry.screen.act(a))?.catch(failed);
    } catch (err) {
      failed(err);
    }
  }

  private async unpair(): Promise<void> {
    await this.nas.forget();
    this.replaceAll(this.make.pair(this));
  }

  /** Puts `s` on top. */
  push(s: Screen): void {
    this.stack.push({ screen: s, message: null });
    this.refresh();
  }

  /** Takes the top screen off and disposes it. The last screen stays. */
  pop(): void {
    if (this.stack.length < 2) return;
    this.stack.pop()!.screen.dispose?.();
    this.refresh();
  }

  /** Disposes every screen, top first, and leaves `s` as the only one. */
  replaceAll(s: Screen): void {
    for (const { screen } of this.stack.splice(0).reverse()) screen.dispose?.();
    this.push(s);
  }

  /** Shows the top screen as it is when this turn ends, once however often it is asked. */
  refresh(): void {
    if (this.due) return;
    this.due = true;
    void Promise.resolve().then(() => {
      this.due = false;
      const top = this.top();
      if (!top) return;
      const state = top.screen.state();
      this.host.show(top.message === null ? state : withMessage(state, top.message));
    });
  }

  private top(): Entry | undefined {
    return this.stack[this.stack.length - 1];
  }
}
