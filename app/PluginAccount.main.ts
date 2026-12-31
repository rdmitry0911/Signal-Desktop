// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// What plugins may know about the account that this app has open, and how they
// ask to link it. The window does the linking with its normal QR code screen
// and reports every change here.

import {
  LinkState,
  type PluginAccountStatus,
} from '../ts/types/PluginSurface.std.ts';
import { ERR_INTERNAL, RpcError } from './SPPDispatcher.main.ts';

// `Provisioner` replaces the address at this interval.
const URL_LIFETIME_MS = 45_000;
const LINK_TIMEOUT_MS = 90_000;

export class PluginAccount {
  #status: PluginAccountStatus | undefined;
  #statusSince = 0;
  readonly #waiting = new Set<() => void>();
  readonly #startLinking: () => void;

  /** `startLinking` asks the window to begin again after a failure. */
  constructor({ startLinking }: { startLinking: () => void }) {
    this.#startLinking = startLinking;
  }

  /** Old messages can come before that, or into the account that is linked. */
  requireNotLinking(): void {
    if (this.#status?.state === LinkState.InProgress) {
      throw new RpcError(
        ERR_INTERNAL,
        'Rinq is linking this device now. Import old messages before that, or afterwards.'
      );
    }
  }

  /** Undefined until the window has decided what to show. */
  get status(): PluginAccountStatus | undefined {
    return this.#status;
  }

  update(status: PluginAccountStatus): void {
    this.#status = status;
    this.#statusSince = Date.now();
    const waiting = [...this.#waiting];
    this.#waiting.clear();
    waiting.forEach(resolve => resolve());
  }

  /**
   * Returns the current provisioning address, or waits for it. Starts linking
   * only when the last attempt has failed.
   */
  async link(): Promise<{ url: string; expiresInMs: number }> {
    const deadline = Date.now() + LINK_TIMEOUT_MS;
    if (this.#status?.state === LinkState.Failed) {
      this.#startLinking();
      await this.#waitForChange(deadline);
    }
    for (;;) {
      const status = this.#status;
      if (status?.state === LinkState.Ready) {
        const age = Date.now() - this.#statusSince;
        return {
          url: status.url,
          expiresInMs: Math.max(URL_LIFETIME_MS - age, 0),
        };
      }
      if (status?.state === LinkState.Failed) {
        throw new RpcError(ERR_INTERNAL, 'linking failed', {
          reason: status.error,
        });
      }
      if (
        status?.state === LinkState.InProgress ||
        status?.state === LinkState.Linked
      ) {
        throw new RpcError(ERR_INTERNAL, `cannot link: ${status.state}`);
      }
      // eslint-disable-next-line no-await-in-loop
      await this.#waitForChange(deadline);
    }
  }

  #waitForChange(deadline: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiting.delete(done);
        reject(new RpcError(ERR_INTERNAL, 'linking did not start in time'));
      }, deadline - Date.now());
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      this.#waiting.add(done);
    });
  }
}
