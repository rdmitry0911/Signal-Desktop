// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Does what a plugin asked for with `signal/exportLocalBackup` and
// `signal/importLocalBackup`; see app/pluginBackupHandlers.main.ts.

import noop from 'lodash/noop.js';

import { createLogger } from '../logging/log.std.js';
import { signalProtocolStore } from '../SignalProtocolStore.preload.js';
import { DataReader } from '../sql/Client.preload.js';
import { AppViewType } from '../state/ducks/app.preload.js';
import { itemStorage } from '../textsecure/Storage.preload.js';
import * as Errors from '../types/errors.std.js';
import { InstallScreenStep } from '../types/InstallScreen.std.js';
import type {
  PluginWindowRequest,
  PluginWindowResult,
} from '../types/PluginSurface.std.js';
import * as Registration from '../util/registration.preload.js';
import { showConfirmationDialog } from '../util/showConfirmationDialog.dom.js';
import { backupsService } from './backups/index.preload.js';

const log = createLogger('pluginBackups');

type PluginBackupRequest = Extract<PluginWindowRequest, { directory: string }>;

function askUser(pluginName: string): Promise<boolean> {
  const { i18n } = window.SignalContext;
  return new Promise(resolve => {
    showConfirmationDialog({
      dialogName: 'PluginBackup.export',
      title: i18n('icu:PluginBackup__title'),
      description: i18n('icu:PluginBackup__body', { plugin: pluginName }),
      okText: i18n('icu:PluginBackup__confirm'),
      noMouseClose: true,
      onTopOfEverything: true,
      resolve: () => resolve(true),
      reject: () => resolve(false),
    });
  });
}

function askToReplace(count: number): Promise<boolean> {
  const { i18n } = window.SignalContext;
  return new Promise(resolve => {
    showConfirmationDialog({
      dialogName: 'PluginBackup.replace',
      title: i18n('icu:PluginBackup__replace-title'),
      description: i18n('icu:PluginBackup__replace-body', { count }),
      okText: i18n('icu:PluginBackup__replace-confirm'),
      confirmStyle: 'negative',
      noMouseClose: true,
      onTopOfEverything: true,
      resolve: () => resolve(true),
      reject: () => resolve(false),
    });
  });
}

/** Whether nothing has begun that would be lost with the data. */
function isWaitingForLink(): boolean {
  const { app, installer } = window.reduxStore.getState();
  return (
    app.appView === AppViewType.Installer &&
    !Registration.isDone() &&
    (installer.step === InstallScreenStep.QrCodeNotScanned ||
      installer.step === InstallScreenStep.Error)
  );
}

/**
 * A backup is only right in an empty database: the messages would be there twice. It is
 * not empty when this device was linked before. Its messages stay after it was unlinked,
 * and also after a failed attempt to link again, which `Registration` does not know.
 */
async function importBackup(directory: string): Promise<PluginWindowResult> {
  const busy = {
    ok: false,
    error:
      'Rinq is linking this device now. It imports a backup only before that.',
  } as const;
  if (!isWaitingForLink()) {
    return busy;
  }
  const count = await DataReader.getMessageCount();
  if (count > 0 && !(await askToReplace(count))) {
    return {
      ok: false,
      error:
        'you kept the messages that are already in Rinq, and a backup can only replace them',
    };
  }
  if (!isWaitingForLink()) {
    return busy; // The user has scanned the code meanwhile.
  }
  if (count > 0 || Registration.everDone()) {
    log.info(`import: removing ${count} messages of an earlier link`);
    await signalProtocolStore.removeAllData();
  }
  const { success, error } = await backupsService.stageLocalBackupForImport(
    directory,
    { isFromPlugin: true }
  );
  return success
    ? { ok: true, value: { staged: true } }
    : { ok: false, error: error ?? 'invalid backup' };
}

async function run({
  type,
  directory,
  pluginName,
}: PluginBackupRequest): Promise<PluginWindowResult> {
  if (type === 'import') {
    return importBackup(directory);
  }

  const backupKey = itemStorage.get('accountEntropyPool');
  if (backupKey == null) {
    return { ok: false, error: 'this account has no backup key yet' };
  }
  if (!(await askUser(pluginName))) {
    return { ok: false, error: 'you did not allow the backup' };
  }
  const { snapshotDir } = await backupsService.exportLocalBackup({
    backupsBaseDir: directory,
    abortSignal: new AbortController().signal,
    onProgress: noop,
    isFromPlugin: true,
  });
  return {
    ok: true,
    value: { snapshot_directory: snapshotDir, backup_key: backupKey },
  };
}

export async function handlePluginBackupRequest(
  request: PluginBackupRequest
): Promise<PluginWindowResult> {
  try {
    return await run(request);
  } catch (error) {
    log.error(request.type, Errors.toLogFormat(error));
    return { ok: false, error: `Rinq could not ${request.type} the backup` };
  }
}
