// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Several accounts open at the same time. Each one has a process of its own, because
// the app is made for one account: one database, one connection, one window.
//
// The first process has the shared lock, the list of profiles and the plugins that
// look after them. It starts one process for every other open profile and talks to it
// over the channel that `spawn` makes. When the first process is gone the channel
// closes, and the others quit: nobody would look after them.

import { spawn, type ChildProcess } from 'node:child_process';

import { createLogger } from '../ts/logging/log.std.ts';
import { explodePromise } from '../ts/util/explodePromise.std.ts';
import { getProfileArgument } from '../ts/util/rinqProfileSelection.node.ts';

import { ProfileChannel } from './ProfileChannel.node.ts';

const log = createLogger('ProfileWindows');

const QUIT_TIMEOUT_MS = 15_000;

type OpenProfile = {
  process: ChildProcess;
  channel: ProfileChannel;
  exited: Promise<void>;
  isVisible: boolean;
  isRestarting: boolean;
  isQuitting: boolean;
};

export type ProfileWindowsOptions = Readonly<{
  /** What a process may ask; the first argument is its profile. */
  handlers: Readonly<
    Record<string, (profileId: string, params: unknown) => unknown>
  >;
  /** Called before the process starts: nothing else may use the profile. */
  beforeOpen: (profileId: string) => Promise<void>;
  /** It ended, and is not being started again. */
  onClosed: (profileId: string) => void;
  spawnProfile?: (profileId: string) => ChildProcess;
}>;

function spawnProcess(profileId: string): ChildProcess {
  // The switches of this process, such as `--password-store`, but no link or file.
  const args = process.argv
    .slice(1)
    .filter(it => it.startsWith('--') && !it.startsWith('--inspect'))
    // The port is taken; with 0 Chromium writes the one it finds into the profile.
    .map(it => it.replace(/^(--remote-debugging-port=).*/, '$10'));
  return spawn(process.execPath, [...args, getProfileArgument(profileId)], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
}

export class ProfileWindows {
  readonly #options: ProfileWindowsOptions;
  readonly #open = new Map<string, OpenProfile>();
  readonly #opening = new Map<string, Promise<void>>();
  #isClosed = false;

  constructor(options: ProfileWindowsOptions) {
    this.#options = options;
  }

  isOpen(profileId: string): boolean {
    return this.#open.has(profileId) || this.#opening.has(profileId);
  }

  hasVisibleWindow(): boolean {
    return [...this.#open.values()].some(it => it.isVisible);
  }

  /** Opens the profile, or shows its window if it is open. */
  async open(profileId: string): Promise<void> {
    const current = this.#open.get(profileId);
    if (current != null) {
      await current.channel.call('show');
      return;
    }
    let opening = this.#opening.get(profileId);
    if (opening == null) {
      opening = this.#start(profileId).finally(() =>
        this.#opening.delete(profileId)
      );
      this.#opening.set(profileId, opening);
    }
    await opening;
  }

  async #start(profileId: string): Promise<void> {
    if (this.#isClosed) {
      throw new Error('the app is closing');
    }
    await this.#options.beforeOpen(profileId);
    if (this.#isClosed) {
      throw new Error('the app is closing');
    }
    const child = (this.#options.spawnProfile ?? spawnProcess)(profileId);
    const { promise: exited, resolve: onExited } = explodePromise<void>();
    const entry: OpenProfile = {
      process: child,
      channel: new ProfileChannel(
        {
          send: message => {
            if (child.connected) {
              child.send(message, () => undefined);
            }
          },
          onMessage: listener => child.on('message', listener),
        },
        {
          ...Object.fromEntries(
            Object.entries(this.#options.handlers).map(([name, handler]) => [
              name,
              (params: unknown) => handler(profileId, params),
            ])
          ),
          visible: isVisible => {
            entry.isVisible = isVisible === true;
            return this.#options.handlers.visible?.(profileId, isVisible);
          },
          restart: () => {
            entry.isRestarting = true;
          },
        }
      ),
      exited,
      isVisible: true,
      isRestarting: false,
      isQuitting: false,
    };
    this.#open.set(profileId, entry);
    const onEnd = (reason: string) => {
      if (this.#open.get(profileId) !== entry) {
        return;
      }
      log.info(`profile ${profileId} ended: ${reason}`);
      this.#open.delete(profileId);
      entry.channel.close();
      onExited();
      if (entry.isRestarting && !entry.isQuitting && !this.#isClosed) {
        this.open(profileId).catch(error => {
          log.warn(`cannot open ${profileId} again: ${String(error)}`);
          this.#options.onClosed(profileId);
        });
      } else {
        this.#options.onClosed(profileId);
      }
    };
    child.once('error', error => onEnd(String(error)));
    child.once('exit', (code, signal) => onEnd(`${code ?? signal}`));
    log.info(`profile ${profileId} started`);
  }

  call(profileId: string, method: string, params?: unknown): Promise<unknown> {
    const entry = this.#open.get(profileId);
    return entry == null
      ? Promise.reject(new Error('the profile is not open'))
      : entry.channel.call(method, params);
  }

  /** To all of them; one that does not answer does not matter. */
  broadcast(method: string, params?: unknown, except?: string): void {
    for (const [profileId, { channel }] of this.#open) {
      if (profileId !== except) {
        channel.call(method, params).catch(() => undefined);
      }
    }
  }

  /** Afterwards its database is not in use. */
  async close(profileId: string): Promise<void> {
    await this.#opening.get(profileId)?.catch(() => undefined);
    const entry = this.#open.get(profileId);
    if (entry == null) {
      return;
    }
    entry.isQuitting = true;
    entry.channel.call('quit').catch(() => undefined);
    // The database also survives a process that dies.
    const timer = setTimeout(() => {
      log.warn(`profile ${profileId} does not quit`);
      entry.process.kill('SIGKILL');
    }, QUIT_TIMEOUT_MS);
    await entry.exited;
    clearTimeout(timer);
  }

  /** For good. */
  async closeAll(): Promise<void> {
    this.#isClosed = true;
    await Promise.allSettled(this.#opening.values());
    await Promise.all([...this.#open.keys()].map(id => this.close(id)));
  }
}
