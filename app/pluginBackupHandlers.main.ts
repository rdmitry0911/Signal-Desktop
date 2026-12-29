// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// `signal/*` methods with which a plugin asks for a local backup of the open
// account, or hands one over for import. Both are done by the window with
// Signal's own backup code. What happens to a backup is the plugin's business.

import { isAbsolute } from 'node:path';

import { LinkState } from '../ts/types/PluginSurface.std.js';
import type {
  PluginBackupRequest,
  PluginBackupResult,
} from '../ts/types/PluginSurface.std.js';
import type { PluginAccount } from './PluginAccount.main.js';
import {
  ERR_INTERNAL,
  ERR_INVALID_PARAMS,
  RpcError,
  type JsonValue,
  type SignalHandlerMap,
} from './SPPDispatcher.main.js';

export function createBackupHandlers({
  account,
  getPluginName,
  askWindow,
}: Readonly<{
  account: PluginAccount;
  getPluginName: (pluginId: string) => string;
  askWindow: (request: PluginBackupRequest) => Promise<PluginBackupResult>;
}>): SignalHandlerMap {
  let isBusy = false;

  async function run(
    type: PluginBackupRequest['type'],
    pluginId: string,
    params: JsonValue
  ): Promise<JsonValue> {
    const directory = (params as { directory?: unknown } | null)?.directory;
    if (typeof directory !== 'string' || !isAbsolute(directory)) {
      throw new RpcError(ERR_INVALID_PARAMS, 'directory: not an absolute path');
    }
    const isLinked = account.status?.state === LinkState.Linked;
    if (type === 'export' && !isLinked) {
      throw new RpcError(ERR_INTERNAL, 'no account is linked here');
    }
    if (type === 'import' && isLinked) {
      throw new RpcError(
        ERR_INTERNAL,
        'Signal imports a backup only while it links a new device'
      );
    }
    if (isBusy) {
      throw new RpcError(ERR_INTERNAL, 'another backup is in progress');
    }
    isBusy = true;
    try {
      const result = await askWindow({
        type,
        directory,
        pluginName: getPluginName(pluginId),
      });
      if (!result.ok) {
        throw new RpcError(ERR_INTERNAL, result.error);
      }
      return result.value;
    } finally {
      isBusy = false;
    }
  }

  return {
    // `directory` must be empty: older backups in it would be removed. The user
    // confirms every export, because the answer has the key of the backup.
    'signal/exportLocalBackup': (id, params) => run('export', id, params),
    'signal/importLocalBackup': (id, params) => run('import', id, params),
  };
}
