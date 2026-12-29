// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Does what a plugin asked for with `signal/exportLocalBackup` and
// `signal/importLocalBackup`; see app/pluginBackupHandlers.main.ts.

import { readdir } from 'node:fs/promises';
import noop from 'lodash/noop.js';

import { createLogger } from '../logging/log.std.js';
import { itemStorage } from '../textsecure/Storage.preload.js';
import * as Errors from '../types/errors.std.js';
import type {
  PluginWindowRequest,
  PluginWindowResult,
} from '../types/PluginSurface.std.js';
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

async function run({
  type,
  directory,
  pluginName,
}: PluginBackupRequest): Promise<PluginWindowResult> {
  if (type === 'import') {
    const { success, error } = await backupsService.stageLocalBackupForImport(
      directory,
      { isFromPlugin: true }
    );
    return success
      ? { ok: true, value: { staged: true } }
      : { ok: false, error: error ?? 'invalid backup' };
  }

  const backupKey = itemStorage.get('accountEntropyPool');
  if (backupKey == null) {
    return { ok: false, error: 'this account has no backup key yet' };
  }
  if ((await readdir(directory)).length > 0) {
    return { ok: false, error: 'the directory is not empty' };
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
    return { ok: false, error: `Signal could not ${request.type} the backup` };
  }
}
