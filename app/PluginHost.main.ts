// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Starts a plugin that the user has allowed: a native program, or a JavaScript
// module in the plugin-host mode of this app. Both run below the same sandbox and
// reach the network only through the proxy of the host.
//
// Reference doc: Signal-plugin/docs/rinq-desktop-plugin-runtime-contract.md.

import { app, type MessagePortMain } from 'electron';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { createLogger } from '../ts/logging/log.std.ts';
import type { PluginOrigin } from './PluginDiscovery.main.ts';
import { resolveCommand, startPluginProcess } from './PluginProcess.main.ts';
import { startPluginProxy, type PluginProxy } from './PluginProxy.node.ts';
import type { RunnablePlugin } from './PluginRegistry.node.ts';
import { getSandboxCommand } from './PluginSandbox.node.ts';

const log = createLogger('PluginHost');

// The path of a socket has at most 104 bytes on macOS.
const MAX_SOCKET_PATH_LENGTH = 103;

export type PluginRuntime = Readonly<{
  pluginId: string;
  origin: PluginOrigin;
  isolationMode: 'process';
  // The host-side end of the SPP JSON-RPC channel; SPPDispatcher consumes it.
  hostPort: MessagePortMain;
  // Best-effort termination handle.
  dispose(): void;
  // Notifier so PluginLifecycle can implement restart_on_crash.
  onExit(cb: (code: number | null) => void): void;
}>;

export type PluginNetworkOptions = Readonly<{
  getApprovedNetwork: () => ReadonlyArray<string>;
  onRefusedConnection: (address: string) => void;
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

/** The program and its files, for a sandbox around another mode of this app. */
export async function getAppPaths(): Promise<Array<string>> {
  const program = await realpath(process.execPath);
  const directory =
    process.platform === 'darwin'
      ? resolve(program, '..', '..', '..') // Signal.app
      : dirname(program);
  return app.isPackaged
    ? [directory]
    : [directory, await realpath(app.getAppPath())];
}

function getAppArgs(tmpDir: string): Array<string> {
  return [
    ...(app.isPackaged ? [] : [app.getAppPath()]),
    // Chromium cannot make its own sandbox inside of ours.
    '--no-sandbox',
    '--disable-gpu',
    '--log-level=3', // Only fatal errors; it misses its D-Bus loudly.
    ...(process.platform === 'linux' ? ['--ozone-platform=headless'] : []),
    `--user-data-dir=${join(tmpDir, 'app')}`,
  ];
}

/** Returns null when the package has nothing for this system. */
export async function spawnPlugin(
  plugin: RunnablePlugin,
  { getApprovedNetwork, onRefusedConnection }: PluginNetworkOptions
): Promise<PluginRuntime | null> {
  const { id } = plugin.manifest.plugin;
  const transport = getPlatformTransport(plugin);
  const module = transport?.in_process_module;
  const command = transport?.command;
  if (!module && !command) {
    log.warn(`plugin ${id} has no program for ${process.platform}`);
    return null;
  }

  // The rules of macOS compare real paths.
  const [pluginDir, stateDir, tmpDir, exchangeDir, temporary] =
    await Promise.all([
      realpath(plugin.pluginDir),
      realpath(plugin.stateDir),
      realpath(plugin.tmpDir),
      realpath(plugin.exchangeDir),
      realpath(tmpdir()),
    ]);
  const socketDir = await mkdtemp(join(temporary, 'spp-'));
  const removeSocket = () => {
    rm(socketDir, { recursive: true, force: true }).catch(error =>
      log.warn(`cannot remove the socket of ${id}: ${String(error)}`)
    );
  };
  const socketPath = join(socketDir, 'proxy.sock');
  let proxy: PluginProxy | undefined;
  try {
    if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH_LENGTH) {
      throw new Error('the path of the temporary directory is too long');
    }
    proxy = await startPluginProxy({
      socketPath,
      getApproved: getApprovedNetwork,
      onRefused: onRefusedConnection,
    });
    const { LANG = 'C.UTF-8', LC_ALL, TZ } = process.env;
    const sandboxed = getSandboxCommand({
      pluginDir,
      stateDir,
      exchangeDir,
      socketDir,
      appPaths: module ? await getAppPaths() : [],
      program: module
        ? await realpath(process.execPath)
        : resolveCommand(pluginDir, command ?? ''),
      args: module
        ? [...getAppArgs(tmpDir), '--plugin-host', pluginDir, module]
        : (transport?.args ?? []),
      env: {
        PATH: '/usr/bin:/bin',
        HOME: stateDir,
        TMPDIR: tmpDir,
        LANG,
        ...(LC_ALL && { LC_ALL }),
        ...(TZ && { TZ }),
        SPP_PLUGIN_STATE_DIR: stateDir,
        SPP_PLUGIN_FILES_DIR: exchangeDir,
        SPP_NETWORK_PROXY: socketPath,
      },
    });
    const runtime = startPluginProcess(plugin, sandboxed, {
      isNative: !module,
    });
    runtime.onExit(() => {
      proxy?.close();
      removeSocket();
    });
    return runtime;
  } catch (error) {
    proxy?.close();
    removeSocket();
    throw error;
  }
}
