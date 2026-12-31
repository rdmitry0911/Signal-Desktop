// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// The main process side of ProfileTransportProcess.main.ts.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { safeStorage, utilityProcess, type UtilityProcess } from 'electron';

import { getAppRootDir } from '../ts/util/appRootDir.main.ts';

import { createLogger } from '../ts/logging/log.std.ts';
import { getLogLevelString } from '../ts/logging/shared.std.ts';
import { strictAssert } from '../ts/util/assert.std.ts';
import {
  explodePromise,
  type ExplodePromiseResultType,
} from '../ts/util/explodePromise.std.ts';
import { sleep } from '../ts/util/sleep.std.ts';
import type { ProfileAccount } from './ProfileDecryptor.main.ts';
import type {
  DrainOptions,
  DrainResult,
  WakeReason,
} from './ProfileTransport.main.ts';
import type {
  TransportCall,
  TransportMessage,
  TransportRequest,
  TransportSettings,
} from './ProfileTransportProcess.main.ts';

const log = createLogger('ProfileTransportHost');

const CLOSE_TIMEOUT_MS = 5000;
const MIN_RESTART_MS = 1000;
const MAX_RESTART_MS = 60_000;

export type ProfileTransportHostOptions = Readonly<{
  getSettings: () => TransportSettings;
  /** Something new has been received while no `drain` was running. */
  onWake: (profileId: string, reason: WakeReason) => void;
}>;

type Profile = {
  userDataPath: string;
  keepOpen: boolean;
};

type Child = Readonly<{
  process: UtilityProcess;
  exited: Promise<void>;
  requests: Map<number, ExplodePromiseResultType<unknown>>;
}>;

/** Reads the database key as `getSQLKey` in main.main.ts does, without changes. */
function readDatabaseKey(userDataPath: string): string {
  const config = JSON.parse(
    readFileSync(join(userDataPath, 'config.json'), 'utf8')
  );
  if (typeof config.key === 'string') {
    return config.key;
  }
  strictAssert(typeof config.encryptedKey === 'string', 'no database key');
  if (process.platform === 'linux' && config.safeStorageBackend) {
    strictAssert(
      config.safeStorageBackend === safeStorage.getSelectedStorageBackend(),
      'safeStorage backend changed'
    );
  }
  return safeStorage.decryptString(Buffer.from(config.encryptedKey, 'hex'));
}

export class ProfileTransportHost {
  readonly #options: ProfileTransportHostOptions;
  readonly #profiles = new Map<string, Profile>();

  #child: Child | undefined;
  #isClosed = false;
  #nextSeq = 1;
  #restartDelay = MIN_RESTART_MS;

  constructor(options: ProfileTransportHostOptions) {
    this.#options = options;
  }

  async getAccount(
    profileId: string,
    userDataPath: string
  ): Promise<ProfileAccount> {
    this.#addProfile(profileId, userDataPath);
    return (await this.#call(profileId, {
      method: 'getAccount',
    })) as ProfileAccount;
  }

  async drain(
    profileId: string,
    userDataPath: string,
    options: DrainOptions
  ): Promise<DrainResult> {
    this.#addProfile(profileId, userDataPath).keepOpen = options.keepOpen;
    const result = await this.#call(profileId, { method: 'drain', options });
    this.#restartDelay = MIN_RESTART_MS;
    return result as DrainResult;
  }

  /** The computer was asleep, so the connections may be dead. */
  async check(): Promise<void> {
    await Promise.allSettled(
      [...this.#profiles.keys()].map(id => this.#call(id, { method: 'check' }))
    );
  }

  /** Afterwards the database of the profile is not in use here. */
  async close(profileId: string): Promise<void> {
    if (this.#child && this.#profiles.has(profileId)) {
      await this.#call(profileId, { method: 'close' }).catch(() => undefined);
    }
    this.#profiles.delete(profileId);
  }

  /** For good. Afterwards none of the databases is in use here. */
  async closeAll(): Promise<void> {
    this.#isClosed = true;
    const child = this.#child;
    if (!child) {
      return;
    }
    // This is only tidier: the databases also survive a process that dies.
    await Promise.race([
      Promise.all([...this.#profiles.keys()].map(id => this.close(id))),
      sleep(CLOSE_TIMEOUT_MS),
    ]);
    child.process.kill();
    await child.exited;
  }

  kill(): void {
    this.#isClosed = true;
    this.#child?.process.kill();
  }

  #addProfile(profileId: string, userDataPath: string): Profile {
    strictAssert(!this.#isClosed, 'closed');
    let profile = this.#profiles.get(profileId);
    if (!profile) {
      profile = { userDataPath, keepOpen: false };
      this.#profiles.set(profileId, profile);
    }
    return profile;
  }

  async #call(profileId: string, call: TransportCall): Promise<unknown> {
    const profile = this.#profiles.get(profileId);
    strictAssert(profile, 'unknown profile');
    const { userDataPath } = profile;
    const databaseKey = readDatabaseKey(userDataPath);

    this.#child ??= this.#start();
    const seq = this.#nextSeq;
    this.#nextSeq += 1;
    const response = explodePromise<unknown>();
    this.#child.requests.set(seq, response);
    this.#child.process.postMessage({
      ...call,
      seq,
      profileId,
      userDataPath,
      databaseKey,
    } satisfies TransportRequest);
    return response.promise;
  }

  #start(): Child {
    const child = utilityProcess.fork(
      join(getAppRootDir(), 'bundles', 'profile-transport.js'),
      [],
      {
        serviceName: 'Background receiver',
        stdio: ['ignore', 'ignore', 'pipe'],
      }
    );
    const exited = explodePromise<void>();
    const requests: Child['requests'] = new Map();
    child.stderr?.on('data', data => log.warn(String(data).trimEnd()));
    child.on('message', message => this.#onMessage(message, requests));
    child.once('exit', code => {
      this.#child = undefined;
      for (const { reject } of requests.values()) {
        reject(new Error('the background receiver has ended'));
      }
      exited.resolve();
      if (!this.#isClosed) {
        this.#onUnexpectedExit(code);
      }
    });
    child.postMessage(this.#options.getSettings());
    log.info('started');
    return { process: child, exited: exited.promise, requests };
  }

  #onMessage(message: TransportMessage, requests: Child['requests']): void {
    if (message.type === 'log') {
      const { level, line, prefix } = message;
      log[getLogLevelString(level)](`${prefix ?? ''} ${line}`.trim());
      return;
    }
    if (message.type === 'wake') {
      this.#options.onWake(message.profileId, message.reason);
      return;
    }
    const request = requests.get(message.seq);
    requests.delete(message.seq);
    if (message.error != null) {
      request?.reject(new Error(message.error));
    } else {
      request?.resolve(message.result);
    }
  }

  // Nothing is lost: what was acknowledged is in the database, and the next
  // `drain` starts a new process, which reads it from there.
  #onUnexpectedExit(code: number): void {
    log.error(`ended with code=${code}, again in ${this.#restartDelay}ms`);
    setTimeout(() => {
      for (const [profileId, { keepOpen }] of this.#profiles) {
        if (keepOpen && !this.#isClosed) {
          this.#options.onWake(profileId, 'network_online');
        }
      }
    }, this.#restartDelay);
    this.#restartDelay = Math.min(this.#restartDelay * 2, MAX_RESTART_MS);
  }
}
