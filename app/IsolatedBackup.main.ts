// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Writes a backup of a copied profile with Signal's own code, in a process of its own
// that has no network; see IsolatedBackupMode.main.ts. There is no backup without the
// sandbox, and none if it did not hold.

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, connect, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { app } from 'electron';

import { createLogger } from '../ts/logging/log.std.js';
import {
  isolatedBackupMessageSchema,
  type IsolatedBackupJob,
  type IsolatedBackupMessage,
} from '../ts/types/IsolatedBackup.std.js';
import { redactAll } from '../ts/util/privacy.node.js';
import { getAppPaths } from './PluginHost.main.js';
import { getIsolatedAppCommand } from './PluginSandbox.node.js';
import { ERR_INTERNAL, RpcError } from './SPPDispatcher.main.js';

const log = createLogger('IsolatedBackup');

export const PROFILE = 'profile';
export const BACKUP = 'backup';

const MAX_OUTPUT_LENGTH = 4000;

export type IsolatedBackupOptions = Readonly<{
  /** Opens the database of the copy. */
  key: string;
  /**
   * A real path. Has the copied profile in PROFILE, and gets the backup in BACKUP. Files
   * can only be moved within one directory that the sandbox shows.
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

async function runIsolated(
  { key, directory, onProgress, signal }: IsolatedBackupOptions,
  port: number
): Promise<IsolatedBackup> {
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
  const job: IsolatedBackupJob = {
    key,
    directory: join(directory, BACKUP),
    port,
  };
  child.stdin.write(`${JSON.stringify(job)}\n`);
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', resolve);
    });
    throwIfCanceled();
    if (code === 0 && isIsolated && result?.type === 'done') {
      return result;
    }
    log.warn(
      `ended with ${code}`,
      redactAll(result?.type === 'failed' ? result.error : output)
    );
    throw new RpcError(ERR_INTERNAL, 'Rinq could not write the backup');
  } finally {
    signal.removeEventListener('abort', kill);
  }
}

export async function writeIsolatedBackup(
  options: IsolatedBackupOptions
): Promise<IsolatedBackup> {
  const listener = await listen();
  try {
    const backup = await runIsolated(options, listener.port);
    if (listener.getConnections() > 0) {
      throw new RpcError(ERR_INTERNAL, 'Rinq could not write the backup');
    }
    return backup;
  } finally {
    listener.close();
  }
}
