// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// The way for the messages of the official Signal Desktop on this computer to a plugin,
// as a backup of its account. This app may be linked to another account, or to none.
//
//   signal/openDesktopHistory { directory, for_import? }
//       -> as signal/exportLocalBackup, and { not_included }
//     Signal's own code writes the backup from a copy, in a process without network;
//     see IsolatedBackup.main.ts. `not_included` counts the messages that no backup of
//     Signal takes: { stories, disappearing, other }, and the pictures that it takes out
//     of messages that can be viewed once: { view_once_pictures }. With `for_import` this
//     app will import it while it links, so the user is also asked about messages in the
//     way.
//     `{ cancel: true }` ends the work; then the call fails.
//   signal/signBackupStatement signs afterwards with the key of the account in the copy.
//   plugin/onHostProgress says meanwhile who has to answer, or how much is done.
//
// The user confirms every backup. Signal Desktop must not run meanwhile, its own files
// are only read, and its database is never opened, only the copy.

import { constants, type BigIntStats } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { PrivateKey } from '@signalapp/libsignal-client';
import { z } from 'zod';

import { createLogger } from '../ts/logging/log.std.js';
import {
  STATEMENT_PREFIX,
  type PluginHostProgress,
  type PluginWindowRequest,
  type PluginWindowResult,
} from '../ts/types/PluginSurface.std.js';
import {
  prepareHistoryDatabase,
  type HistoryDatabase,
} from './historyDatabase.main.js';
import { BACKUP, PROFILE } from './IsolatedBackup.main.js';
import type { writeIsolatedBackup } from './IsolatedBackup.main.js';
import type { PluginAccount } from './PluginAccount.main.js';
import type { PluginDialogs } from './PluginDialogs.main.js';
import { requireSpace, withoutPaths } from './pluginFileHandlers.main.js';
import {
  getDirectoryParam,
  type PluginExports,
  type WrittenBackup,
} from './pluginExports.main.js';
import type { PluginDirectories } from './PluginState.node.js';
import {
  ERR_INTERNAL,
  ERR_INVALID_PARAMS,
  RpcError,
  type SignalHandlerMap,
} from './SPPDispatcher.main.js';

const log = createLogger('pluginHistoryHandlers');

const METHOD = 'signal/openDesktopHistory';
const KEY_PATTERN = /^[0-9a-f]{64}$/i;
const ATTACHMENTS = 'attachments.noindex';
const DATABASE = join('sql', 'db.sqlite');
// Beside the database only while Signal Desktop runs, or after a crash.
const DATABASE_LOG = `${DATABASE}-wal`;
const PROGRESS_INTERVAL_MS = 200;

const paramsSchema = z.object({
  directory: z.string(),
  for_import: z.boolean().optional(),
});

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

function throwIfCanceled(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new RpcError(ERR_INTERNAL, 'canceled');
  }
}

const toBase64url = (data: Uint8Array) =>
  Buffer.from(data).toString('base64url');

function signFor({ identityKey }: HistoryDatabase, statement: string) {
  const signature = PrivateKey.deserialize(identityKey.privateKey).sign(
    Buffer.from(STATEMENT_PREFIX + statement)
  );
  return { signature: toBase64url(signature) };
}

