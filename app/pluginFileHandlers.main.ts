// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// The only way for files into and out of a sandboxed plugin. The user picks the
// file in a dialog of the system, and the host copies it, so the plugin learns
// neither its place nor anything else in that directory.
//
//   signal/openFile { extensions? } -> { file, name, size } | { file: null }
//     `file` is the name of the copy in SPP_PLUGIN_FILES_DIR, chosen by the host;
//     `name` is what the user knows it by, only to be shown. The copy goes away
//     with `signal/openFile { done: file }` -> { file: null }, or when the plugin
//     stops.
//   signal/saveFile { name } -> { saved }
//     Copies `outgoing/<name>` from the state directory of the plugin.
//
// The plugin runs meanwhile and may swap what it can write. So the host never
// writes where the plugin can, and reads only from a file that it has opened and
// then checked.

import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import {
  lstat,
  open,
  realpath,
  rename,
  rm,
  statfs,
  type FileHandle,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { createLogger } from '../ts/logging/log.std.ts';
import type { PluginDialogs } from './PluginDialogs.main.ts';
import type { PluginDirectories } from './PluginState.node.ts';
import {
  ERR_INTERNAL,
  ERR_INVALID_PARAMS,
  RpcError,
  type JsonValue,
  type SignalHandlerMap,
} from './SPPDispatcher.main.ts';

const log = createLogger('pluginFileHandlers');

const COPY_CHUNK_SIZE = 1024 * 1024;
const FREE_SPACE_MARGIN = 100 * 1024 * 1024;
const MAX_NAME_LENGTH = 200;
const EXTENSION_PATTERN = /^[a-z0-9]{1,16}(\.[a-z0-9]{1,16})?$/;
const COPY_PATTERN = /^[0-9a-f]{32}(\.[a-z0-9.]{1,33})?$/;

export type FileDialogs = Readonly<{
  /** Return the path that the user chose, or null. */
  chooseFile: (
    pluginName: string,
    extensions: ReadonlyArray<string>
  ) => Promise<string | null>;
  chooseTarget: (pluginName: string, name: string) => Promise<string | null>;
}>;

export async function requireSpace(
  directory: string,
  size: number
): Promise<void> {
  const { bavail, bsize } = await statfs(directory);
  if (bavail * bsize < size + FREE_SPACE_MARGIN) {
    throw new RpcError(ERR_INTERNAL, 'there is not enough free space');
  }
}

/** All or nothing: `target` appears when the copy is complete and on the disk. */
async function copy(
  source: FileHandle,
  size: number,
  target: string
): Promise<void> {
  const temporary = join(
    dirname(target),
    `.${randomBytes(8).toString('hex')}.part`
  );
  const output = await open(temporary, 'wx', 0o600);
  try {
    const buffer = Buffer.allocUnsafe(COPY_CHUNK_SIZE);
    let position = 0;
    while (position < size) {
      // Not more than was checked, also if the file grows.
      const length = Math.min(buffer.length, size - position);
      // eslint-disable-next-line no-await-in-loop
      const { bytesRead } = await source.read(buffer, 0, length, position);
      if (bytesRead === 0) {
        throw new RpcError(ERR_INTERNAL, 'the file changed during the copy');
      }
      // Goes on after a partial write.
      // eslint-disable-next-line no-await-in-loop
      await output.writeFile(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    await output.sync();
    await output.close();
    await rename(temporary, target);
  } catch (error) {
    await output.close().catch(() => undefined);
    await rm(temporary, { force: true });
    throw error;
  }
}

/** Opens exactly this file: no links on the way, and no second name for it. */
async function openOutgoing(
  stateDir: string,
  name: string
): Promise<{ file: FileHandle; size: number }> {
  const path = join(await realpath(stateDir), 'outgoing', name);
  let file: FileHandle;
  try {
    file = await open(
      path,
      // eslint-disable-next-line no-bitwise
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
  } catch {
    throw new RpcError(ERR_INVALID_PARAMS, 'name: no such file');
  }
  try {
    const stats = await file.stat();
    const expected = await lstat(path);
    if (
      !stats.isFile() ||
      stats.nlink !== 1 ||
      (await realpath(path)) !== path ||
      stats.dev !== expected.dev ||
      stats.ino !== expected.ino
    ) {
      throw new RpcError(ERR_INVALID_PARAMS, 'name: not a file of the plugin');
    }
    return { file, size: stats.size };
  } catch (error) {
    await file.close();
    throw error;
  }
}

/** An error of the file system names the path, which the plugin must not learn. */
export async function withoutPaths<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof RpcError) {
      throw error;
    }
    log.warn(`copy: ${(error as NodeJS.ErrnoException).code ?? 'failed'}`);
    throw new RpcError(ERR_INTERNAL, 'the file could not be copied');
  }
}

export function createFileHandlers({
  dialogs,
  fileDialogs,
  getName,
  getDirectories,
  onCopied,
}: Readonly<{
  dialogs: PluginDialogs;
  fileDialogs: FileDialogs;
  getName: (pluginId: string) => string;
  getDirectories: (pluginId: string) => PluginDirectories;
  /** For the audit log: no path and no name. */
  onCopied: (pluginId: string, method: string, size: number) => void;
}>): SignalHandlerMap {
  return {
    'signal/openFile': async (pluginId, params) => {
      const { extensions = [], done } = params as Record<string, unknown>;
      const { exchangeDir } = getDirectories(pluginId);
      if (done !== undefined) {
        if (typeof done !== 'string' || !COPY_PATTERN.test(done)) {
          throw new RpcError(ERR_INVALID_PARAMS, 'done: unknown file');
        }
        await rm(join(exchangeDir, done), { force: true });
        return { file: null };
      }
      if (
        !Array.isArray(extensions) ||
        extensions.length > 20 ||
        !extensions.every(it => EXTENSION_PATTERN.test(String(it)))
      ) {
        throw new RpcError(ERR_INVALID_PARAMS, 'extensions: invalid');
      }
      const show = async (): Promise<JsonValue> => {
        const path = await fileDialogs.chooseFile(
          getName(pluginId),
          extensions
        );
        if (path == null) {
          return { file: null };
        }
        const source = await open(path, 'r');
        try {
          const stats = await source.stat();
          if (!stats.isFile()) {
            throw new RpcError(ERR_INTERNAL, 'this is not a file');
          }
          const { size } = stats;
          await requireSpace(exchangeDir, size);
          const name = basename(path);
          const extension = extensions
            .filter(it => name.toLowerCase().endsWith(`.${it}`))
            .sort((a, b) => b.length - a.length)[0];
          const file = `${randomBytes(16).toString('hex')}${
            extension ? `.${extension}` : ''
          }`;
          await copy(source, size, join(exchangeDir, file));
          onCopied(pluginId, 'signal/openFile', size);
          return {
            file,
            name: name
              .replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ')
              .slice(0, MAX_NAME_LENGTH),
            size,
          };
        } finally {
          await source.close();
        }
      };
      return dialogs.open(pluginId, () => withoutPaths(show));
    },

    'signal/saveFile': async (pluginId, params) => {
      const { name } = params as Record<string, unknown>;
      if (
        typeof name !== 'string' ||
        name.length > MAX_NAME_LENGTH ||
        !/^[A-Za-z0-9_][A-Za-z0-9 ._-]*$/.test(name)
      ) {
        throw new RpcError(ERR_INVALID_PARAMS, 'name: invalid');
      }
      const { stateDir } = getDirectories(pluginId);
      const show = async (): Promise<JsonValue> => {
        // Open before the dialog: what the user saves is what was there then.
        const { file, size } = await openOutgoing(stateDir, name);
        try {
          const target = await fileDialogs.chooseTarget(
            getName(pluginId),
            name
          );
          if (target == null) {
            return { saved: false };
          }
          await requireSpace(dirname(target), size);
          await copy(file, size, target);
          onCopied(pluginId, 'signal/saveFile', size);
          return { saved: true };
        } finally {
          await file.close();
        }
      };
      return dialogs.open(pluginId, () => withoutPaths(show));
    },
  };
}
