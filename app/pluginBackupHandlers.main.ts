// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// `signal/*` methods with which a plugin asks for a local backup of the open
// account, or hands one over for import. Both are done by the window with
// Signal's own backup code. What happens to a backup is the plugin's business.

import { mkdtemp, readdir, realpath, rename, rm } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

import { LinkState } from '../ts/types/PluginSurface.std.js';
import type {
  PluginHostProgress,
  PluginWindowRequest,
  PluginWindowResult,
  ReportProgress,
} from '../ts/types/PluginSurface.std.js';
import type { PluginAccount } from './PluginAccount.main.js';
import type { PluginDialogs } from './PluginDialogs.main.js';
import type { PluginDirectories } from './PluginState.node.js';
import {
  ERR_INTERNAL,
  ERR_INVALID_PARAMS,
  RpcError,
  type JsonValue,
  type SignalHandlerMap,
} from './SPPDispatcher.main.js';

/** The host may reach more than the plugin, so it must not be sent elsewhere. */
async function getRealPath(parent: string, directory: string): Promise<string> {
  const [root, path] = await Promise.all(
    [parent, directory].map(it => realpath(it).catch(() => null))
  );
  if (root == null || !path?.startsWith(root + sep)) {
    throw new RpcError(
      ERR_INVALID_PARAMS,
      'directory: not in the state directory of the plugin'
    );
  }
  return path;
}

async function requireEmpty(directory: string): Promise<void> {
  if ((await readdir(directory)).length > 0) {
    throw new RpcError(ERR_INTERNAL, 'the directory is not empty');
  }
}

export function createBackupHandlers({
  account,
  dialogs,
  getDirectories,
  getPluginName,
  askWindow,
  sendProgress,
}: Readonly<{
  account: PluginAccount;
  dialogs: PluginDialogs;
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
  let isBusy = false;

  async function ask(
    type: 'export' | 'import',
    pluginId: string,
    directory: string
  ): Promise<JsonValue> {
    const shared = { directory, pluginName: getPluginName(pluginId) };
    const result = await askWindow(
      type === 'export'
        ? { type, ...shared }
        : {
            type,
            ...shared,
            agreedToReplace: dialogs.takeAgreedToReplace(pluginId),
          },
      progress => sendProgress(pluginId, `signal/${type}LocalBackup`, progress)
    );
    if (!result.ok) {
      throw new RpcError(ERR_INTERNAL, result.error);
    }
    return result.value;
  }

  /**
   * The user answers and Signal writes for a long time, and meanwhile the plugin could
   * put a link in the place of its directory. So the backup is made where the plugin
   * can only read, and moved in one step.
   */
  async function runExport(
    pluginId: string,
    directory: string
  ): Promise<JsonValue> {
    const { stateDir, exchangeDir } = getDirectories(pluginId);
    await requireEmpty(await getRealPath(stateDir, directory));
    const temporary = await mkdtemp(join(exchangeDir, 'export-'));
    try {
      const value = (await ask('export', pluginId, temporary)) as {
        snapshot_directory: string;
      };
      // Fails if it is no longer an empty directory.
      await rename(temporary, await getRealPath(stateDir, directory));
      return {
        ...value,
        snapshot_directory: join(
          directory,
          relative(temporary, value.snapshot_directory)
        ),
      };
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }

  async function run(
    type: 'export' | 'import',
    pluginId: string,
    params: JsonValue
  ): Promise<JsonValue> {
    const directory = (params as { directory?: unknown } | null)?.directory;
    if (typeof directory !== 'string' || !isAbsolute(directory)) {
      throw new RpcError(ERR_INVALID_PARAMS, 'directory: not an absolute path');
    }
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
    if (isBusy) {
      throw new RpcError(ERR_INTERNAL, 'another backup is in progress');
    }
    isBusy = true;
    try {
      return type === 'export'
        ? await runExport(pluginId, directory)
        : await ask('import', pluginId, path);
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
