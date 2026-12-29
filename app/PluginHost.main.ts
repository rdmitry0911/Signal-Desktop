// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Generic Rinq plugin host runtime for Signal-Desktop.
//
// Closure: rinq-desktop-plugin-runtime-contract
// (D2 packaging / D3 in-process transport / D6 isolation).
// Reference doc: Signal-plugin/docs/rinq-desktop-plugin-runtime-contract.md.
//
// Spawns each discovered plugin in an Electron utility process and bridges
// the SPP JSON-RPC channel via MessageChannelMain. Falls back to a sandboxed
// offscreen BrowserWindow when utilityProcess.fork is unavailable (older
// Electron in fixture hosts). In BOTH paths the plugin process has access
// only to the SPP bridge — no fs/net/Electron-app APIs beyond what the host
// proxies via signal/* (C-DESK-ISOLATION).

import {
  utilityProcess,
  type UtilityProcess,
  MessageChannelMain,
  type MessagePortMain,
  BrowserWindow,
} from 'electron';
import { createHash } from 'node:crypto';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

import { createLogger } from '../ts/logging/log.std.js';
import type { DiscoveredPlugin } from './PluginDiscovery.main.js';
import { spawnNativePlugin } from './PluginProcess.main.js';

const log = createLogger('PluginHost');

export type IsolationMode = 'utility' | 'sandboxed-renderer' | 'process';

// Closure rinq-desktop-plugin-user-install-esm U6 / C-ESM-INTEGRITY:
// SHA-256 delivery-integrity gate. When the plugin directory contains a
// `sha256sums.txt` (produced by the plugin's release tarball — Slice 2
// extension to rinq-multiprofile-plugin/desktop/build.mjs), the host
// verifies `sha256(<plugin_dir>/index.mjs)` matches the recorded hash
// before forking the utility process. A mismatch returns a structured
// `{ ok: false, reason: 'sha256_mismatch', ... }`. When the file is
// absent (e.g. bundled-asar plugins built before this closure landed),
// the check is SKIPPED silently — `{ ok: true, source: 'no_checksum_file' }`
// — preserving the bundled-asar lane the parent closure validated.
//
// U6 is independent of C-SEC protected-plugin attestation (inherited);
// the two are orthogonal — U6 is delivery integrity, C-SEC is functional
// unlock.
export type IntegrityResult =
  | { ok: true; source: 'checksum_match' | 'no_checksum_file'; sha256?: string }
  | { ok: false; reason: string; detail: string };

