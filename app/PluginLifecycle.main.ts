// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Plugin lifecycle orchestrator for the Signal-Desktop plugin host.
//
// Closure: rinq-desktop-plugin-runtime-contract
// (D4 lifecycle / C-DESK-LIFECYCLE).
// Reference doc: Signal-plugin/docs/rinq-desktop-plugin-runtime-contract.md.
//
// For each discovered plugin: spawn via PluginHost, wire the SPPDispatcher
// to its port, send plugin/initialize with one grant token per requested
// capability, renew those tokens before they expire, stop everything on
// will-quit, and honor the manifest's restart_on_crash + max_restart_attempts.
// Sustained failure -> mark the plugin disabled and emit a host-side audit
// entry.

import { app } from 'electron';

import { createLogger } from '../ts/logging/log.std.js';
import * as Errors from '../ts/types/errors.std.js';
import {
  PluginSlot,
  parsePluginUi,
  type PluginActionRequest,
  type PluginActionResult,
  type PluginFailure,
  type PluginRenderResult,
  type PluginSurface,
  type PluginSurfaceRequest,
} from '../ts/types/PluginSurface.std.js';
import type { DiscoveredPlugin } from './PluginDiscovery.main.js';
import {
  getEntrypoint,
  spawnPlugin,
  verifyPluginIntegrity,
} from './PluginHost.main.js';
import { GrantStore } from './GrantStore.main.js';
import { PluginAuditLog } from './PluginAuditLog.main.js';
import {
  ERR_INTERNAL,
  RpcError,
  SPPDispatcher,
  type JsonValue,
  type SignalHandlerMap,
} from './SPPDispatcher.main.js';

const log = createLogger('PluginLifecycle');

const GRANT_TTL_MS = 60 * 60 * 1000;
const PRE_MOUNT_TIMEOUT_MS = 5000;
const MAX_REASON_LENGTH = 500;

type RegisteredPlugin = {
  manifest: DiscoveredPlugin;
  dispatcher: SPPDispatcher | null;
  grants: GrantRenewal | null;
  dispose: () => void;
  status: 'starting' | 'running' | 'disabled' | 'crashed';
  restartCount: number;
};

export type GrantRenewal = Readonly<{
  /** Issue new tokens, for example after the computer was asleep. */
  renew: () => void;
  stop: () => void;
  tokens: Record<string, string>;
}>;

/**
 * Issues one token per capability that the manifest requests and sends new
 * ones twice per lifetime. The plugin attaches the token of the method it calls.
 */
export function startGrantRenewal({
  grants,
  plugin,
  send,
  ttlMs = GRANT_TTL_MS,
}: {
  grants: GrantStore;
  plugin: DiscoveredPlugin['manifest'];
  send: (method: string, params: JsonValue) => void;
  ttlMs?: number;
}): GrantRenewal {
  const issue = () =>
    Object.fromEntries(
      Object.keys(plugin.requests).map(key => {
        const capability = key.startsWith('signal/') ? key : `signal/${key}`;
        const grant = grants.issue(plugin.plugin.id, capability, { ttlMs });
        return [capability, grant.token];
      })
    );
  const renew = () => send('plugin/grantsRenewed', { grantTokens: issue() });
  const timer = setInterval(renew, ttlMs / 2);
  return { renew, stop: () => clearInterval(timer), tokens: issue() };
}

function toFailure(error: unknown): PluginFailure {
  if (!(error instanceof RpcError)) {
    return { ok: false, reason: null };
  }
  const detail = (error.data as { detail?: unknown } | undefined)?.detail;
  const reason = typeof detail === 'string' ? detail : error.message;
  return { ok: false, reason: reason.slice(0, MAX_REASON_LENGTH) };
}

export class PluginLifecycle {
  #plugins = new Map<string, RegisteredPlugin>();
  #grants: GrantStore;
  #audit: PluginAuditLog;
  #signalHandlers: SignalHandlerMap;
  #onSurfacesChanged: () => void;
  #getUnreadCount: () => number;
  #isShuttingDown = false;

  constructor(args: {
    grants?: GrantStore;
    audit?: PluginAuditLog;
    signalHandlers: SignalHandlerMap;
    onSurfacesChanged?: () => void;
    /** For the badge of the tab. */
    getUnreadCount?: () => number;
  }) {
    this.#grants = args.grants ?? new GrantStore();
    this.#audit = args.audit ?? new PluginAuditLog();
    this.#signalHandlers = args.signalHandlers;
    this.#getUnreadCount = args.getUnreadCount ?? (() => 0);
    this.#onSurfacesChanged = args.onSurfacesChanged ?? (() => undefined);
  }

