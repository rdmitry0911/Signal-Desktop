// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// The window of app/IsolatedBackupMode.main.ts: loads as much of the app as Signal's code
// for backups needs, and never starts it.

import './start.preload.js';

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ipcRenderer } from 'electron';
import lodash from 'lodash';

import { AttachmentDownloadManager } from '../../jobs/AttachmentDownloadManager.preload.js';
import { createLogger } from '../../logging/log.std.js';
import {
  getParametersForRedux,
  loadAll,
} from '../../services/allLoaders.preload.js';
import { backupsService } from '../../services/backups/index.preload.js';
import { describeEvents } from '../../services/mergeHistory.preload.js';
import { MessageCache } from '../../services/MessageCache.preload.js';
import { DataReader } from '../../sql/Client.preload.js';
import { initializeRedux } from '../../state/initializeRedux.preload.js';
import { getRandomBytes } from '../../Crypto.node.js';
import { itemStorage } from '../../textsecure/Storage.preload.js';
import { HISTORY_EVENTS_FILE } from '../../types/HistoryMerge.std.js';
import * as Errors from '../../types/errors.std.js';
import type {
  BackupAccount,
  IsolatedBackupJob,
  IsolatedBackupMessage,
} from '../../types/IsolatedBackup.std.js';
import { initializeMessageCounter } from '../../util/incrementMessageCounter.preload.js';

const { throttle } = lodash;

const log = createLogger('isolatedBackup');

const PROGRESS_INTERVAL = 200;
/** Of an import. */
const MESSAGES_SHARE = 0.2;

const send = (message: IsolatedBackupMessage) =>
  ipcRenderer.send('isolated-backup:message', message);

const sendProgress = throttle(
  (done: number, total: number) => send({ type: 'progress', done, total }),
  PROGRESS_INTERVAL
);

async function prepare(): Promise<void> {
  // Settings that are not in the database are not in the copy either.
  window.Events = {
    getThemeSetting: async () => 'system',
    setThemeSetting: async () => undefined,
  } as unknown as typeof window.Events;
  MessageCache.install();
  await initializeMessageCounter();
  await itemStorage.fetch();
}

async function exportBackup(directory: string): Promise<void> {
  await window.ConversationController.load();
  const { snapshotDir, stats } = await backupsService.exportLocalBackup({
    backupsBaseDir: directory,
    abortSignal: new AbortController().signal,
    onProgress: sendProgress,
    isFromPlugin: true,
    skipsBrokenMessages: true,
  });
  send({ type: 'done', snapshotDir, messages: stats.messages });
}

/** Reads the messages first and then their files, which takes most of the time. */
async function importBackup({
  snapshotDir,
  account,
}: Extract<IsolatedBackupJob, { type: 'import' }>): Promise<void> {
  // In the order of a new device: the store looks for our conversation when there is an
  // account, and a conversation needs the store.
  await window.ConversationController.load();
  await loadAll();
  initializeRedux(getParametersForRedux());
  // Only for media on the server, which cannot be reached from here.
  await itemStorage.put('backupMediaRootKey', getRandomBytes(32));
  for (const [name, value] of Object.entries(account)) {
    // eslint-disable-next-line no-await-in-loop
    await itemStorage.put(name as keyof BackupAccount, value as never);
  }
  await window.ConversationController.getOrCreateAndWait(
    itemStorage.user.getCheckedAci(),
    'private',
    { e164: itemStorage.user.getNumber(), pni: itemStorage.user.getPni() }
  );
  await backupsService.importLocalBackupInto(snapshotDir, (done, total) =>
    sendProgress((done / total) * MESSAGES_SHARE, 1)
  );

  // The import has started this. What is not in the backup would come from the server,
  // so it stays for the app.
  const timer = setInterval(async () => {
    const { completedBytes, totalBytes } =
      await DataReader.getBackupAttachmentDownloadProgress();
    if (totalBytes > 0) {
      const share = completedBytes / totalBytes;
      sendProgress(MESSAGES_SHARE + share * (1 - MESSAGES_SHARE), 1);
    }
  }, PROGRESS_INTERVAL);
  await AttachmentDownloadManager.waitForIdle();
  clearInterval(timer);
  await AttachmentDownloadManager.stop();
  const ids = await DataReader.getAllMessageIds();
  await writeFile(
    join(ipcRenderer.sendSync('get-user-data-path'), HISTORY_EVENTS_FILE),
    JSON.stringify(await describeEvents(ids))
  );
  send({ type: 'imported' });
}

async function run(): Promise<void> {
  try {
    const job: IsolatedBackupJob = await ipcRenderer.invoke(
      'isolated-backup:get-job'
    );
    await prepare();
    if (job.type === 'export') {
      await exportBackup(job.directory);
    } else {
      await importBackup(job);
    }
  } catch (error) {
    log.error(Errors.toLogFormat(error));
    send({ type: 'failed', error: Errors.toLogFormat(error) });
  }
}

void run();
