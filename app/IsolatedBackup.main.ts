// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Writes a backup of a copied profile with Signal's own code, or reads one into a
// database of its own, in a process that has no network; see IsolatedBackupMode.main.ts.
// Nothing of it is used without the sandbox, or if it did not hold.

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer, connect, type AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import config from 'config';
import { app } from 'electron';

import { createLogger } from '../ts/logging/log.std.ts';
import {
  isolatedBackupMessageSchema,
  type BackupAccount,
  type IsolatedBackupJob,
  type IsolatedBackupMessage,
} from '../ts/types/IsolatedBackup.std.ts';
import { redactAll } from '../ts/util/privacy.node.ts';
import { getAppPaths } from './PluginHost.main.ts';
import { getIsolatedAppCommand } from './PluginSandbox.node.ts';
import { ERR_INTERNAL, RpcError } from './SPPDispatcher.main.ts';

const log = createLogger('IsolatedBackup');

export const PROFILE = 'profile';
export const BACKUP = 'backup';

const MAX_OUTPUT_LENGTH = 4000;
const MAX_SKIPPED = 10;
/** As in export.preload.ts */
const SKIPPED_MESSAGE = 'skipping a broken message';

const FAILED = {
  export: 'Rinq could not write the backup',
  import: 'Rinq could not read the messages of the backup',
} as const;

type IsolatedOptions = Readonly<{
  /** Opens the database of the profile. */
  key: string;
  /**
   * A real path. Has the profile in PROFILE, and gets a backup in BACKUP. Files can only
   * be moved within one directory that the sandbox shows.
   */
  directory: string;
  onProgress: (done: number, total: number) => void;
  signal: AbortSignal;
}>;

export type IsolatedBackup = Readonly<{
  snapshotDir: string;
  messages: number;
}>;

/** Something on this computer that a process without network must not reach. */
async function listen(): Promise<{
  port: number;
  getConnections: () => number;
  close: () => void;
}> {
  let connections = 0;
  const server = createServer(socket => {
    connections += 1;
    socket.destroy();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  // Without this, an address that nobody can reach would pass for a sandbox.
  const accepted = once(server, 'connection');
  const control = connect({ host: '127.0.0.1', port });
  control.on('error', () => undefined);
  await accepted;
  control.destroy();
  return {
    port,
    getConnections: () => connections - 1,
    close: () => server.close(),
  };
}

/** Why some messages are not in the backup. The files of that process do not stay. */
async function logSkippedMessages(profile: string): Promise<void> {
  const lines = await readFile(join(profile, 'logs', 'app.log'), 'utf8').then(
    text => text.split('\n').filter(it => it.includes(SKIPPED_MESSAGE)),
    () => []
  );
  if (lines.length > 0) {
    const some = lines.slice(0, MAX_SKIPPED).map(line => {
      return line.slice(0, MAX_OUTPUT_LENGTH / MAX_SKIPPED);
    });
    log.warn(`${lines.length} left out`, redactAll(some.join('\n')));
  }
}

async function runIsolated(
  { directory, onProgress, signal }: IsolatedOptions,
  job: IsolatedBackupJob,
  readablePaths: ReadonlyArray<string>
): Promise<IsolatedBackupMessage> {
  const profile = join(directory, PROFILE);
  const { file, args, env, cwd } = getIsolatedAppCommand({
    program: process.execPath,
    args: [
      ...(app.isPackaged ? [] : [app.getAppPath()]),
      // Chromium cannot make its own sandbox inside of another one.
      '--no-sandbox',
      '--disable-gpu',
      `--user-data-dir=${profile}`,
      '--isolated-backup',
    ],
    appPaths: await getAppPaths(),
    directory,
    readablePaths,
    timeZone: new Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
  const throwIfCanceled = () => {
    if (signal.aborted) {
      throw new RpcError(ERR_INTERNAL, 'canceled');
    }
  };
  throwIfCanceled();
  const child = spawn(file, args, { env, cwd, stdio: 'pipe' });
  const kill = () => child.kill('SIGKILL');
  signal.addEventListener('abort', kill);
  let output = '';
  child.stderr.on('data', data => {
    output = (output + String(data)).slice(-MAX_OUTPUT_LENGTH);
  });
  child.stdin.on('error', () => undefined); // It has ended; `close` follows.

  let isIsolated = false;
  let result: IsolatedBackupMessage | undefined;
  createInterface({ input: child.stdout }).on('line', line => {
    let message: IsolatedBackupMessage;
    try {
      message = isolatedBackupMessageSchema.parse(JSON.parse(line));
    } catch {
      return;
    }
    if (message.type === 'isolated') {
      isIsolated = true;
    } else if (message.type === 'progress') {
      onProgress(message.done, message.total);
    } else {
      result = message;
    }
  });
  child.stdin.write(`${JSON.stringify(job)}\n`);
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', resolve);
    });
    throwIfCanceled();
    if (code === 0 && isIsolated && result) {
      await logSkippedMessages(profile);
      return result;
    }
    log.warn(
      `ended with ${code}`,
      redactAll(result?.type === 'failed' ? result.error : output)
    );
    throw new RpcError(ERR_INTERNAL, FAILED[job.type]);
  } finally {
    signal.removeEventListener('abort', kill);
  }
}

async function runWithListener(
  options: IsolatedOptions,
  getJob: (port: number) => IsolatedBackupJob,
  readablePaths: ReadonlyArray<string> = []
): Promise<IsolatedBackupMessage> {
  const listener = await listen();
  try {
    const job = getJob(listener.port);
    const result = await runIsolated(options, job, readablePaths);
    if (listener.getConnections() > 0) {
      throw new RpcError(ERR_INTERNAL, FAILED[job.type]);
    }
    return result;
  } finally {
    listener.close();
  }
}

export async function writeIsolatedBackup(
  options: IsolatedOptions
): Promise<IsolatedBackup> {
  const { key, directory } = options;
  const result = await runWithListener(options, port => ({
    type: 'export',
    key,
    cdn0Url: config.get<string>('cdn.0'),
    port,
    directory: join(directory, BACKUP),
  }));
  if (result.type !== 'done') {
    throw new RpcError(ERR_INTERNAL, FAILED.export);
  }
  return result;
}

/** Makes a profile with the messages of the backup in PROFILE. */
export async function readIsolatedBackup(
  options: IsolatedOptions &
    Readonly<{ snapshotDir: string; account: BackupAccount }>
): Promise<void> {
  const { key, snapshotDir, account } = options;
  await runWithListener(
    options,
    port => ({
      type: 'import',
      key,
      cdn0Url: config.get<string>('cdn.0'),
      port,
      snapshotDir,
      account,
    }),
    // Its files are beside it.
    [dirname(snapshotDir)]
  );
}
