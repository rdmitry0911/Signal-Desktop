// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// `signal/*` methods with which a plugin asks for a local backup of the open
// account, has it signed, or hands one over for import. All is done by the window with
// Signal's own backup code. What happens to a backup is the plugin's business.

import { relative } from 'node:path';

import { z } from 'zod';

import { LinkState } from '../ts/types/PluginSurface.std.js';
import type {
  PluginHostProgress,
  PluginWindowRequest,
  PluginWindowResult,
  ReportProgress,
} from '../ts/types/PluginSurface.std.js';
import type { PluginAccount } from './PluginAccount.main.js';
import type { PluginDialogs } from './PluginDialogs.main.js';
import {
  getDirectoryParam,
  getRealPath,
  type PluginExports,
} from './pluginExports.main.js';
import type { PluginDirectories } from './PluginState.node.js';
import {
  ERR_INTERNAL,
  ERR_INVALID_PARAMS,
  RpcError,
  type JsonValue,
  type SignalHandlerMap,
} from './SPPDispatcher.main.js';

const importSchema = z.object({
  account: z.object({ aci: z.string().uuid() }).optional(),
});

export function createBackupHandlers({
  account,
  dialogs,
  exports,
  getDirectories,
  getPluginName,
  askWindow,
  sendProgress,
}: Readonly<{
  account: PluginAccount;
  dialogs: PluginDialogs;
  exports: PluginExports;
  getDirectories: (pluginId: string) => PluginDirectories;
  getPluginName: (pluginId: string) => string;
  askWindow: (
    request: PluginWindowRequest,
    onProgress: ReportProgress
  ) => Promise<PluginWindowResult>;
  sendProgress: (
    pluginId: string,
    method: string,
    progress: PluginHostProgress
  ) => void;
}>): SignalHandlerMap {
  async function ask(
    request: PluginWindowRequest,
    onProgress: ReportProgress
  ): Promise<JsonValue> {
    const result = await askWindow(request, onProgress);
    if (!result.ok) {
      throw new RpcError(ERR_INTERNAL, result.error);
    }
    return result.value;
  }

  function runExport(pluginId: string, directory: string): Promise<JsonValue> {
    return exports.write(pluginId, directory, {
      parts: 1,
      report: progress =>
        sendProgress(pluginId, 'signal/exportLocalBackup', progress),
      write: async (temporary, report) => {
        const value = (await ask(
          {
            type: 'export',
            directory: temporary,
            pluginName: getPluginName(pluginId),
          },
          report
        )) as {
          snapshot_directory: string;
          backup_key: string;
          aci: string;
          identity_key: string;
        };
        const { aci } = value;
        return {
          snapshot: relative(temporary, value.snapshot_directory),
          backupKey: value.backup_key,
          account: { aci, identity_key: value.identity_key },
          sign: statement =>
            ask({ type: 'sign', statement, aci }, () => undefined),
        };
      },
    });
  }

  async function run(
    type: 'export' | 'import',
    pluginId: string,
    params: JsonValue
  ): Promise<JsonValue> {
    const directory = getDirectoryParam(params);
    const path = await getRealPath(
      getDirectories(pluginId).stateDir,
      directory
    );
    const isLinked = account.status?.state === LinkState.Linked;
    if (type === 'export' && !isLinked) {
      throw new RpcError(ERR_INTERNAL, 'no account is linked here');
    }
    if (type === 'import') {
      account.requireNotLinked();
    }
    return exports.exclusive(() =>
      type === 'export'
        ? runExport(pluginId, directory)
        : runImport(pluginId, path, params)
    );
  }

  function runImport(
    pluginId: string,
    directory: string,
    params: JsonValue
  ): Promise<JsonValue> {
    const parsed = importSchema.safeParse(params);
    if (!parsed.success) {
      throw new RpcError(ERR_INVALID_PARAMS, 'account: not valid');
    }
    return ask(
      {
        type: 'import',
        directory,
        pluginName: getPluginName(pluginId),
        aci: parsed.data.account?.aci ?? null,
        agreedToReplace: dialogs.takeAgreedToReplace(pluginId),
      },
      progress => sendProgress(pluginId, 'signal/importLocalBackup', progress)
    );
  }

  return {
    // `directory` must be empty: older backups in it would be removed. The user
    // confirms every export, because the answer has the key of the backup.
    'signal/exportLocalBackup': (id, params) => run('export', id, params),
    'signal/signBackupStatement': (id, params) => exports.sign(id, params),
    'signal/importLocalBackup': (id, params) => run('import', id, params),
  };
}
