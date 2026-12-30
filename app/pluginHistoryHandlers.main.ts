// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// The way for the messages of the official Signal Desktop on this computer to a
// plugin that can import them.
//
//   signal/openDesktopHistory {} -> { directory, key, size } | { directory: null }
//     `directory` is the name of a copy in SPP_PLUGIN_FILES_DIR, chosen by the host:
//     `sql/db.sqlite`, a SQLCipher database that `key` opens (64 hex digits), and the
//     encrypted files in `attachments.noindex`. Null when the user has said no.
//     The copy goes away with `{ done: directory }` -> { directory: null }, or when
//     the plugin stops. `{ cancel: true }` ends the copying; then the call fails.
//   plugin/onHostProgress says meanwhile who has to answer, or how much is copied.
//
// The user confirms every copy. Signal Desktop must not run meanwhile, its own files
// are only read, and its database is never opened, only the copy.

import { randomBytes } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  rm,
  stat,
} from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import SQL from '@signalapp/sqlcipher';

import { createLogger } from '../ts/logging/log.std.js';
import type {
  PluginHostProgress,
  PluginWindowRequest,
  PluginWindowResult,
} from '../ts/types/PluginSurface.std.js';
import type { PluginAccount } from './PluginAccount.main.js';
import type { PluginDialogs } from './PluginDialogs.main.js';
import { requireSpace, withoutPaths } from './pluginFileHandlers.main.js';
import type { PluginDirectories } from './PluginState.node.js';
import {
  ERR_INTERNAL,
  ERR_INVALID_PARAMS,
  RpcError,
  type JsonValue,
  type SignalHandlerMap,
} from './SPPDispatcher.main.js';

const log = createLogger('pluginHistoryHandlers');

const METHOD = 'signal/openDesktopHistory';
const COPY_PATTERN = /^[0-9a-f]{32}$/;
const KEY_PATTERN = /^[0-9a-f]{64}$/i;
const ATTACHMENTS = 'attachments.noindex';
const DATABASE = join('sql', 'db.sqlite');
// Beside the database only while Signal Desktop runs, or after a crash.
const DATABASE_LOG = `${DATABASE}-wal`;
const PROGRESS_INTERVAL_MS = 200;

/** Asks the system for the key of Signal Desktop; see HistoryKey.main.ts. */
export type DecryptKey = (
  encryptedKey: string,
  backend: string | null
) => Promise<string>;

/** Where Signal Desktop keeps its files, or null. */
export async function findSignalDesktop(
  appData: string
): Promise<string | null> {
  const names = {
    darwin: ['Signal'],
    linux: ['Signal', 'Signal AppImage'],
  } as Partial<Record<NodeJS.Platform, Array<string>>>;
  for (const name of names[process.platform] ?? []) {
    const directory = join(appData, name);
    // eslint-disable-next-line no-await-in-loop
    const stats = await stat(join(directory, DATABASE)).catch(() => null);
    if (stats?.isFile()) {
      return directory;
    }
  }
  return null;
}

/**
 * The lock of Chromium is a link to `<host>-<process id>`. It stays there after a
 * crash.
 */
