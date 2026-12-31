// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// The first file of the main process. A plugin written in JavaScript runs in this
// same program, but in a process of its own that must not load the app at all: no
// user data directory, no lock, no window. See PluginHostMode.main.ts. The same is
// true for HistoryKeyMode.main.ts and IsolatedBackupMode.main.ts.

/* eslint-disable global-require */

if (process.argv.includes('--plugin-host')) {
  require('./PluginHostMode.main.js');
} else if (process.argv.includes('--history-key')) {
  require('./HistoryKeyMode.main.js');
} else if (process.argv.includes('--isolated-backup')) {
  require('./IsolatedBackupMode.main.js');
} else {
  require('./main.main.js');
}
