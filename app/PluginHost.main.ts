// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Generic Rinq plugin host runtime for Signal-Desktop.
//
// Closure: rinq-desktop-plugin-runtime-contract
// (D2 packaging / D3 in-process transport / D6 isolation).
// Reference doc: Signal-plugin/docs/rinq-desktop-plugin-runtime-contract.md.
//
// Runs a JavaScript plugin in an Electron utility process and bridges the SPP
// JSON-RPC channel via MessageChannelMain. This separates the plugin from the
// app but does not confine it: it can reach the files and the network of the
// user like any program.

import {
  utilityProcess,
  type UtilityProcess,
  MessageChannelMain,
  type MessagePortMain,
} from 'electron';

import { createLogger } from '../ts/logging/log.std.js';
import type { PluginOrigin } from './PluginDiscovery.main.js';
import type { RunnablePlugin } from './PluginRegistry.node.js';
import { spawnNativePlugin } from './PluginProcess.main.js';

const log = createLogger('PluginHost');

export type IsolationMode = 'utility' | 'process';

export type PluginRuntime = Readonly<{
  pluginId: string;
  origin: PluginOrigin;
  isolationMode: IsolationMode;
  // The host-side end of the SPP JSON-RPC channel; SPPDispatcher consumes it.
  hostPort: MessagePortMain;
  // Best-effort termination handle.
  dispose(): void;
  // Notifier so PluginLifecycle can implement restart_on_crash.
  onExit(cb: (code: number | null) => void): void;
}>;

function getPlatformTransport({ manifest }: RunnablePlugin) {
  const desktop = manifest.transport?.desktop;
  switch (process.platform) {
    case 'linux':
      return desktop?.linux;
    case 'darwin':
      return desktop?.macos;
    default:
      return undefined;
  }
}

/**
 * Spawns the discovered plugin in the most-isolated runtime available
 * (utility process preferred). Returns the host-side end of the SPP port,
 * the isolation mode actually used, and lifecycle hooks. The caller wires
 * the port to SPPDispatcher and the lifecycle hooks to PluginLifecycle.
 */
export async function spawnPlugin(
  plugin: RunnablePlugin,
  initMessage: unknown = {}
): Promise<PluginRuntime | null> {
  const transport = getPlatformTransport(plugin);
  const entrypoint = transport?.in_process_module;
  if (!entrypoint && transport?.command) {
    return spawnNativePlugin(plugin, transport.command, transport.args ?? []);
  }
  if (!entrypoint) {
    log.warn(
      `plugin ${plugin.manifest.plugin.id} declares no in_process_module or command ` +
        `for ${process.platform}; skipping`
    );
    return null;
  }
  // path is RELATIVE to the plugin directory by contract D2 / manifest spec.
  const absoluteEntrypoint = `${plugin.pluginDir}/${entrypoint}`;

  return spawnUtility(plugin, absoluteEntrypoint, initMessage);
}

function spawnUtility(
  plugin: RunnablePlugin,
  entrypoint: string,
  initMessage: unknown
): PluginRuntime {
  const child: UtilityProcess = utilityProcess.fork(entrypoint, [], {
    serviceName: plugin.manifest.plugin.id,
    stdio: 'pipe',
  });

  const channel = new MessageChannelMain();
  // Hand the plugin-side port to the utility process. The plugin's
  // index.mjs picks it up via `process.parentPort.on('message', ...)`.
  child.postMessage({ init: initMessage }, [channel.port2]);

  // pipe stdout/stderr into the host log for diagnostics.
  child.stdout?.on('data', (b: Buffer) =>
    log.info(`[plugin ${plugin.manifest.plugin.id}] ${b.toString().trimEnd()}`)
  );
  child.stderr?.on('data', (b: Buffer) =>
    log.warn(`[plugin ${plugin.manifest.plugin.id}] ${b.toString().trimEnd()}`)
  );

  const exitCallbacks: Array<(code: number | null) => void> = [];
  child.on('exit', code => {
    log.info(`plugin ${plugin.manifest.plugin.id} exited code=${code}`);
    for (const cb of exitCallbacks) {
      try {
        cb(code ?? null);
      } catch (err) {
        log.warn(String(err));
      }
    }
  });

  return {
    pluginId: plugin.manifest.plugin.id,
    origin: plugin.origin,
    isolationMode: 'utility',
    hostPort: channel.port1,
    dispose: () => {
      try {
        child.kill();
      } catch (err) {
        log.warn(String(err));
      }
    },
    onExit: cb => {
      exitCallbacks.push(cb);
    },
  };
}
