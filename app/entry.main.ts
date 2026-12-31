// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// The first file of the main process. A plugin written in JavaScript runs in this
// same program, but in a process of its own that must not load the app at all: no
// user data directory, no lock, no window. See PluginHostMode.main.ts. The same is
// true for HistoryKeyMode.main.ts and IsolatedBackupMode.main.ts.
//
// Therefore each of them is a bundle of its own (see rolldown.config.ts), and only
// the wanted one is read.

/* oxlint-disable node/global-require */

const isApp = !['--plugin-host', '--history-key', '--isolated-backup'].some(
  mode => process.argv.includes(mode)
);
if (!isApp) {
  // Electron would show a dialog and wait. Nobody sees these processes.
  process.on('uncaughtException', error => {
    process.stderr.write(`${error.stack}\n`);
    process.exit(1);
  });
}

if (process.argv.includes('--plugin-host')) {
  require('./plugin-host-mode.js');
} else if (process.argv.includes('--history-key')) {
  require('./history-key-mode.js');
} else if (process.argv.includes('--isolated-backup')) {
  require('./isolated-backup-mode.js');
} else {
  require('./app.js');
}
