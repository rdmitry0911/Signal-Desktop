// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// A plugin may open a dialog only as the answer to a click in its own UI, and only
// one at a time, so that it cannot pester the user.

import {
  ERR_CLICK_REQUIRED,
  ERR_INTERNAL,
  RpcError,
} from './SPPDispatcher.main.js';

const CLICK_LIFETIME_MS = 10_000;

export class PluginDialogs {
  readonly #clicks = new Map<string, number>();
  readonly #agreements = new Map<string, number>();
  readonly #now: () => number;
  #isOpen = false;

  constructor(now: () => number = () => performance.now()) {
    this.#now = now;
  }

  /** The user pressed a button in the UI of this plugin. */
  noteClick(pluginId: string): void {
    this.#clicks.set(pluginId, this.#now());
    this.#agreements.delete(pluginId);
  }

  /**
   * The user has agreed that the operation of this plugin may replace so many messages.
   * It ends with the next click there: that may be about something else.
   */
  noteAgreedToReplace(pluginId: string, count: number): void {
    this.#agreements.set(pluginId, count);
  }

  /** Good for one time. */
  takeAgreedToReplace(pluginId: string): number {
    const count = this.#agreements.get(pluginId) ?? 0;
    this.#agreements.delete(pluginId);
    return count;
  }

  /** One click allows one dialog. */
  async open<T>(pluginId: string, show: () => Promise<T>): Promise<T> {
    const click = this.#clicks.get(pluginId);
    if (click == null || this.#now() - click > CLICK_LIFETIME_MS) {
      throw new RpcError(
        ERR_CLICK_REQUIRED,
        'Rinq asks the user only after a click in the plugin'
      );
    }
    if (this.#isOpen) {
      throw new RpcError(ERR_INTERNAL, 'another dialog is open');
    }
    this.#clicks.delete(pluginId);
    this.#isOpen = true;
    try {
      return await show();
    } finally {
      this.#isOpen = false;
    }
  }
}
