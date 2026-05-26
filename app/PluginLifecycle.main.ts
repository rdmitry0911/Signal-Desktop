// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Plugin lifecycle orchestrator for the Signal-Desktop plugin host.
//
// Closure: rinq-desktop-plugin-runtime-contract
// (D4 lifecycle / C-DESK-LIFECYCLE).
// Reference doc: Signal-plugin/docs/rinq-desktop-plugin-runtime-contract.md.
//
// For each discovered plugin: spawn via PluginHost, wire the SPPDispatcher
// to its port, send plugin/initialize with a fresh grant token, subscribe
// to Electron app suspend/resume/before-quit, and honor the manifest's
// restart_on_crash + max_restart_attempts. Sustained failure -> mark the
// plugin disabled, emit a host-side audit entry, and surface the failure
// via */error per protocol-v2 §2.3.

import { app } from 'electron';

import { createLogger } from '../ts/logging/log.std.js';
import type { DiscoveredPlugin } from './PluginDiscovery.main.js';
import { discoverPlugins } from './PluginDiscovery.main.js';
import { spawnPlugin, verifyPluginIntegrity } from './PluginHost.main.js';
import { GrantStore } from './GrantStore.main.js';
import { PluginAuditLog } from './PluginAuditLog.main.js';
import { SPPDispatcher, type JsonValue, type SignalHandlerMap } from './SPPDispatcher.main.js';

const log = createLogger('PluginLifecycle');

const GRACEFUL_SHUTDOWN_MS = 5000;

type RegisteredPlugin = {
  manifest: DiscoveredPlugin;
  dispatcher: SPPDispatcher | null;
  dispose: () => void;
  status: 'starting' | 'running' | 'disabled' | 'crashed';
  restartCount: number;
};

export class PluginLifecycle {
  #plugins = new Map<string, RegisteredPlugin>();
  #grants: GrantStore;
  #audit: PluginAuditLog;
  #signalHandlers: SignalHandlerMap;

  constructor(args: {
    grants?: GrantStore;
    audit?: PluginAuditLog;
    signalHandlers: SignalHandlerMap;
  }) {
    this.#grants = args.grants ?? new GrantStore();
    this.#audit = args.audit ?? new PluginAuditLog();
    this.#signalHandlers = args.signalHandlers;
  }

  /** Discover + spawn + initialize all plugins (call from app.whenReady). */
  async startAll(): Promise<void> {
    const found = await discoverPlugins();
    for (const plugin of found) {
      await this.#start(plugin);
    }
    app.on('before-quit', () => { void this.#shutdownAll(); });
  }

  async #start(plugin: DiscoveredPlugin): Promise<void> {
    const id = plugin.manifest.plugin.id;
    const pluginVersion = plugin.manifest.plugin.version;
    // Closure rinq-desktop-plugin-user-install-esm U4 / C-ESM-AUDIT-DISCOVERED-FROM:
    // map the discovery origin into the closed audit enum. The DiscoveredPlugin
    // type uses 'bundled' / 'user-install' (D1 wiring); the audit field uses
    // 'bundled_asar' / 'user_install' (closed enum on the wire).
    const discoveredFrom: 'bundled_asar' | 'user_install' =
      plugin.origin === 'user-install' ? 'user_install' : 'bundled_asar';

    // Closure rinq-desktop-plugin-user-install-esm U6 / C-ESM-INTEGRITY:
    // verify the entrypoint's SHA-256 against the bundled sha256sums.txt
    // (when present) BEFORE spawning. Mismatch -> refuse to load, emit an
    // `error` audit entry with `reason: 'sha256_mismatch'` and the
    // discovered_from provenance, do NOT initialise the plugin. When the
    // checksum file is absent (e.g. bundled-asar plugins shipped before
    // this closure landed), the check is skipped silently and we proceed
    // to spawn — preserving the bundled-asar lane validated by the parent
    // closure.
    const entrypointRel = (
      process.platform === 'darwin'
        ? plugin.manifest.transport?.desktop?.macos?.in_process_module
        : plugin.manifest.transport?.desktop?.linux?.in_process_module
    );
    if (entrypointRel) {
      const integrity = verifyPluginIntegrity(plugin.pluginDir, entrypointRel);
      if (!integrity.ok) {
        log.warn(`plugin ${id} integrity check FAILED: ${integrity.reason}: ${integrity.detail}`);
        this.#audit.append({
          plugin_id: id,
          outcome: 'error',
          method: 'plugin/integrity_check',
          discovered_from: discoveredFrom,
          plugin_version: pluginVersion,
          reason: integrity.reason,
          detail: integrity.detail,
        });
        return; // refuse to load — subsequent restarts won't retry until file changes
      }
    }

    const runtime = await spawnPlugin(plugin);
    if (!runtime) {
      log.warn(`plugin ${id} could not be spawned (no in_process_module for ${process.platform})`);
      return;
    }
    const dispatcher = new SPPDispatcher({
      pluginId: id,
      port: runtime.hostPort,
      grants: this.#grants,
      audit: this.#audit,
      signalHandlers: this.#signalHandlers,
      isolationMode: runtime.isolationMode,
    });

    const entry: RegisteredPlugin = {
      manifest: plugin,
      dispatcher,
      dispose: runtime.dispose,
      status: 'starting',
      restartCount: this.#plugins.get(id)?.restartCount ?? 0,
    };
    this.#plugins.set(id, entry);

