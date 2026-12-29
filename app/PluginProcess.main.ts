// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Runs a plugin that is a native program. It speaks SPP over its stdin and
// stdout, framed like LSP (`Content-Length`). Nothing listens on the disk or the
// network, so no other program can take the place of either side.
//
// The rest of the host sees the same port as for any other plugin. Two things
// differ and are translated here: a native plugin introduces itself with
// `plugin/hello`, and it does not handle grant tokens. The pipe belongs to one
// process, so the token of the called method is added on this side.

import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { sep, resolve } from 'node:path';
import { MessageChannelMain } from 'electron';

import { createLogger } from '../ts/logging/log.std.js';
import type { PluginRuntime } from './PluginHost.main.js';
import type { RunnablePlugin } from './PluginRegistry.node.js';
import type { JsonValue } from './SPPDispatcher.main.js';

const log = createLogger('PluginProcess');

type JsonObject = { [key: string]: JsonValue };

const HEADER_END = '\r\n\r\n';
const MAX_HEADER_BYTES = 1024;
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const KILL_DELAY_MS = 3000;

export function encodeFrame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message));
  return Buffer.concat([
    Buffer.from(`Content-Length: ${body.length}${HEADER_END}`),
    body,
  ]);
}

/** Returns a function that takes bytes and yields complete messages. */
export function createFrameDecoder(): (chunk: Uint8Array) => Array<JsonObject> {
  let chunks: Array<Uint8Array> = [];
  let size = 0;
  let needed = 0; // do not join the chunks of a large message again and again
  return chunk => {
    chunks.push(chunk);
    size += chunk.length;
    const messages: Array<JsonObject> = [];
    while (size > 0 && size >= needed) {
      const buffer = Buffer.concat(chunks);
      chunks = [buffer];
      const headerEnd = buffer.indexOf(HEADER_END);
      if (headerEnd === -1) {
        if (size > MAX_HEADER_BYTES) {
          throw new Error('frame header is too long');
        }
        break;
      }
      const header = buffer.toString('latin1', 0, headerEnd);
      const length = Number(/^Content-Length: (\d{1,9})$/im.exec(header)?.[1]);
      if (!(length <= MAX_MESSAGE_BYTES)) {
        throw new Error('bad frame header');
      }
      const bodyStart = headerEnd + HEADER_END.length;
      needed = bodyStart + length;
      if (size < needed) {
        break;
      }
      const message = JSON.parse(buffer.toString('utf8', bodyStart, needed));
      if (message == null || typeof message !== 'object') {
        throw new Error('message is not an object');
      }
      messages.push(message);
      chunks = [buffer.subarray(needed)];
      size -= needed;
      needed = 0;
    }
    return messages;
  };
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

export function spawnNativePlugin(
  plugin: RunnablePlugin,
  command: string,
  args: ReadonlyArray<string>
): PluginRuntime {
  const { id } = plugin.manifest.plugin;
  const child = spawn(resolveCommand(plugin.pluginDir, command), args, {
    cwd: plugin.pluginDir,
    stdio: 'pipe',
  });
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
          ? tokens[method]
          : null;
        toHost({ ...message, params: { ...params, grantToken } });
      }
    }
  };

  const dispose = () => {
    // The end of its input tells the plugin to finish.
    child.stdin.end();
    const timer = setTimeout(() => child.kill('SIGKILL'), KILL_DELAY_MS);
    child.once('exit', () => clearTimeout(timer));
    child.kill();
  };

  const decode = createFrameDecoder();
  child.stdout.on('data', (chunk: Buffer) => {
    try {
      decode(chunk).forEach(onPluginMessage);
    } catch (error) {
      log.warn(`plugin ${id} broke the protocol: ${String(error)}`);
      child.stdout.removeAllListeners('data');
      dispose();
    }
  });
  child.stderr.on('data', (chunk: Buffer) => {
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