  /** Spawn + initialize the discovered plugins (call from app.whenReady). */
  async startAll(plugins: ReadonlyArray<DiscoveredPlugin>): Promise<void> {
    // Not `before-quit`: quitting can still be cancelled at that point.
    app.on('will-quit', () => this.#shutdownAll());
    await Promise.all(plugins.map(plugin => this.#start(plugin)));
  }

  async #start(plugin: DiscoveredPlugin): Promise<void> {
    const { id } = plugin.manifest.plugin;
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
    const entrypointRel = getEntrypoint(plugin);
    if (entrypointRel) {
      const integrity = verifyPluginIntegrity(plugin.pluginDir, entrypointRel);
      if (!integrity.ok) {
        log.warn(
          `plugin ${id} integrity check FAILED: ${integrity.reason}: ${integrity.detail}`
        );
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

    let runtime;
    try {
      runtime = await spawnPlugin(plugin);
    } catch (error) {
      log.warn(`spawn ${id}`, Errors.toLogFormat(error));
    }
    if (!runtime) {
      log.warn(`plugin ${id} could not be spawned on ${process.platform}`);
      return;
    }
    const dispatcher = new SPPDispatcher({
      pluginId: id,
      port: runtime.hostPort,
      grants: this.#grants,
      audit: this.#audit,
      signalHandlers: this.#signalHandlers,
      isolationMode: runtime.isolationMode,
      onUiUpdated: this.#onSurfacesChanged,
    });
    const grants = startGrantRenewal({
      grants: this.#grants,
      plugin: plugin.manifest,
      send: (method, params) => dispatcher.notifyPlugin(method, params),
    });

    const entry: RegisteredPlugin = {
      manifest: plugin,
      dispatcher,
      grants,
      dispose: runtime.dispose,
      status: 'starting',
      restartCount: this.#plugins.get(id)?.restartCount ?? 0,
    };
    this.#plugins.set(id, entry);
    runtime.onExit(code => {
      void this.#onPluginExit(plugin, code);
    });

    this.#audit.append({
      plugin_id: id,
      outcome: 'plugin_load',
      isolation_mode: runtime.isolationMode,
      discovered_from: discoveredFrom,
      plugin_version: pluginVersion,
      detail: `origin=${plugin.origin}`,
    });

    try {
      const result = await dispatcher.sendToPlugin('plugin/initialize', {
        grantTokens: grants.tokens,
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
    this.#onSurfacesChanged();
  }

  async #onPluginExit(
    plugin: DiscoveredPlugin,
    code: number | null
  ): Promise<void> {
    const { id } = plugin.manifest.plugin;
    const entry = this.#plugins.get(id);
    if (!entry || this.#isShuttingDown) {
      return;
    }
    this.#audit.append({
      plugin_id: id,
      outcome: 'plugin_crash',
      detail: `exit_code=${code ?? 'null'}`,
    });
    entry.grants?.stop();
    entry.dispatcher?.close();
    entry.grants = null;
    entry.dispatcher = null;
    entry.status = 'crashed';
    this.#onSurfacesChanged();

    const { lifecycle } = plugin.manifest;
    const maxRestarts = lifecycle.max_restart_attempts ?? 3;
    if (lifecycle.restart_on_crash && entry.restartCount < maxRestarts) {
      entry.restartCount += 1;
      log.info(
        `restarting plugin ${id} (attempt ${entry.restartCount}/${maxRestarts})`
      );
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

  /** The places in the app where running plugins show their UI. */
  getSurfaces(): Array<PluginSurface> {
    return [...this.#plugins.values()]
      .filter(entry => entry.status === 'running')
      .flatMap(({ manifest: { manifest } }) =>
        Object.values(manifest.provides)
          .filter(({ method }) => method === 'plugin/renderUI')
          .flatMap(({ slot, title }) => {
            const known = Object.values(PluginSlot).find(it => it === slot);
            return known
              ? [
                  {
                    pluginId: manifest.plugin.id,
                    slot: known,
                    title: (title ?? manifest.plugin.name).slice(0, 64),
                    unreadCount:
                      known === PluginSlot.NavigationTab
                        ? this.#getUnreadCount()
                        : 0,
                  },
                ]
              : [];
          })
      );
  }

  #requireSurface({ pluginId, slot }: PluginSurfaceRequest): SPPDispatcher {
    const dispatcher = this.#plugins.get(pluginId)?.dispatcher;
    const isDeclared = this.getSurfaces().some(
      surface => surface.pluginId === pluginId && surface.slot === slot
    );
    if (!dispatcher || !isDeclared) {
      throw new Error('no such plugin surface');
    }
    return dispatcher;
  }

  async renderSurface(
    request: PluginSurfaceRequest
  ): Promise<PluginRenderResult> {
    try {
      const result = await this.#requireSurface(request).sendToPlugin(
        'plugin/renderUI',
        { slot: request.slot }
      );
      const descriptor = (result as { ui_descriptor?: unknown } | null)
        ?.ui_descriptor;
      // The call may have ended for the plugin a moment earlier than here.
      const isCallOver =
        descriptor == null && request.slot === PluginSlot.CallScreenControls;
      const ui = parsePluginUi(
        isCallOver ? { root: { type: 'spacer' } } : descriptor
      );
      if (ui == null) {
        log.warn(`renderSurface ${request.pluginId}: invalid descriptor`);
        return { ok: false, reason: null };
      }
      return { ok: true, ui };
    } catch (error) {
      log.warn(`renderSurface ${request.pluginId}`, Errors.toLogFormat(error));
      return toFailure(error);
    }
  }

  async runSurfaceAction({
    method,
    params,
    ...request
  }: PluginActionRequest): Promise<PluginActionResult> {
    try {
      await this.#requireSurface(request).sendToPlugin('plugin/onUIAction', {
        slot: request.slot,
        action_method: method,
        params,
      });
      return { ok: true };
    } catch (error) {
      log.warn(
        `runSurfaceAction ${request.pluginId}/${method}`,
        Errors.toLogFormat(error)
      );
      return toFailure(error);
    }
  }

  /** Running plugins that declare a hook, the highest priority first. */
  getProviders(method: string): Array<{ pluginId: string; name: string }> {
    return [...this.#plugins.values()]
      .filter(entry => entry.status === 'running')
      .flatMap(({ manifest: { manifest } }) => {
        const hook = Object.values(manifest.provides).find(
          it => it.method === method
        );
        const { id, name } = manifest.plugin;
        return hook
          ? [{ pluginId: id, name, priority: hook.priority ?? 0 }]
          : [];
      })
      .sort((a, b) => b.priority - a.priority);
  }

  /** Call a hook of one plugin. */
  async callPlugin(
    pluginId: string,
    method: string,
    params: JsonValue,
    timeoutMs?: number
  ): Promise<JsonValue> {
    const dispatcher = this.#plugins.get(pluginId)?.dispatcher;
    if (!dispatcher) {
      throw new RpcError(ERR_INTERNAL, 'the plugin is not running');
    }
    return dispatcher.sendToPlugin(method, params, timeoutMs);
  }

  /** Lets plugins that declare it check the profile pointer before mounting. */
  async preMountProfile(currentProfileId: string): Promise<void> {
    await Promise.all(
      [...this.#plugins.values()].map(async ({ manifest, dispatcher }) => {
        const isDeclared = Object.values(manifest.manifest.provides).some(
          ({ method }) => method === 'plugin/preMountProfile'
        );
        if (!isDeclared || !dispatcher) {
          return;
        }
        try {
          await dispatcher.sendToPlugin(
            'plugin/preMountProfile',
            { current_profile_id: currentProfileId, reason: 'app_start' },
            PRE_MOUNT_TIMEOUT_MS
          );
        } catch (error) {
          log.warn('preMountProfile', Errors.toLogFormat(error));
        }
      })
    );
  }

  /** The computer is going to sleep. */
  suspend(): void {
    this.notifyAllPlugins('plugin/onSuspend');
  }

  /** The computer woke up; the tokens may have expired in the meantime. */
  resume(): void {
    for (const { grants } of this.#plugins.values()) {
      grants?.renew();
    }
    this.notifyAllPlugins('plugin/onResume');
  }

  /** The user clicked a notification that this plugin has shown. */
  runNotificationAction(
    pluginId: string,
    method: string,
    params: JsonValue
  ): void {
    this.#plugins
      .get(pluginId)
      ?.dispatcher?.sendToPlugin('plugin/onUIAction', {
        slot: 'system.notification',
        action_method: method,
        params,
      })
      .catch(error => {
        log.warn(`notification action ${method}`, Errors.toLogFormat(error));
      })
      .finally(() => this.#onSurfacesChanged());
  }

  /** Generic broadcast notification to all running plugins (no response). */
  notifyAllPlugins(method: string, params: JsonValue = {}): void {
    for (const entry of this.#plugins.values()) {
      try {
        entry.dispatcher?.notifyPlugin(method, params);
      } catch (err) {
        log.warn(
          `notifyAllPlugins ${method}, ${entry.manifest.manifest.plugin.id}: ${String(err)}`
        );
      }
    }
  }

  #shutdownAll(): void {
    this.#isShuttingDown = true;
    this.notifyAllPlugins('plugin/shutdown');
    for (const entry of this.#plugins.values()) {
      entry.grants?.stop();
      entry.dispose();
    }
  }
}
