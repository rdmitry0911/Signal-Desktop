// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// The window of app/IsolatedBackupMode.main.ts: loads as much of the app as Signal's code
// for backups needs, and never starts it.

import './start.preload.ts';

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ipcRenderer } from 'electron';
import lodash from 'lodash';

import { AttachmentDownloadManager } from '../../jobs/AttachmentDownloadManager.preload.ts';
import { createLogger } from '../../logging/log.std.ts';
import {
  getParametersForRedux,
  loadAll,
} from '../../services/allLoaders.preload.ts';
import { backupsService } from '../../services/backups/index.preload.ts';
import { describeEvents } from '../../services/mergeHistory.preload.ts';
import { MessageCache } from '../../services/MessageCache.preload.ts';
import { DataReader, DataWriter } from '../../sql/Client.dom.ts';
import { initializeRedux } from '../../state/initializeRedux.preload.ts';
import { getRandomBytes } from '../../Crypto.node.ts';
import { itemStorage } from '../../textsecure/Storage.dom.ts';
import { HISTORY_EVENTS_FILE } from '../../types/HistoryMerge.std.ts';
import * as Errors from '../../types/errors.std.ts';
import type {
  BackupAccount,
  IsolatedBackupJob,
  IsolatedBackupMessage,
} from '../../types/IsolatedBackup.std.ts';
import { initializeMessageCounter } from '../../util/incrementMessageCounter.dom.ts';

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
  await itemStorage.fetch({ DataReader, DataWriter });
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
    await itemStorage.put(name as keyof BackupAccount, value);
  }
  await window.ConversationController.getOrCreateAndWait(
    itemStorage.user.getCheckedAci(),
    'private',
    {
      e164: itemStorage.user.getOptionalNumber(),
      pni: itemStorage.user.getOptionalPni(),
    }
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