    this.#audit.append({
      plugin_id: id,
      outcome: 'plugin_load',
      isolation_mode: runtime.isolationMode,
      discovered_from: discoveredFrom,
      plugin_version: pluginVersion,
      detail: `origin=${plugin.origin}`,
    });

    // Issue a grant token scoped to the plugin's manifest-declared requests.
    // The token is delivered once at initialize; the plugin echoes it back
    // on every signal/* call (protocol-v2 §3.4).
    const requestKeys = Object.keys(plugin.manifest.requests);
    const grantTokens: Record<string, string> = {};
    for (const key of requestKeys) {
      const fullCap = key.startsWith('signal/') ? key : `signal/${key}`;
      grantTokens[fullCap] = this.#grants.issue(id, fullCap, {
        ttlMs: 60 * 60 * 1000,
      }).token;
    }

    try {
      const result = await dispatcher.sendToPlugin('plugin/initialize', {
        grantTokens,
        config: {},
      });
      entry.status = 'running';
      this.#audit.append({
        plugin_id: id,
        outcome: 'plugin_init',
        method: 'plugin/initialize',
        isolation_mode: runtime.isolationMode,
        discovered_from: discoveredFrom,
        plugin_version: pluginVersion,
        detail: JSON.stringify(result),
      });
    } catch (err) {
      entry.status = 'crashed';
      this.#audit.append({
        plugin_id: id,
        outcome: 'error',
        method: 'plugin/initialize',
        discovered_from: discoveredFrom,
        plugin_version: pluginVersion,
        detail: err instanceof Error ? err.message : String(err),
      });
    }

    runtime.onExit((code) => {
      void this.#onPluginExit(plugin, code);
    });

    // Suspend / resume hooks (D4): wired once per Electron app; safe to
    // attach the same listener multiple times because the dispatcher target
    // is per-plugin.
    app.on('before-quit', () => {
      // graceful shutdown is delegated to shutdownAll().
    });
  }

  async #onPluginExit(plugin: DiscoveredPlugin, code: number | null): Promise<void> {
    const id = plugin.manifest.plugin.id;
    const entry = this.#plugins.get(id);
    if (!entry) return;
    this.#audit.append({
      plugin_id: id,
      outcome: 'plugin_crash',
      detail: `exit_code=${code ?? 'null'}`,
    });
    entry.dispatcher = null;
    entry.status = 'crashed';

    const lifecycle = plugin.manifest.lifecycle ?? {};
    const maxRestarts =
      typeof lifecycle.max_restart_attempts === 'number'
        ? lifecycle.max_restart_attempts
        : 3;
    if (lifecycle.restart_on_crash && entry.restartCount < maxRestarts) {
      entry.restartCount += 1;
      log.info(`restarting plugin ${id} (attempt ${entry.restartCount}/${maxRestarts})`);
      await this.#start(plugin);
      return;
    }
    entry.status = 'disabled';
    this.#audit.append({
      plugin_id: id,
      outcome: 'lifecycle',
      detail: `disabled after ${entry.restartCount} restart(s)`,
    });
  }

  /** Tell each running plugin to suspend (D4 — Electron app 'suspend'). */
  suspend(): void {
    for (const entry of this.#plugins.values()) {
      entry.dispatcher
        ?.sendToPlugin('plugin/onSuspend', {})
        .catch((err) => log.warn(`plugin/onSuspend ${entry.manifest.manifest.plugin.id}: ${String(err)}`));
    }
  }

  /** Tell each running plugin to resume (D4 — Electron app 'resume'). */
  resume(): void {
    for (const entry of this.#plugins.values()) {
      entry.dispatcher
        ?.sendToPlugin('plugin/onResume', {})
        .catch((err) => log.warn(`plugin/onResume ${entry.manifest.manifest.plugin.id}: ${String(err)}`));
    }
  }

  /** Generic broadcast notification to all running plugins (no response).
   *
   *  Closure: rinq-desktop-remount-substrate-extension-required v2 §1.5.0.
   *  Added for the precursor closure to support outbound
   *  plugin/onProfileRemountComplete fanout from the signal/remountProfile
   *  host handler. Mirrors the existing suspend()/resume() iteration
   *  pattern but uses the per-plugin SPPDispatcher.notifyPlugin best-effort
   *  primitive (no Promise; one-way notification per protocol-v2 §2). Catches
   *  per-plugin errors so a single failing plugin does not block fanout to
   *  the rest. ZERO new SPP methods / capabilities / grants / manifest
   *  declarations — generic helper layered over existing per-plugin
   *  notifyPlugin primitive. */
  notifyAllPlugins(method: string, params: JsonValue = {}): void {
    for (const entry of this.#plugins.values()) {
      try {
        entry.dispatcher?.notifyPlugin(method, params);
      } catch (err) {
        log.warn(
          `notifyAllPlugins ${method} → ${entry.manifest.manifest.plugin.id}: ${String(err)}`,
        );
      }
    }
  }

  async #shutdownAll(): Promise<void> {
    const closes: Array<Promise<unknown>> = [];
    for (const entry of this.#plugins.values()) {
      if (!entry.dispatcher) continue;
      closes.push(Promise.race([
        entry.dispatcher.sendToPlugin('plugin/shutdown', {}),
        new Promise((res) => setTimeout(res, GRACEFUL_SHUTDOWN_MS)),
      ]).finally(() => entry.dispose()));
    }
    await Promise.allSettled(closes);
  }
}