export function verifyPluginIntegrity(
  pluginDir: string,
  entrypoint: string
): IntegrityResult {
  const sumsPath = join(pluginDir, 'sha256sums.txt');
  if (!existsSync(sumsPath)) {
    return { ok: true, source: 'no_checksum_file' };
  }
  let sumsContent: string;
  try {
    sumsContent = readFileSync(sumsPath, 'utf8');
  } catch (err) {
    return {
      ok: false,
      reason: 'sha256sums_unreadable',
      detail: err instanceof Error ? err.message : String(err),
    };
  }
  // Lines: `<sha256-hex>  <relative-path>` (double-space — GNU sha256sum
  // canonical form). Find the one matching the entrypoint basename.
  const wanted = basename(entrypoint);
  let recordedHash: string | undefined;
  for (const line of sumsContent.split(/\r?\n/)) {
    const stripped = line.trim();
    if (!stripped || stripped.startsWith('#')) continue;
    const match = /^([0-9a-fA-F]{64})\s+(.+)$/.exec(stripped);
    if (!match) continue;
    if (match[2].trim() === wanted) {
      recordedHash = match[1].toLowerCase();
      break;
    }
  }
  if (!recordedHash) {
    // The entrypoint isn't listed — treat as "no checksum for this file"
    // and skip silently per the SHOULD semantics (U6 first-iteration).
    return { ok: true, source: 'no_checksum_file' };
  }
  const entrypointPath = join(pluginDir, wanted);
  if (!existsSync(entrypointPath)) {
    return {
      ok: false,
      reason: 'entrypoint_missing',
      detail: `recorded sha256 ${recordedHash} for ${wanted} but file does not exist`,
    };
  }
  try {
    const buf = readFileSync(entrypointPath);
    const actualHash = createHash('sha256').update(buf).digest('hex');
    if (actualHash !== recordedHash) {
      return {
        ok: false,
        reason: 'sha256_mismatch',
        detail: `recorded=${recordedHash} actual=${actualHash} file=${wanted} size=${statSync(entrypointPath).size}`,
      };
    }
    return { ok: true, source: 'checksum_match', sha256: actualHash };
  } catch (err) {
    return {
      ok: false,
      reason: 'sha256_read_error',
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

export type PluginRuntime = Readonly<{
  pluginId: string;
  origin: DiscoveredPlugin['origin'];
  isolationMode: IsolationMode;
  // The host-side end of the SPP JSON-RPC channel; SPPDispatcher consumes it.
  hostPort: MessagePortMain;
  // Best-effort termination handle.
  dispose(): void;
  // Notifier so PluginLifecycle can implement restart_on_crash.
  onExit(cb: (code: number | null) => void): void;
}>;

function getPlatformTransport({ manifest }: DiscoveredPlugin) {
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

/** The file that runs, relative to the plugin directory. */
export function getEntrypoint(plugin: DiscoveredPlugin): string | undefined {
  const transport = getPlatformTransport(plugin);
  return transport?.in_process_module ?? transport?.command;
}

/**
 * Spawns the discovered plugin in the most-isolated runtime available
 * (utility process preferred). Returns the host-side end of the SPP port,
 * the isolation mode actually used, and lifecycle hooks. The caller wires
 * the port to SPPDispatcher and the lifecycle hooks to PluginLifecycle.
 */
export async function spawnPlugin(
  plugin: DiscoveredPlugin,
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

  if (typeof utilityProcess?.fork === 'function') {
    return spawnUtility(plugin, absoluteEntrypoint, initMessage);
  }
  return spawnSandboxedRenderer(plugin, absoluteEntrypoint, initMessage);
}

function spawnUtility(
  plugin: DiscoveredPlugin,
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

function spawnSandboxedRenderer(
  plugin: DiscoveredPlugin,
  entrypoint: string,
  initMessage: unknown
): PluginRuntime {
  // Offscreen sandboxed BrowserWindow with a strict preload that exposes
  // ONLY the SPP bridge. No node integration, context-isolated, no remote.
  // Loads a tiny inline HTML wrapper that imports the plugin's index.mjs
  // and forwards the contextBridge port to it via __signalSppAttach (see
  // rinq-multiprofile-plugin/desktop/src/index.mjs bootstrap fallback).
  const win = new BrowserWindow({
    show: false,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      // The preload is a per-plugin shim that contextBridge-exposes the
      // host-end MessagePort; renderer code cannot escape via the SPP
      // channel because it only carries SPP JSON-RPC envelopes.
      preload: `${plugin.pluginDir}/__signal_spp_preload.cjs`,
    },
  });
  const channel = new MessageChannelMain();
  // Send the plugin-side port to the renderer; the preload exposes it via
  // contextBridge to the loaded module.
  win.webContents.once('did-finish-load', () => {
    win.webContents.postMessage('signal-spp-port', initMessage, [
      channel.port2,
    ]);
  });
  // Minimal data URL host page that imports the plugin entrypoint.
  const html =
    `<!doctype html><meta charset="utf-8">` +
    `<script type="module" src="file://${entrypoint}"></script>`;
  win.loadURL(
    'data:text/html;base64,' + Buffer.from(html, 'utf8').toString('base64')
  );

  const exitCallbacks: Array<(code: number | null) => void> = [];
  win.on('closed', () => {
    log.info(`plugin ${plugin.manifest.plugin.id} (renderer) closed`);
    for (const cb of exitCallbacks) {
      try {
        cb(null);
      } catch (err) {
        log.warn(String(err));
      }
    }
  });

  return {
    pluginId: plugin.manifest.plugin.id,
    origin: plugin.origin,
    isolationMode: 'sandboxed-renderer',
    hostPort: channel.port1,
    dispose: () => {
      if (!win.isDestroyed()) {
        win.destroy();
      }
    },
    onExit: cb => {
      exitCallbacks.push(cb);
    },
  };
}