async function isRunning(directory: string): Promise<boolean> {
  const lock = await readlink(join(directory, 'SingletonLock')).catch(() => '');
  const pid = Number(/-(\d+)$/.exec(lock)?.[1]);
  if (!pid) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function requireStopped(directory: string): Promise<void> {
  if (await isRunning(directory)) {
    throw new RpcError(
      ERR_INTERNAL,
      'Signal Desktop is running. Quit it, then try again.'
    );
  }
}

async function getKey(
  directory: string,
  decryptKey: DecryptKey
): Promise<string> {
  let config: Record<string, unknown>;
  try {
    config = JSON.parse(await readFile(join(directory, 'config.json'), 'utf8'));
  } catch {
    throw new RpcError(ERR_INTERNAL, 'the settings of Signal are not readable');
  }
  const { key, encryptedKey, safeStorageBackend } = config;
  if (typeof key === 'string' && KEY_PATTERN.test(key)) {
    return key;
  }
  if (typeof encryptedKey !== 'string' || !/^[0-9a-f]+$/i.test(encryptedKey)) {
    throw new RpcError(ERR_INTERNAL, 'Signal Desktop has no key here');
  }
  const decrypted = await decryptKey(
    encryptedKey,
    typeof safeStorageBackend === 'string' ? safeStorageBackend : null
  ).catch(error => {
    log.warn(`no key: ${String(error)}`);
    return '';
  });
  if (!KEY_PATTERN.test(decrypted)) {
    throw new RpcError(
      ERR_INTERNAL,
      'The system did not give the key of Signal Desktop. Try again and allow it.'
    );
  }
  return decrypted;
}

const getStats = (path: string): Promise<BigIntStats | null> =>
  lstat(path, { bigint: true }).catch(() => null);

type FileToCopy = Readonly<{ path: string; size: number }>;

/**
 * What the copy consists of. Signal makes no links there. One of somebody else could
 * lead anywhere.
 */
async function listFiles(source: string): Promise<Array<FileToCopy>> {
  const paths = [DATABASE, DATABASE_LOG];
  const attachments = join(source, ATTACHMENTS);
  if ((await getStats(attachments))?.isDirectory()) {
    const entries = await readdir(attachments, {
      recursive: true,
      withFileTypes: true,
    });
    for (const entry of entries) {
      paths.push(relative(source, join(entry.parentPath, entry.name)));
    }
  }
  const files = [];
  for (const path of paths) {
    // eslint-disable-next-line no-await-in-loop
    const stats = await getStats(join(source, path));
    if (stats?.isFile()) {
      files.push({ path, size: Number(stats.size) });
    }
  }
  return files;
}

const getSize = (files: ReadonlyArray<FileToCopy>) =>
  files.reduce((sum, { size }) => sum + size, 0);

/** Changes when somebody writes to the database. */
async function getVersion(directory: string): Promise<string> {
  const stats = await Promise.all(
    [DATABASE, DATABASE_LOG].map(it => getStats(join(directory, it)))
  );
  return stats.map(it => it && `${it.ino} ${it.size} ${it.mtimeNs}`).join();
}

/** Takes no space on a file system that can share the data of two files. */
async function copyFiles(
  files: ReadonlyArray<FileToCopy>,
  source: string,
  target: string,
  onCopied: (size: number) => void
): Promise<void> {
  const directories = new Set<string>();
  for (const { path, size } of files) {
    const to = join(target, path);
    /* eslint-disable no-await-in-loop */
    if (!directories.has(dirname(to))) {
      await mkdir(dirname(to), { recursive: true, mode: 0o700 });
      directories.add(dirname(to));
    }
    await copyFile(join(source, path), to, constants.COPYFILE_FICLONE);
    /* eslint-enable no-await-in-loop */
    onCopied(size);
  }
}

/** One file that can be opened in a directory where the plugin cannot write. */
function finishDatabase(path: string, key: string): void {
  const db = new SQL(path);
  try {
    db.pragma(`key = "x'${key}'"`);
    // Nobody needs this copy after a crash. To make it safe, the disk would first write
    // all the files that were just copied, and this process would wait for that.
    db.pragma('synchronous = OFF');
    db.pragma('journal_mode = DELETE');
    db.exec('SELECT count(*) FROM sqlite_schema');
  } catch (error) {
    log.warn(`cannot open the copy: ${String(error)}`);
    throw new RpcError(ERR_INTERNAL, 'the messages of Signal do not open');
  } finally {
    db.close();
  }
}

export function createHistoryHandlers({
  account,
  dialogs,
  askWindow,
  decryptKey,
  findProfile,
  getDirectories,
  getName,
  onCopied,
  sendProgress,
}: Readonly<{
  account: PluginAccount;
  dialogs: PluginDialogs;
  askWindow: (request: PluginWindowRequest) => Promise<PluginWindowResult>;
  decryptKey: DecryptKey;
  /** See `findSignalDesktop`. */
  findProfile: () => Promise<string | null>;
  /** Fails when the plugin does not run. */
  getDirectories: (pluginId: string) => PluginDirectories;
  getName: (pluginId: string) => string;
  /** For the audit log. */
  onCopied: (pluginId: string, method: string, size: number) => void;
  sendProgress: (
    pluginId: string,
    method: string,
    progress: PluginHostProgress
  ) => void;
}>): SignalHandlerMap {
  const canceled = new Set<string>();
  const throwIfCanceled = (pluginId: string) => {
    if (canceled.has(pluginId)) {
      throw new RpcError(ERR_INTERNAL, 'canceled');
    }
  };

  async function copyForPlugin(
    pluginId: string,
    source: string,
    key: string
  ): Promise<JsonValue> {
    const { exchangeDir } = getDirectories(pluginId);
    const files = await listFiles(source);
    const total = getSize(files);
    await requireSpace(exchangeDir, total);
    const directory = randomBytes(16).toString('hex');
    const target = join(exchangeDir, directory);
    try {
      const version = await getVersion(source);
      let done = 0;
      let reportedAt = -Infinity;
      await copyFiles(files, source, target, copied => {
        throwIfCanceled(pluginId);
        done += copied;
        const now = performance.now();
        if (done === total || now - reportedAt >= PROGRESS_INTERVAL_MS) {
          reportedAt = now;
          sendProgress(pluginId, METHOD, { done, total });
        }
      });
      await requireStopped(source);
      if ((await getVersion(source)) !== version) {
        throw new RpcError(
          ERR_INTERNAL,
          'Signal Desktop was started meanwhile. Quit it, then try again.'
        );
      }
      finishDatabase(join(target, DATABASE), key);
      const size = getSize(await listFiles(target));
      getDirectories(pluginId); // It may have stopped, and nobody would clean up.
      onCopied(pluginId, METHOD, size);
      return { directory, key, size };
    } catch (error) {
      await rm(target, { recursive: true, force: true });
      throw error;
    }
  }

  async function open(pluginId: string): Promise<JsonValue> {
    const source = await findProfile();
    if (source == null) {
      throw new RpcError(
        ERR_INTERNAL,
        'There is no Signal Desktop with messages on this computer.'
      );
    }
    await requireStopped(source);
    sendProgress(pluginId, METHOD, { waiting_for: 'user' });
    const answer = await askWindow({
      type: 'history',
      pluginName: getName(pluginId),
    });
    if (!answer.ok) {
      throw new RpcError(ERR_INTERNAL, answer.error);
    }
    const { allowed, agreedToReplace } = answer.value;
    if (allowed !== true) {
      return { directory: null };
    }
    if (typeof agreedToReplace === 'number') {
      dialogs.noteAgreedToReplace(pluginId, agreedToReplace);
    }
    const key = await getKey(source, (...args) => {
      sendProgress(pluginId, METHOD, { waiting_for: 'system' });
      return decryptKey(...args);
    });
    sendProgress(pluginId, METHOD, {});
    return copyForPlugin(pluginId, source, key);
  }

  return {
    [METHOD]: async (pluginId, params) => {
      const { cancel, done } = params as Record<string, unknown>;
      if (cancel === true) {
        canceled.add(pluginId);
        return { directory: null };
      }
      if (done !== undefined) {
        if (typeof done !== 'string' || !COPY_PATTERN.test(done)) {
          throw new RpcError(ERR_INVALID_PARAMS, 'done: unknown directory');
        }
        const { exchangeDir } = getDirectories(pluginId);
        await rm(join(exchangeDir, done), { recursive: true, force: true });
        return { directory: null };
      }
      account.requireNotLinked();
      canceled.delete(pluginId);
      return dialogs.open(pluginId, () => withoutPaths(() => open(pluginId)));
    },
  };
}
