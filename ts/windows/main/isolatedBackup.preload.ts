// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// The window of app/IsolatedBackupMode.main.ts: loads as much of the app as the export of
// a backup needs, and never starts it.

import './start.preload.js';

import { ipcRenderer } from 'electron';
import lodash from 'lodash';

import { createLogger } from '../../logging/log.std.js';
import { backupsService } from '../../services/backups/index.preload.js';
import { MessageCache } from '../../services/MessageCache.preload.js';
import { itemStorage } from '../../textsecure/Storage.preload.js';
import * as Errors from '../../types/errors.std.js';
import type {
  IsolatedBackupJob,
  IsolatedBackupMessage,
} from '../../types/IsolatedBackup.std.js';
import { initializeMessageCounter } from '../../util/incrementMessageCounter.preload.js';

const { throttle } = lodash;

const log = createLogger('isolatedBackup');

const PROGRESS_INTERVAL = 200;

const send = (message: IsolatedBackupMessage) =>
  ipcRenderer.send('isolated-backup:message', message);

async function exportBackup({ directory }: IsolatedBackupJob): Promise<void> {
  // Settings that are not in the database are not in the copy either.
  window.Events = {
    getThemeSetting: async () => 'system',
  } as typeof window.Events;
  MessageCache.install();
  await initializeMessageCounter();
  await itemStorage.fetch();
  await window.ConversationController.load();
  const { snapshotDir, stats } = await backupsService.exportLocalBackup({
    backupsBaseDir: directory,
    abortSignal: new AbortController().signal,
    onProgress: throttle(
      (done: number, total: number) => send({ type: 'progress', done, total }),
      PROGRESS_INTERVAL
    ),
    isFromPlugin: true,
    skipsBrokenMessages: true,
  });
  send({ type: 'done', snapshotDir, messages: stats.messages });
}

async function run(): Promise<void> {
  try {
    await exportBackup(await ipcRenderer.invoke('isolated-backup:get-job'));
  } catch (error) {
    log.error(Errors.toLogFormat(error));
    send({ type: 'failed', error: Errors.toLogFormat(error) });
  }
}

void run();