export function createHistoryHandlers({
  account,
  dialogs,
  exports,
  askWindow,
  decryptKey,
  findProfile,
  getDirectories,
  getName,
  onCopied,
  sendProgress,
  writeBackup,
}: Readonly<{
  account: PluginAccount;
  dialogs: PluginDialogs;
  exports: PluginExports;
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
  writeBackup: typeof writeIsolatedBackup;
}>): SignalHandlerMap {
  const running = new Map<string, AbortController>();

  async function copyProfile(
    source: string,
    target: string,
    files: ReadonlyArray<FileToCopy>,
    signal: AbortSignal,
    onCopy: (done: number) => void
  ): Promise<void> {
    const total = getSize(files);
    const version = await getVersion(source);
    let done = 0;
    let reportedAt = -Infinity;
    await copyFiles(files, source, target, copied => {
      throwIfCanceled(signal);
      done += copied;
      const now = performance.now();
      if (done === total || now - reportedAt >= PROGRESS_INTERVAL_MS) {
        reportedAt = now;
        onCopy(done);
      }
    });
    await requireStopped(source);
    if ((await getVersion(source)) !== version) {
      throw new RpcError(
        ERR_INTERNAL,
        'Signal Desktop was started meanwhile. Quit it, then try again.'
      );
    }
  }

  /** Copies, and lets the other process write. Both are the same part of the progress. */
  async function write(
    pluginId: string,
    source: string,
    key: string,
    directory: string,
    report: (progress: PluginHostProgress) => void,
    signal: AbortSignal
  ): Promise<WrittenBackup> {
    const { exchangeDir } = getDirectories(pluginId);
    const files = await listFiles(source);
    const size = getSize(files);
    // Where the file system cannot share the data, the files are there twice for a time.
    await requireSpace(exchangeDir, size * 2);
    const work = await mkdtemp(join(await realpath(exchangeDir), 'history-'));
    try {
      const profile = join(work, PROFILE);
      await copyProfile(source, profile, files, signal, done =>
        report({ done, total: size * 2 })
      );
      onCopied(pluginId, METHOD, size);
      const database = prepareHistoryDatabase(join(profile, DATABASE), key);
      throwIfCanceled(signal);
      const backup = await writeBackup({
        key,
        directory: work,
        signal,
        onProgress: (done, total) =>
          report({
            done: Math.floor(size * (1 + done / total)),
            total: size * 2,
          }),
      });
      // It is an empty directory, so this replaces it.
      await rename(join(work, BACKUP), directory);
      getDirectories(pluginId); // It may have stopped, and nobody would clean up.
      const { messages, stories, shortLived, viewOnce } = database;
      const other = messages - backup.messages - stories - shortLived;
      return {
        snapshot: basename(backup.snapshotDir),
        backupKey: database.accountEntropyPool,
        account: {
          aci: database.aci,
          identity_key: toBase64url(database.identityKey.publicKey),
        },
        sign: async statement => signFor(database, statement),
        details: {
          not_included: {
            stories,
            disappearing: shortLived,
            view_once_pictures: viewOnce,
            other: Math.max(other, 0),
          },
        },
      };
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  async function open(
    pluginId: string,
    {
      directory,
      for_import: isForImport = false,
    }: z.infer<typeof paramsSchema>,
    signal: AbortSignal
  ) {
    const source = await findProfile();
    if (source == null) {
      throw new RpcError(
        ERR_INTERNAL,
        'There is no Signal Desktop with messages on this computer.'
      );
    }
    await requireStopped(source);
    const report = (progress: PluginHostProgress) =>
      sendProgress(pluginId, METHOD, progress);
    report({ waiting_for: 'user' });
    const answer = await askWindow({
      type: 'history',
      pluginName: getName(pluginId),
      isForImport,
    });
    if (!answer.ok) {
      throw new RpcError(ERR_INTERNAL, answer.error);
    }
    const { agreedToReplace } = answer.value;
    if (typeof agreedToReplace === 'number') {
      dialogs.noteAgreedToReplace(pluginId, agreedToReplace);
    }
    const key = await getKey(source, (...args) => {
      report({ waiting_for: 'system' });
      return decryptKey(...args);
    });
    report({});
    return exports.write(pluginId, directory, {
      parts: 2,
      report,
      write: (temporary, reportPart) =>
        write(pluginId, source, key, temporary, reportPart, signal),
    });
  }

  return {
    [METHOD]: async (pluginId, params) => {
      if ((params as { cancel?: unknown }).cancel === true) {
        running.get(pluginId)?.abort();
        return {};
      }
      getDirectoryParam(params);
      const parsed = paramsSchema.safeParse(params);
      if (!parsed.success) {
        throw new RpcError(ERR_INVALID_PARAMS, 'for_import: not valid');
      }
      if (parsed.data.for_import) {
        account.requireNotLinked();
      }
      const controller = new AbortController();
      return dialogs.open(pluginId, () =>
        exports.exclusive(async () => {
          running.set(pluginId, controller);
          try {
            return await withoutPaths(() =>
              open(pluginId, parsed.data, controller.signal)
            );
          } finally {
            running.delete(pluginId);
          }
        })
      );
    },
  };
}
