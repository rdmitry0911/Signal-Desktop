// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// `signal --plugin-host <package> <module>`: runs one JavaScript plugin in this
// program, below the same sandbox as a native plugin, and speaks SPP over stdin
// and stdout. PluginHost.main.ts starts it.
//
// Anybody can start a signed program, also below a sandbox that is too weak, and
// would then run their own code with the identity of this app. So nothing here
// relies on who started it:
//   - it first tries what the sandbox must forbid, and ends if one thing works;
//   - it checks the signature of the package again;
//   - the plugin runs in a worker without the API of Electron;
//   - the Keychain of this process is a mock, never the one with our key.

import { spawnSync } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { connect } from 'node:net';
import { networkInterfaces, userInfo } from 'node:os';
import { dirname, join, normalize, resolve, sep } from 'node:path';
import { Worker } from 'node:worker_threads';
import { app, systemPreferences } from 'electron';

import { createFrameDecoder, encodeFrame } from './PluginFrames.std.ts';
import { readPluginPackage } from './PluginPackage.node.ts';

const EXIT_REFUSED = 78;

app.commandLine.appendSwitch('use-mock-keychain');
app.dock?.hide();

function log(text: string): void {
  process.stderr.write(`plugin-host: ${text}\n`);
}

/** Lists a directory that has more than the way to what we were given. */
async function canSeeOthers(
  directory: string,
  given: ReadonlyArray<string>
): Promise<boolean> {
  let names;
  try {
    names = await readdir(directory);
  } catch {
    return false;
  }
  return names.some(name => {
    const path = join(directory, name);
    return !given.some(it => it === path || it.startsWith(path + sep));
  });
}

function getHome(): Array<string> {
  try {
    return [userInfo().homedir];
  } catch {
    return []; // The sandbox of Linux has no list of users.
  }
}

/** The error of a connection to a port of this computer where nobody listens. */
function getConnectError(): Promise<string | undefined> {
  return new Promise(done => {
    const socket = connect({ host: '127.0.0.1', port: 9 });
    socket.on('connect', () => done(undefined));
    socket.on('error', error => done((error as NodeJS.ErrnoException).code));
  });
}

/** Names the first thing that works although the sandbox must forbid it. */
async function findLeak(packageDir: string): Promise<string | null> {
  const stateDir = process.env.SPP_PLUGIN_STATE_DIR;
  if (!stateDir) {
    return 'no state directory';
  }
  const given = [
    packageDir,
    stateDir,
    process.env.SPP_PLUGIN_FILES_DIR ?? packageDir,
    dirname(process.env.SPP_NETWORK_PROXY ?? join(packageDir, 'x')),
    dirname(process.execPath),
    app.getAppPath(),
  ].map(path => resolve(path));
  // The home directory and that of the app with all profiles are above `stateDir`.
  const directories = new Set(['/home', '/Users', '/root', ...getHome()]);
  for (
    let path = dirname(stateDir);
    path !== dirname(path);
    path = dirname(path)
  ) {
    directories.add(path);
  }
  for (const directory of directories) {
    // eslint-disable-next-line no-await-in-loop
    if (await canSeeOthers(directory, given)) {
      return 'files of the user';
    }
  }

  if (process.platform !== 'darwin') {
    const hasNetwork = Object.values(networkInterfaces()).some(list =>
      list?.some(it => !it.internal)
    );
    if (hasNetwork) {
      return 'network';
    }
    return (await canSeeOthers('/run/user', given)) ? 'session bus' : null;
  }

  if ((await getConnectError()) !== 'EPERM') {
    return 'network';
  }
  if (spawnSync('/usr/bin/true').error == null) {
    return 'other programs';
  }
  // Asks the service for privacy permissions, which must not be reachable. If the
  // user has refused the microphone to this app, there is nothing to gain either.
  if (systemPreferences.getMediaAccessStatus('microphone') !== 'denied') {
    return 'privacy permissions';
  }
  return null;
}

async function run(): Promise<void> {
  const [packageDir, module] = process.argv.slice(
    process.argv.indexOf('--plugin-host') + 1
  );
  if (!packageDir || !module) {
    throw new Error('usage: --plugin-host <package> <module>');
  }
  const leak = await findLeak(packageDir);
  if (leak != null) {
    throw new Error(`refused, because there is no sandbox around: ${leak}`);
  }
  const { files } = await readPluginPackage(packageDir);
  if (!files.has(normalize(module))) {
    throw new Error('the module is not in the package');
  }

  const worker = new Worker(
    join(app.getAppPath(), 'bundles', 'plugin-host-worker.js'),
    {
      workerData: { entry: join(packageDir, module) },
      stdout: true, // Our own stdout carries only messages.
      execArgv: ['--no-addons'],
    }
  );
  worker.stdout.pipe(process.stderr);
  worker.on('message', message => process.stdout.write(encodeFrame(message)));
  worker.on('error', error => {
    log(String(error.stack ?? error));
    process.exit(1);
  });
  worker.on('exit', code => process.exit(code));

  const decode = createFrameDecoder();
  process.stdin.on('data', chunk => {
    decode(chunk).forEach(message => worker.postMessage(message));
  });
  // The app has closed the plugin, or is gone.
  process.stdin.on('end', () => process.exit(0));
}

run().catch(error => {
  log(error.message);
  process.exit(EXIT_REFUSED);
});
