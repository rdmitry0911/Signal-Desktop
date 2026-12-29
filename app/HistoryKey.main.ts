// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Gets the database key of the official Signal Desktop out of the store of the
// system, for `signal/openDesktopHistory`. The store knows it under the name of
// that app, and a process has only one name. So this program is started once more, as
// a process that does nothing else; see HistoryKeyMode.main.ts.

import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { app } from 'electron';

const MAX_ANSWER_LENGTH = 1024;

/**
 * Asking for an entry that does not exist would make one, which Signal Desktop could
 * not use later.
 */
async function requireKeychainEntry(): Promise<void> {
  try {
    // Without `-w` it shows only the attributes, and the user is not asked.
    await promisify(execFile)('/usr/bin/security', [
      'find-generic-password',
      ...['-s', 'Signal Safe Storage'],
      ...['-a', 'Signal Key'],
    ]);
  } catch {
    throw new Error('the Keychain has no entry of Signal Desktop');
  }
}

/** On macOS the system asks the user, and there is no limit for the answer. */
export async function decryptHistoryKey(
  encryptedKey: string,
  backend: string | null
): Promise<string> {
  if (process.platform === 'darwin') {
    await requireKeychainEntry();
  }
  const directory = await mkdtemp(join(tmpdir(), 'history-key-'));
  try {
    return await new Promise<string>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          ...(app.isPackaged ? [] : [app.getAppPath()]),
          '--disable-gpu',
          // `gnome_libsecret` in the settings, `gnome-libsecret` for Chromium.
          ...(backend ? [`--password-store=${backend.replace('_', '-')}`] : []),
          '--history-key',
          directory,
        ],
        { stdio: ['pipe', 'pipe', 'ignore'] }
      );
      let answer = '';
      child.stdout.on('data', data => {
        answer = (answer + String(data)).slice(0, MAX_ANSWER_LENGTH);
      });
      child.on('error', reject);
      child.stdin.on('error', reject);
      child.on('close', code => {
        if (code === 0) {
          resolve(answer);
        } else {
          reject(new Error(`the helper ended with ${code}`));
        }
      });
      child.stdin.end(encryptedKey);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
