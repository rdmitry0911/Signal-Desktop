// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// `rinq --history-key <empty directory>`: reads the encrypted database key of the
// official Signal Desktop from stdin and writes the key to stdout. HistoryKey.main.ts
// starts it.
//
// Anybody can start it, but it gives nothing that the system does not give: macOS asks
// the user whether this app may read the entry of Signal Desktop. So the user should
// answer "Allow" and not "Always Allow".

import { text } from 'node:stream/consumers';
import { app, safeStorage } from 'electron';

const directory = process.argv[process.argv.indexOf('--history-key') + 1];
if (!directory) {
  throw new Error('usage: --history-key <directory>');
}
// Before the name: nothing may touch the files of Signal Desktop.
app.setPath('userData', directory);
app.setPath('crashDumps', directory);
// The name of the entry comes from it.
app.setName('Signal');
app.dock?.hide();

async function run(): Promise<void> {
  let exitCode = 1;
  try {
    const encryptedKey = await text(process.stdin);
    await app.whenReady();
    const key = safeStorage.decryptString(Buffer.from(encryptedKey, 'hex'));
    await new Promise<void>(resolve => {
      process.stdout.write(key, () => resolve());
    });
    exitCode = 0;
  } finally {
    // The error is not shown: it could have a part of the key.
    app.exit(exitCode);
  }
}

void run();
