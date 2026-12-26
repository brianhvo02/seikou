// SPDX-License-Identifier: LGPL-3.0-or-later
import type { ContinueItem } from '@seikou/nas/nas-api';
import type { NasClient } from '../../src/ui/nas/nas-client';
import type { PreflightTarget } from '../../src/ui/nas/preflight-run';
import type { PreflightDisc } from '../../src/ui/nas/title-screen-model';
import type { Host } from './host';
import type { Action, ViewState } from './view-state';

/** What a screen that leaves by itself tells the one it uncovers. */
export interface Result {
  /** Why it left, said on the screen it uncovers. */
  readonly message?: string;
  /** What it was playing had reached its end. */
  readonly ended?: boolean;
}

/** One screen of the app: what it shows now, and what it does with the viewer's actions. */
export interface Screen {
  state(): ViewState;
  /** Takes an action other than `back`, which the stack handles itself. */
  act(a: Action): void | Promise<void>;
  /** Asked first when the viewer goes back: true when the screen has seen to it itself, and stays for now. */
  back?(): boolean;
  /** Called when the screen above this one is popped and it is shown again, with what that one left with. */
  resume?(result: Result): void | Promise<void>;
  /** Called when the screen leaves the stack; `replaced` is true when what it led to took its place. */
  dispose?(replaced?: boolean): void;
}

/** What a screen is given to move between screens and to have itself shown again. */
export type Navigator = Pick<AppModel, 'push' | 'pop' | 'replaceTop' | 'replaceAll' | 'refresh'>;

/** Something a viewer asked to play, as the sheet before it is given it. */
export interface PlayTarget extends PreflightTarget {
  readonly disc: PreflightDisc;
  /** What the sheet is headed with, and the line under that. */
  readonly heading: string;
  readonly sub: string;
  /** The catalogue title it belongs to, when the library names one. */
  readonly title?: { readonly id: string; readonly name: string };
  /** What has the focus on the screen this was opened from. */
  readonly returnFocus: string;
}

/** Makes the screens the app can start at. */
export interface ScreenFactories {
  /** The pairing screen, saying `error` when there is a reason the viewer is at it again. */
  pair(app: Navigator, error?: string): Screen;
  library(app: Navigator): Screen;
  /** One title's screen. */
  title(app: Navigator, titleId: string): Screen;
  /** What a Continue watching card opens, its place or the next episode, over what `under` shows. */
  continue(app: Navigator, item: ContinueItem, under: () => ViewState): Screen;
  /** The sheet before `target` plays, drawn over what `under` shows. */
  preflight(app: Navigator, target: PlayTarget, under: () => ViewState): Screen;
}

/** A screen on the stack, with the message of its failed action, if one is to be shown. */
interface Entry {
  readonly screen: Screen;
  message: string | null;
  /** The viewer left the screen, so nothing it was still doing is said any more. */
  abandoned: boolean;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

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

  /**
   * Puts up the first screen: the library when the NAS client has a pairing, else pairing. A pairing that cannot be
   * read gives the pair screen, saying why.
   */
  async start(): Promise<void> {
    let paired = false;
    let failure: string | null = null;
    try {
      paired = (await this.nas.pairing()) !== null;
    } catch (err) {
      failure = messageOf(err);
      this.host.log(`start failed: ${failure}`);
    }
    this.replaceAll(paired ? this.make.library(this) : this.make.pair(this));
    this.top()!.message = failure;
  }

  /**
   * Gives the viewer's action to the top screen; `back` pops it instead, unless it sees to that itself, and `unpair`,
   * which any screen may send, forgets the pairing and leaves only pairing. When an action fails, the top screen shows
   * the error's message until its next action, also when the action had left its own screen; the failure of a screen
   * the viewer left, by `back` or `unpair`, is only logged.
   */
  act(a: Action): void {
    if (a.do === 'back') {
      const left = this.top();
      if (left?.screen.back?.()) return;
      if (left && this.stack.length > 1) left.abandoned = true;
      this.pop();
      return;
    }
    const entry = this.top();
    if (!entry) return;
    if (entry.message !== null) {
      entry.message = null;
      this.refresh();
    }
    this.run(entry, a.do, () => (a.do === 'unpair' ? this.unpair() : entry.screen.act(a)));
  }

  /**
   * Runs what `entry`'s screen was asked to do, named `what` in the log. A failure is said by the screen on top, unless
   * the viewer left the one that was asked.
   */
  private run(entry: Entry, what: string, task: () => void | Promise<void>): void {
    const failed = (err: unknown): void => {
      const message = messageOf(err);
      this.host.log(`${what} failed: ${message}`);
      const top = this.top();
      if (!top || entry.abandoned) return;
      top.message = message;
      this.refresh();
    };
    try {
      void task()?.catch(failed);
    } catch (err) {
      failed(err);
    }
  }

  private async unpair(): Promise<void> {
    await this.nas.forget();
    const pair = this.make.pair(this);
    for (const entry of this.stack) entry.abandoned = true;
    this.replaceAll(pair);
  }

  /** Puts `s` on top. */
  push(s: Screen): void {
    this.stack.push({ screen: s, message: null, abandoned: false });
    this.refresh();
  }

  /** Takes the top screen off and disposes it, and resumes the one it uncovers with `result`. The last screen stays. */
  pop(result: Result = {}): void {
    if (this.stack.length < 2) return;
    this.dispose(this.stack.pop()!);
    this.refresh();
    const uncovered = this.top()!;
    if (result.message !== undefined) uncovered.message = result.message;
    this.run(uncovered, 'resume', () => uncovered.screen.resume?.(result));
  }

  /** Puts `s` in the place of the top screen, which is disposed as replaced. The one below stays covered. */
  replaceTop(s: Screen): void {
    const left = this.stack.pop();
    if (left) this.dispose(left, true);
    this.push(s);
  }

  /** Disposes every screen, top first, and leaves `s` as the only one. */
  replaceAll(s: Screen): void {
    for (const entry of this.stack.splice(0).reverse()) this.dispose(entry);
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
      try {
        const state = top.screen.state();
        this.host.show(top.message === null ? state : withMessage(state, top.message));
      } catch (err) {
        this.host.log(`show failed: ${messageOf(err)}`);
      }
    });
  }

  /** Disposes a screen that has left the stack; a failure is only logged, so the change of screens goes on. */
  private dispose({ screen }: Entry, replaced?: boolean): void {
    try {
      screen.dispose?.(replaced);
    } catch (err) {
      this.host.log(`dispose failed: ${messageOf(err)}`);
    }
  }

  private top(): Entry | undefined {
    return this.stack[this.stack.length - 1];
  }
}
