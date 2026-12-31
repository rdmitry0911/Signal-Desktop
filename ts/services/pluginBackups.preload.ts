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
import { validateLocalBackupStructure } from './backups/util/localBackup.node.js';
import { mergeHistory } from './mergeHistory.preload.js';
import { askForHistory } from './pluginHistory.dom.js';

const { throttle } = lodash;

const log = createLogger('pluginBackups');

const PROGRESS_INTERVAL = 200;
const PROGRESS_STEPS = 1000;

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

/** The question whether to continue with an import. */
function askAboutImport(
  dialogName: string,
  texts: Readonly<{ title: string; description: string; okText: string }>,
  confirmStyle: 'affirmative' | 'negative'
): Promise<boolean> {
  return new Promise(resolve => {
    showConfirmationDialog({
      dialogName,
      ...texts,
      confirmStyle,
      noMouseClose: true,
      onTopOfEverything: true,
      resolve: () => resolve(true),
      reject: () => resolve(false),
    });
  });
}

function askToAdd(plugin: string): Promise<boolean> {
  const { i18n } = window.SignalContext;
  return askAboutImport(
    'PluginBackup.add',
    {
      title: i18n('icu:PluginBackup__add-title'),
      description: i18n('icu:PluginBackup__add-body', {
        plugin,
        account: itemStorage.user.getNumber() ?? '',
      }),
      okText: i18n('icu:PluginBackup__add-confirm'),
    },
    'affirmative'
  );
}

function askToReplace(count: number): Promise<boolean> {
  const { i18n } = window.SignalContext;
  return askAboutImport(
    'PluginBackup.replace',
    {
      title: i18n('icu:PluginBackup__replace-title'),
      description: i18n('icu:PluginBackup__replace-body', { count }),
      okText: i18n('icu:PluginBackup__replace-confirm'),
    },
    'negative'
  );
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

/** Whether the account is open and its messages can be added to. */
function isLinked(): boolean {
  return (
    Registration.isDone() &&
    window.reduxStore.getState().app.appView === AppViewType.Inbox
  );
}

const refuse = (error: string): PluginWindowResult => ({ ok: false, error });

const BUSY = refuse(
  'Rinq is linking this device now. Import old messages before that, or afterwards.'
);
const UNLINKED = refuse(
  'Your phone has unlinked this device. First click the notice about that in the list ' +
    'of chats, so that Rinq shows a QR code.'
);
const KEPT = refuse('you kept the messages that are already in Rinq');
const OTHER_ACCOUNT = refuse(
  'the backup is of another account, and a backup opens only in its own'
);

/** Why nothing can be imported now, or null. */
function findObstacle(): PluginWindowResult | null {
  if (isWaitingForLink() || isLinked()) {
    return null;
  }
  const { appView } = window.reduxStore.getState().app;
  return appView === AppViewType.Inbox ? UNLINKED : BUSY;
}

export async function handlePluginHistoryRequest({
  pluginName,
  isForImport,
}: Extract<
  PluginWindowRequest,
  { type: 'history' }
>): Promise<PluginWindowResult> {
  const obstacle = isForImport ? findObstacle() : null;
  if (obstacle) {
    return obstacle;
  }
  return (await askForHistory(pluginName, isForImport))
    ? { ok: true, value: {} }
    : refuse('you did not allow it');
}

/** To the account that is open. Nothing is written before the backup is known to open. */
async function addBackup(
  {
    directory,
    pluginName,
    aci,
  }: Extract<PluginWindowRequest, { type: 'import' }>,
  report: ReportProgress
): Promise<PluginWindowResult> {
  if (aci != null && aci !== itemStorage.user.getAci()) {
    return OTHER_ACCOUNT;
  }
  const { success, error } = await validateLocalBackupStructure(directory);
  if (!success) {
    return refuse(error);
  }
  const problem = await backupsService.findProblem(directory, aci);
  if (problem) {
    return problem === 'other-account'
      ? OTHER_ACCOUNT
      : refuse(
          problem === 'other-key'
            ? 'the recovery key of this account was changed after this backup was made, so it does not open any more'
            : 'the backup is of another account, or the recovery key of this account was changed after it was made'
        );
  }
  report({ waiting_for: 'user' });
  if (!(await askToAdd(pluginName))) {
    return refuse('you did not allow it');
  }
  report({});
  const { added, existing, skipped } = await mergeHistory(
    directory,
    (done, total) =>
      report({
        done: Math.floor((done / total) * PROGRESS_STEPS),
        total: PROGRESS_STEPS,
      })
  );
  return { ok: true, value: { imported: true, added, existing, skipped } };
}

/**
 * Before this device is linked, the backup only waits for that. Messages of an earlier
 * link stay until then: with the same account the backup is added to them, and with
 * another one Signal removes them itself.
 */
async function importBackup(
  request: Extract<PluginWindowRequest, { type: 'import' }>,
  report: ReportProgress
): Promise<PluginWindowResult> {
  if (isLinked()) {
    return addBackup(request, report);
  }
  const { directory, aci } = request;
  const obstacle = findObstacle();
  if (obstacle) {
    return obstacle;
  }
  const count = await DataReader.getMessageCount();
  const earlier = itemStorage.user.getAci();
  if (count > 0 && aci != null && earlier != null && aci !== earlier) {
    report({ waiting_for: 'user' });
    if (!(await askToReplace(count))) {
      return KEPT;
    }
    report({});
    if (!isWaitingForLink()) {
      return BUSY; // The user has scanned the code meanwhile.
    }
  }
  const { success, error } = await backupsService.stageLocalBackupForImport(
    directory,
    { isFromPlugin: true, aci }
  );
  return success
    ? { ok: true, value: { staged: true } }
    : refuse(error ?? 'invalid backup');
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
