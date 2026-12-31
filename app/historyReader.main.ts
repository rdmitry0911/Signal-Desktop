// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// For the window: reads a backup into a database of its own, in a process without
// network, so that ts/services/mergeHistory.preload.ts can add its messages.

import { randomBytes } from 'node:crypto';
import { mkdir, readdir, realpath, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { BackupAccount } from '../ts/types/IsolatedBackup.std.js';
import { PROFILE, type readIsolatedBackup } from './IsolatedBackup.main.js';
import { requireSpace } from './pluginFileHandlers.main.js';

const WORK_DIRECTORY = 'added-history';

export type ReadHistory = Readonly<{ profileDir: string; key: string }>;

async function getSize(directory: string): Promise<number> {
  const entries = await readdir(directory, {
    recursive: true,
    withFileTypes: true,
  });
  let size = 0;
  for (const entry of entries) {
    if (entry.isFile()) {
      // eslint-disable-next-line no-await-in-loop
      size += (await stat(join(entry.parentPath, entry.name))).size;
    }
  }
  return size;
}

export class HistoryReader {
  readonly #userData: string;
  readonly #readBackup: typeof readIsolatedBackup;

  constructor(userData: string, readBackup: typeof readIsolatedBackup) {
    this.#userData = userData;
    this.#readBackup = readBackup;
  }

  /** Beside the files of the account, so that they can be moved there. */
  async read(
    snapshotDir: string,
    account: BackupAccount,
    onProgress: (done: number, total: number) => void
  ): Promise<ReadHistory> {
    await this.clean();
    const snapshot = await realpath(snapshotDir);
    await requireSpace(this.#userData, await getSize(dirname(snapshot)));
    const directory = join(await realpath(this.#userData), WORK_DIRECTORY);
    const profileDir = join(directory, PROFILE);
    await mkdir(profileDir, { recursive: true, mode: 0o700 });
    const key = randomBytes(32).toString('hex');
    try {
      await this.#readBackup({
        key,
        directory,
        snapshotDir: snapshot,
        account,
        signal: new AbortController().signal,
        onProgress,
      });
    } catch (error) {
      await this.clean();
      throw error;
    }
    return { profileDir, key };
  }

  /** Also at the start, for one that was interrupted. */
  async clean(): Promise<void> {
    await rm(join(this.#userData, WORK_DIRECTORY), {
      recursive: true,
      force: true,
    });
  }
}
