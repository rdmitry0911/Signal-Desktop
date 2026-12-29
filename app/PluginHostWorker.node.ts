// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// The thread in which a JavaScript plugin runs. A worker of the main process has
// no Electron API: no Keychain, no windows, no permissions of the app. What is
// left of it is removed here, before the plugin is loaded. The plugin sees the
// same `process.parentPort` as in a utility process of Electron.

import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { pathToFileURL } from 'node:url';
import workerThreads from 'node:worker_threads';

const { parentPort: host, workerData } = workerThreads;
if (host == null) {
  throw new Error('not a worker');
}
const { entry } = workerData as { entry: string };

// Bindings of Electron, native libraries, and a worker that would have both again.
for (const name of ['_linkedBinding', 'binding', 'dlopen']) {
  Object.defineProperty(process, name, { value: undefined });
}
Object.assign(workerThreads, { Worker: undefined });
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
