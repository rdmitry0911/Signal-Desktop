// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Gives a finished backup to a plugin, and signs once what the plugin states about it.
// Used for backups of the open account and of Signal Desktop on this computer.

import { mkdtemp, readdir, realpath, rename, rm } from 'node:fs/promises';
import { isAbsolute, join, sep } from 'node:path';

import lodash from 'lodash';

import type { PluginHostProgress } from '../ts/types/PluginSurface.std.ts';
import {
  getStatementProblem,
  hashContents,
  type ExportedBackup,
} from './pluginBackupStatement.node.ts';
import type { PluginDirectories } from './PluginState.node.ts';
import {
  ERR_INTERNAL,
  ERR_INVALID_PARAMS,
  RpcError,
  type JsonValue,
} from './SPPDispatcher.main.ts';

const { throttle } = lodash;

const PROGRESS_INTERVAL = 200;

export type WrittenBackup = Readonly<{
  /** The name of its directory in the one that `write` got. */
  snapshot: string;
  backupKey: string;
  account: ExportedBackup['account'];
  sign: (statement: string) => Promise<JsonValue>;
  /** More for the answer to the plugin. */
  details?: Readonly<Record<string, JsonValue>>;
}>;

type Report = (progress: PluginHostProgress) => void;

/** The host may reach more than the plugin, so it must not be sent elsewhere. */
export async function getRealPath(
  parent: string,
  directory: string
): Promise<string> {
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

export function getDirectoryParam(params: JsonValue): string {
  const directory = (params as { directory?: unknown } | null)?.directory;
  if (typeof directory !== 'string' || !isAbsolute(directory)) {
    throw new RpcError(ERR_INVALID_PARAMS, 'directory: not an absolute path');
  }
  return directory;
}

async function requireEmpty(directory: string): Promise<void> {
  if ((await readdir(directory)).length > 0) {
    throw new RpcError(ERR_INTERNAL, 'the directory is not empty');
  }
}

export class PluginExports {
  readonly #getDirectories: (pluginId: string) => PluginDirectories;
  #isBusy = false;
  /** The last export of a plugin, until a statement about it is signed. */
  readonly #unsigned = new Map<
    string,
    ExportedBackup & Pick<WrittenBackup, 'sign'>
  >();

  constructor(getDirectories: (pluginId: string) => PluginDirectories) {
    this.#getDirectories = getDirectories;
  }

  /** One export or import at a time. */
  async exclusive<T>(run: () => Promise<T>): Promise<T> {
    if (this.#isBusy) {
      throw new RpcError(ERR_INTERNAL, 'another backup is in progress');
    }
    this.#isBusy = true;
    try {
      return await run();
    } finally {
      this.#isBusy = false;
    }
  }

  /**
   * The user answers and Signal writes for a long time, and meanwhile the plugin could
   * put a link in the place of its directory. So the backup is made where the plugin
   * can only read, and moved in one step. The sum for the statement is made before that,
   * by reading the files again. `parts` says how often `write` has already read or
   * written them: each time is the same part of the progress.
   */
  async write(
    pluginId: string,
    directory: string,
    {
      parts,
      report,
      write,
    }: {
      parts: number;
      report: Report;
      write: (directory: string, report: Report) => Promise<WrittenBackup>;
    }
  ): Promise<JsonValue> {
    const { stateDir, exchangeDir } = this.#getDirectories(pluginId);
    await requireEmpty(await getRealPath(stateDir, directory));
    this.#unsigned.delete(pluginId);
    const temporary = await mkdtemp(join(exchangeDir, 'export-'));
    let size = 0;
    try {
      const backup = await write(temporary, ({ total, ...rest }) => {
        size = total == null ? size : total / parts;
        report(total == null ? rest : { ...rest, total: size * (parts + 1) });
      });
      const contentsSha256 = await hashContents(
        temporary,
        throttle((done: number, total: number) => {
          report({
            done: Math.floor(size * (parts + done / total)),
            total: size * (parts + 1),
          });
        }, PROGRESS_INTERVAL)
      );
      // Fails if it is no longer an empty directory.
      await rename(temporary, await getRealPath(stateDir, directory));
      const { account, snapshot, sign } = backup;
      this.#unsigned.set(pluginId, { account, snapshot, contentsSha256, sign });
      return {
        snapshot_directory: join(directory, snapshot),
        backup_key: backup.backupKey,
        account,
        ...backup.details,
      };
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }

  /** One signature for each export. The question before the export has told the user. */
  async sign(pluginId: string, params: JsonValue): Promise<JsonValue> {
    const statement = (params as { statement?: unknown } | null)?.statement;
    if (typeof statement !== 'string') {
      throw new RpcError(ERR_INVALID_PARAMS, 'statement: not a text');
    }
    const backup = this.#unsigned.get(pluginId);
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
    this.#unsigned.delete(pluginId);
    return backup.sign(statement);
  }
}
