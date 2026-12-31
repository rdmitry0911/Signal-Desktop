// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// `signal/*` methods with which a plugin asks for a local backup of the open
// account, has it signed, or hands one over for import. All is done by the window with
// Signal's own backup code. What happens to a backup is the plugin's business.

import { mkdtemp, readdir, realpath, rename, rm } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, sep } from 'node:path';

import lodash from 'lodash';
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
  getStatementProblem,
  hashContents,
  type ExportedBackup,
} from './pluginBackupStatement.node.js';
import type { PluginDirectories } from './PluginState.node.js';
import {
  ERR_INTERNAL,
  ERR_INVALID_PARAMS,
  RpcError,
  type JsonValue,
  type SignalHandlerMap,
} from './SPPDispatcher.main.js';

const { throttle } = lodash;

const PROGRESS_INTERVAL = 200;

const importSchema = z.object({
  account: z.object({ aci: z.string().uuid() }).optional(),
});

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
  /** The last export of a plugin, until a statement about it is signed. */
  const unsigned = new Map<string, ExportedBackup>();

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

  /**
   * The user answers and Signal writes for a long time, and meanwhile the plugin could
   * put a link in the place of its directory. So the backup is made where the plugin
   * can only read, and moved in one step. The sum for the statement is made before that,
   * so half of the progress is for reading the files again.
   */
  async function runExport(
    pluginId: string,
    directory: string
  ): Promise<JsonValue> {
    const { stateDir, exchangeDir } = getDirectories(pluginId);
    await requireEmpty(await getRealPath(stateDir, directory));
    const temporary = await mkdtemp(join(exchangeDir, 'export-'));
    unsigned.delete(pluginId);
    const pluginName = getPluginName(pluginId);
    const report = (progress: PluginHostProgress) =>
      sendProgress(pluginId, 'signal/exportLocalBackup', progress);
    let size = 0;
    try {
      const value = (await ask(
        { type: 'export', directory: temporary, pluginName },
        ({ total, ...rest }) => {
          size = total ?? size;
          report(total == null ? rest : { ...rest, total: total * 2 });
        }
      )) as {
        snapshot_directory: string;
        backup_key: string;
        aci: string;
        identity_key: string;
      };
      const contentsSha256 = await hashContents(
        temporary,
        throttle((done: number, total: number) => {
          report({
            done: size + Math.floor((size * done) / total),
            total: size * 2,
          });
        }, PROGRESS_INTERVAL)
      );
      // Fails if it is no longer an empty directory.
      await rename(temporary, await getRealPath(stateDir, directory));
      const owner = { aci: value.aci, identity_key: value.identity_key };
      const snapshot = basename(value.snapshot_directory);
      unsigned.set(pluginId, {
        account: owner,
        snapshot,
        contentsSha256,
      });
      return {
        snapshot_directory: join(
          directory,
          relative(temporary, value.snapshot_directory)
        ),
        backup_key: value.backup_key,
        account: owner,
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
        : await runImport(pluginId, path, params);
    } finally {
      isBusy = false;
    }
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

  /** One signature for each export. The question before the export has told the user. */
  async function sign(pluginId: string, params: JsonValue): Promise<JsonValue> {
    const statement = (params as { statement?: unknown } | null)?.statement;
    if (typeof statement !== 'string') {
      throw new RpcError(ERR_INVALID_PARAMS, 'statement: not a text');
    }
    const backup = unsigned.get(pluginId);
    if (backup == null) {
      throw new RpcError(
        ERR_INTERNAL,
        'Rinq signs a backup once, right after it was made'
      );
    }
    const problem = getStatementProblem(statement, backup);
    if (problem != null) {
      throw new RpcError(ERR_INVALID_PARAMS, `statement: ${problem}`);
    }
    unsigned.delete(pluginId);
    const { aci } = backup.account;
    return ask({ type: 'sign', statement, aci }, () => undefined);
  }

  return {
    // `directory` must be empty: older backups in it would be removed. The user
    // confirms every export, because the answer has the key of the backup.
    'signal/exportLocalBackup': (id, params) => run('export', id, params),
    'signal/signBackupStatement': sign,
    'signal/importLocalBackup': (id, params) => run('import', id, params),
  };
}
