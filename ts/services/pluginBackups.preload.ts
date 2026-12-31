// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Does what a plugin asked for with `signal/exportLocalBackup`,
// `signal/signBackupStatement` and `signal/importLocalBackup`; see
// app/pluginBackupHandlers.main.ts. Also asks the questions of
// `signal/openDesktopHistory`.

import lodash from 'lodash';

import * as Bytes from '../Bytes.std.js';
import { createLogger } from '../logging/log.std.js';
import { signalProtocolStore } from '../SignalProtocolStore.preload.js';
import { DataReader } from '../sql/Client.preload.js';
import { AppViewType } from '../state/ducks/app.preload.js';
import { itemStorage } from '../textsecure/Storage.preload.js';
import * as Errors from '../types/errors.std.js';
import { InstallScreenStep } from '../types/InstallScreen.std.js';
import {
  STATEMENT_PREFIX,
  type PluginWindowRequest,
  type PluginWindowResult,
  type ReportProgress,
} from '../types/PluginSurface.std.js';
import * as Registration from '../util/registration.preload.js';
import { showConfirmationDialog } from '../util/showConfirmationDialog.dom.js';
import { backupsService } from './backups/index.preload.js';
import { askForHistory } from './pluginHistory.dom.js';

const { throttle } = lodash;

const log = createLogger('pluginBackups');

const PROGRESS_INTERVAL = 200;

type PluginBackupRequest = Extract<
  PluginWindowRequest,
  { type: 'export' | 'import' | 'sign' }
>;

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

const BUSY = {
  ok: false,
  error:
    'Rinq is linking this device now. It imports a backup only before that.',
} as const;
const KEPT = {
  ok: false,
  error:
    'you kept the messages that are already in Rinq, and a backup can only replace them',
} as const;

/**
 * Both questions come before the long work, so that nothing waits at its end. The
 * messages stay until the backup is ready, and `importBackup` checks again.
 */
export async function handlePluginHistoryRequest({
  pluginName,
  isForImport,
}: Extract<
  PluginWindowRequest,
  { type: 'history' }
>): Promise<PluginWindowResult> {
  if (isForImport && !isWaitingForLink()) {
    return BUSY;
  }
  if (!(await askForHistory(pluginName, isForImport))) {
    return { ok: false, error: 'you did not allow it' };
  }
  if (!isForImport) {
    return { ok: true, value: {} };
  }
  const count = await DataReader.getMessageCount();
  if (count > 0 && !(await askToReplace(count))) {
    return KEPT;
  }
  return { ok: true, value: { agreedToReplace: count } };
}

/**
 * A backup is only right in an empty database: the messages would be there twice. It is
 * not empty when this device was linked before. Its messages stay after it was unlinked,
 * and also after a failed attempt to link again, which `Registration` does not know.
 */
async function importBackup(
  {
    directory,
    agreedToReplace,
    aci,
  }: Extract<PluginWindowRequest, { type: 'import' }>,
  report: ReportProgress
): Promise<PluginWindowResult> {
  if (!isWaitingForLink()) {
    return BUSY;
  }
  const count = await DataReader.getMessageCount();
  if (count > agreedToReplace) {
    report({ waiting_for: 'user' });
    if (!(await askToReplace(count))) {
      return KEPT;
    }
    report({});
  }
  if (!isWaitingForLink()) {
    return BUSY; // The user has scanned the code meanwhile.
  }
  if (count > 0 || Registration.everDone()) {
    log.info(`import: removing ${count} messages of an earlier link`);
    await signalProtocolStore.removeAllData();
  }
  const { success, error } = await backupsService.stageLocalBackupForImport(
    directory,
    { isFromPlugin: true, aci }
  );
  return success
    ? { ok: true, value: { staged: true } }
    : { ok: false, error: error ?? 'invalid backup' };
}

async function run(
  request: PluginBackupRequest,
  report: ReportProgress
): Promise<PluginWindowResult> {
  if (request.type === 'import') {
    return importBackup(request, report);
  }
  const aci = itemStorage.user.getAci();
  const identityKey = aci && signalProtocolStore.getIdentityKeyPair(aci);
  if (aci == null || identityKey == null) {
    return { ok: false, error: 'this account has no identity key yet' };
  }
  if (request.type === 'sign') {
    if (request.aci !== aci) {
      return { ok: false, error: 'the backup is of another account' };
    }
    const signature = identityKey.privateKey.sign(
      Bytes.fromString(STATEMENT_PREFIX + request.statement)
    );
    return { ok: true, value: { signature: Bytes.toBase64url(signature) } };
  }

  const backupKey = itemStorage.get('accountEntropyPool');
  if (backupKey == null) {
    return { ok: false, error: 'this account has no backup key yet' };
  }
  report({ waiting_for: 'user' });
  if (!(await askUser(request.pluginName))) {
    return { ok: false, error: 'you did not allow the backup' };
  }
  report({});
  const { snapshotDir } = await backupsService.exportLocalBackup({
    backupsBaseDir: request.directory,
    abortSignal: new AbortController().signal,
    onProgress: throttle(
      (done: number, total: number) => report({ done, total }),
      PROGRESS_INTERVAL
    ),
    isFromPlugin: true,
  });
  return {
    ok: true,
    value: {
      snapshot_directory: snapshotDir,
      backup_key: backupKey,
      aci,
      identity_key: Bytes.toBase64url(identityKey.publicKey.serialize()),
    },
  };
}

export async function handlePluginBackupRequest(
  request: PluginBackupRequest,
  report: ReportProgress
): Promise<PluginWindowResult> {
  try {
    return await run(request, report);
  } catch (error) {
    log.error(request.type, Errors.toLogFormat(error));
    return { ok: false, error: `Rinq could not ${request.type} the backup` };
  }
}
