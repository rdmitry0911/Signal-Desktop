// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// The thread in which a JavaScript plugin runs. A worker of the main process has
// no Electron API: no Keychain, no windows, no permissions of the app. What is
// left of it is removed here, before the plugin is loaded. The plugin sees the
// same `process.parentPort` as in a utility process of Electron.

import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import inspector from 'node:inspector';
import inspectorPromises from 'node:inspector/promises';
import nodeModule, { syncBuiltinESMExports } from 'node:module';
import { pathToFileURL } from 'node:url';
import workerThreads from 'node:worker_threads';

const { parentPort: host, workerData } = workerThreads;
if (host == null) {
  throw new Error('not a worker');
}
const { entry } = workerData as { entry: string };

// Bindings of Electron and native libraries.
for (const name of ['_linkedBinding', 'binding', 'dlopen']) {
  Object.defineProperty(process, name, { value: undefined });
}
// SQLite would load a native library as an extension.
// (Without an import, because the types do not know this module.)
const sqlite: object = nodeModule.createRequire(__filename)('node:sqlite');
Object.assign(sqlite, { DatabaseSync: undefined });
// Threads that would have both again: a worker, and the one for module hooks.
Object.assign(workerThreads, { Worker: undefined });
Object.assign(nodeModule, { register: undefined });
// The debugger runs code in the main thread, which has the API of Electron. A
// process that the plugin starts could stay when this one ends.
for (const all of [inspector, inspectorPromises, childProcess]) {
  for (const name of Object.keys(all)) {
    Object.assign(all, { [name]: undefined });
  }
}
syncBuiltinESMExports();

const port = {
  on(event: string, listener: (event: { data: unknown }) => void): void {
    host.on(event, data => listener({ data }));
  },
  start(): void {
    host.ref();
  },
  postMessage(message: unknown): void {
    host.postMessage(message);
  },
};
const parentPort = new EventEmitter();
Object.defineProperty(process, 'parentPort', { value: parentPort });

async function run(): Promise<void> {
  await import(pathToFileURL(entry).href);
  parentPort.emit('message', { data: { init: {} }, ports: [port] });
}
// An error ends the worker, and with it the process.

run().catch(error => {
  setImmediate(() => {
    throw error;
  });
});
