// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Runs a plugin in a process below the sandbox. It speaks SPP over its stdin and
// stdout, framed like LSP (`Content-Length`). Nothing listens on the disk or the
// network, so no other program can take the place of either side.
//
// The rest of the host sees a port. For a native program two things differ and are
// translated here: it introduces itself with `plugin/hello`, and it does not
// handle grant tokens. The pipe belongs to one process, so the token of the
// called method is added on this side.

import { spawn, type ChildProcess } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { sep, resolve } from 'node:path';
import { MessageChannelMain } from 'electron';

import { createLogger } from '../ts/logging/log.std.ts';
import {
  createFrameDecoder,
  encodeFrame,
  type JsonObject,
} from './PluginFrames.std.ts';
import type { PluginRuntime } from './PluginHost.main.ts';
import type { RunnablePlugin } from './PluginRegistry.node.ts';
import type { SandboxCommand } from './PluginSandbox.node.ts';

const log = createLogger('PluginProcess');

const KILL_DELAY_MS = 3000;

/**
 * Ends the plugin when this app is gone, also after a crash. bubblewrap does that on
 * Linux; macOS has nothing like it. The watcher waits for the end of its input,
 * which only this app holds open, and so it needs no help of the plugin. The
 * plugin cannot leave its process group: the sandbox lets a native one start no
 * process, and PluginHostWorker takes that away from a JavaScript one.
 */
function watchProcessGroup(pid: number): ChildProcess {
  const script = `read -r _; sleep ${KILL_DELAY_MS / 1000}; kill -KILL -- "-$1"`;
  return spawn('/bin/sh', ['-c', script, 'plugin-watcher', String(pid)], {
    env: { PATH: '/usr/bin:/bin' },
    cwd: '/',
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
}

/** The program must be in the plugin's own directory; PATH is never searched. */
export function resolveCommand(pluginDir: string, command: string): string {
  const root = realpathSync(pluginDir);
  const path = realpathSync(resolve(root, command));
  if (!path.startsWith(root + sep)) {
    throw new Error('command is outside the plugin directory');
  }
  return path;
}

/**
 * Starts the program and returns the port that the host talks to. A JavaScript
 * plugin (`isNative` is false) already speaks as the host expects.
 */
export function startPluginProcess(
  plugin: RunnablePlugin,
  { file, args, env, cwd }: SandboxCommand,
  { isNative }: { isNative: boolean }
): PluginRuntime {
  const { id } = plugin.manifest.plugin;
  const isMac = process.platform === 'darwin';
  const child = spawn(file, args, { env, cwd, stdio: 'pipe', detached: isMac });
  const kill = () => {
    if (child.exitCode != null || child.signalCode != null) {
      return;
    }
    if (isMac && child.pid !== undefined) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        // It has just ended by itself.
        log.warn(`plugin ${id}: ${String(error)}`);
      }
    } else {
      child.kill('SIGKILL');
    }
  };
  if (isMac && child.pid !== undefined) {
    const watcher = watchProcessGroup(child.pid);
    child.once('exit', () => watcher.kill('SIGKILL'));
    watcher.on('error', error => {
      log.error(`plugin ${id}: nothing would end it: ${String(error)}`);
      kill();
    });
  }
  const { port1: hostPort, port2: port } = new MessageChannelMain();

  let tokens: Record<string, string> = {};
  let helloId: unknown;
  let initializeId: unknown;

  const toPlugin = (message: JsonObject) => {
    if (child.stdin.writable) {
      child.stdin.write(encodeFrame({ jsonrpc: '2.0', ...message }));
    }
  };
  const toHost = (message: JsonObject) => {
    port.postMessage({ jsonrpc: '2.0', ...message });
  };
  const welcome = () => {
    if (helloId !== undefined && initializeId !== undefined) {
      toPlugin({ id: helloId as number, result: {} });
      toPlugin({
        method: 'signal/welcome',
        params: { approved: [...plugin.approved], denied: [...plugin.denied] },
      });
    }
  };

  port.on('message', ({ data: message }) => {
    if (!isNative) {
      toPlugin(message);
      return;
    }
    const { method, params } = message;
    if (method === 'plugin/initialize' || method === 'plugin/grantsRenewed') {
      tokens = params.grantTokens;
      if (method === 'plugin/initialize') {
        initializeId = message.id;
        welcome();
      }
      return;
    }
    toPlugin(message);
  });
  port.start();

  const onPluginMessage = (message: JsonObject) => {
    if (!isNative) {
      toHost(message);
      return;
    }
    switch (message.method) {
      case 'plugin/hello': {
        const manifest = message.params as {
          plugin?: { id?: unknown };
        } | null;
        if (manifest?.plugin?.id !== id) {
          throw new Error('the program belongs to another plugin');
        }
        helloId = message.id;
        welcome();
        return;
      }
      case 'plugin/ready':
        toPlugin({ id: message.id ?? null, result: {} });
        toHost({
          id: initializeId as number,
          result: { status: 'ready' },
        });
        return;
      default: {
        const { method } = message;
        if (typeof method !== 'string' || !method.startsWith('signal/')) {
          toHost(message);
          return;
        }
        const params = message.params as JsonObject | null | undefined;
        const grantToken = Object.hasOwn(tokens, method)
          ? (tokens[method] ?? null)
          : null;
        toHost({ ...message, params: { ...params, grantToken } });
      }
    }
  };

  const dispose = () => {
    // The end of its input tells the plugin to finish. A signal would end the
    // sandbox, and with it the plugin at once.
    child.stdin.end();
    const timer = setTimeout(kill, KILL_DELAY_MS);
    child.once('exit', () => clearTimeout(timer));
  };

  const decode = createFrameDecoder();
  child.stdout.on('data', (chunk: Buffer<ArrayBuffer>) => {
    try {
      decode(chunk).forEach(onPluginMessage);
    } catch (error) {
      log.warn(`plugin ${id} broke the protocol: ${String(error)}`);
      child.stdout.removeAllListeners('data');
      dispose();
    }
  });
  child.stderr.on('data', (chunk: Buffer<ArrayBuffer>) => {
    log.info(`[plugin ${id}] ${chunk.toString().trimEnd()}`);
  });
  child.stdin.on('error', error => log.warn(`plugin ${id}: ${String(error)}`));

  const exitCallbacks = new Set<(code: number | null) => void>();
  let hasExited = false;
  const onExit = (code: number | null) => {
    if (!hasExited) {
      hasExited = true;
      log.info(`plugin ${id} exited code=${code}`);
      exitCallbacks.forEach(callback => callback(code));
      port.close();
    }
  };
  child.on('exit', onExit);
  child.on('error', error => {
    // The program could not be started, so there will be no `exit`.
    log.warn(`plugin ${id}: ${String(error)}`);
    if (child.pid === undefined) {
      onExit(null);
    }
  });

  return {
    pluginId: id,
    origin: plugin.origin,
    isolationMode: 'process',
    hostPort,
    dispose,
    onExit: callback => exitCallbacks.add(callback),
  };
}
