// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Plugin lifecycle orchestrator for the Signal-Desktop plugin host.
//
// Closure: rinq-desktop-plugin-runtime-contract
// (D4 lifecycle / C-DESK-LIFECYCLE).
// Reference doc: Signal-plugin/docs/rinq-desktop-plugin-runtime-contract.md.
//
// For each plugin that the registry lets run: spawn via PluginHost, wire the
// SPPDispatcher to its port, send plugin/initialize with one grant token per
// capability that the user approved, renew those tokens before they expire,
// stop everything on will-quit, and honor the manifest's restart_on_crash +
// max_restart_attempts. Sustained failure -> mark the plugin disabled and emit
// a host-side audit entry.

import { app } from 'electron';
import { rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';

import { createLogger } from '../ts/logging/log.std.ts';
import * as Errors from '../ts/types/errors.std.ts';
import {
  PluginSlot,
  parsePluginUi,
  type PluginActionRequest,
  type PluginActionResult,
  type PluginConsent,
  type PluginFailure,
  type PluginPackageInfo,
  type PluginRenderResult,
  type PluginSurface,
  type PluginSurfaceRequest,
} from '../ts/types/PluginSurface.std.ts';
import { spawnPlugin } from './PluginHost.main.ts';
import type { PluginRegistry, RunnablePlugin } from './PluginRegistry.node.ts';
import type { PluginDirectories } from './PluginState.node.ts';
import { GrantStore } from './GrantStore.main.ts';
import { PluginAuditLog } from './PluginAuditLog.main.ts';
import {
  ERR_INTERNAL,
  RpcError,
  SPPDispatcher,
  type JsonValue,
  type SignalHandlerMap,
} from './SPPDispatcher.main.ts';

const log = createLogger('PluginLifecycle');

const GRANT_TTL_MS = 60 * 60 * 1000;
const PRE_MOUNT_TIMEOUT_MS = 5000;
const MAX_REASON_LENGTH = 500;
// A native program gets three seconds before it is killed.
const STOP_TIMEOUT_MS = 4000;

type RegisteredPlugin = {
  manifest: RunnablePlugin;
  dispatcher: SPPDispatcher | null;
  grants: GrantRenewal | null;
  dispose: () => void;
  exited: Promise<void>;
  status: 'starting' | 'running' | 'disabled' | 'crashed';
  restartCount: number;
};

export type GrantRenewal = Readonly<{
  /** Issue new tokens, for example after the computer was asleep. */
  renew: () => void;
  stop: () => void;
  tokens: Record<string, string>;
}>;

/** Methods that need no approval of their own: they belong to another one. */
const INCLUDED_METHODS: Readonly<Record<string, ReadonlyArray<string>>> = {
  // It signs what the plugin has just exported.
  'signal/exportLocalBackup': ['signal/signBackupStatement'],
  'signal/openDesktopHistory': ['signal/signBackupStatement'],
};

/**
 * Issues one token per approved capability (`signal/<method>`) and sends new
 * ones twice per lifetime. The plugin attaches the token of the method it calls.
 */
export function startGrantRenewal({
  grants,
  pluginId,
  capabilities,
  send,
  ttlMs = GRANT_TTL_MS,
}: {
  grants: GrantStore;
  pluginId: string;
  capabilities: ReadonlyArray<string>;
  send: (method: string, params: JsonValue) => void;
  ttlMs?: number;
}): GrantRenewal {
  const issue = () =>
    Object.fromEntries(
      capabilities
        .flatMap(it => [it, ...(INCLUDED_METHODS[it] ?? [])])
        .map(method => [
          method,
          grants.issue(pluginId, method, { ttlMs }).token,
        ])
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
  readonly #plugins = new Map<string, RegisteredPlugin>();
  // Starts and stops of one plugin never overlap.
  readonly #changes = new Map<string, Promise<void>>();
  /** When the last process of a plugin has ended and its files are gone. */
  readonly #exits = new Map<string, Promise<void>>();
  readonly #registry: PluginRegistry;
  readonly #grants: GrantStore;
  readonly #audit: PluginAuditLog;
  readonly #signalHandlers: SignalHandlerMap;
  readonly #onSurfacesChanged: () => void;
  readonly #onStarted: (pluginId: string) => void;
  readonly #onStopped: (pluginId: string) => Promise<void>;
  readonly #onUserAction: (pluginId: string) => void;
  readonly #getUnreadCount: () => number;
  #isShuttingDown = false;

  constructor(args: {
    registry: PluginRegistry;
    grants?: GrantStore;
    audit?: PluginAuditLog;
    signalHandlers: SignalHandlerMap;
    onSurfacesChanged?: () => void;
    onStarted?: (pluginId: string) => void;
    /** The user withdrew or changed the consent. */
    onStopped?: (pluginId: string) => Promise<void>;
    /** The user pressed a button in the UI of the plugin. */
    onUserAction?: (pluginId: string) => void;
    /** For the badge of the tab. */
    getUnreadCount?: () => number;
  }) {
    this.#grants = args.grants ?? new GrantStore();
    this.#audit = args.audit ?? new PluginAuditLog();
    this.#signalHandlers = args.signalHandlers;
    this.#onUserAction = args.onUserAction ?? (() => undefined);
    this.#getUnreadCount = args.getUnreadCount ?? (() => 0);
    this.#registry = args.registry;
    this.#onSurfacesChanged = args.onSurfacesChanged ?? (() => undefined);
    this.#onStarted = args.onStarted ?? (() => undefined);
    this.#onStopped = args.onStopped ?? (async () => undefined);
  }

  /** Start every plugin that the user has allowed. */
  async startAll(): Promise<void> {
    // Not `before-quit`: quitting can still be cancelled at that point.
    app.on('will-quit', () => this.#shutdownAll());
    for (const item of this.#registry.getPackages()) {
      if (item.state === 'blocked') {
        this.#audit.append({
          plugin_id: item.name,
          outcome: 'error',
          method: 'host/package_check',
          discovered_from: item.isBundled ? 'bundled_asar' : 'user_install',
          reason: item.problem,
          detail: item.detail ?? undefined,
        });
      }
    }
    if (this.#registry.getAllowedIds().length === 0) {
      return;
    }
    if (!(await this.#registry.checkSandbox())) {
      this.#onSurfacesChanged();
      return;
    }
    await Promise.all(
      this.#registry
        .getAllowedIds()
        .map(id => this.#change(id, () => this.#start(id, 0)))
    );
  }

  getPackages(): Array<PluginPackageInfo> {
    return this.#registry.getPackages();
  }

  /** The user allowed, refused or changed what a plugin may do. */
  async decide(consent: PluginConsent): Promise<void> {
    const id = this.#registry.decide(consent);
    this.#audit.append({
      plugin_id: id,
      outcome: 'lifecycle',
      method: 'host/consent',
      detail: consent.isAllowed
        ? `allowed ${consent.capabilities.join(' ')}`
        : 'refused',
    });
    if (!consent.isAllowed) {
      // At once, also when a start is still waiting for its answer.
      await this.#stop(id);
    }
    await this.#change(id, async () => {
      await this.#stop(id);
      // Tried again here: the user may have installed what was missing.
      if (consent.isAllowed && (await this.#registry.checkSandbox())) {
        await this.#start(id, 0);
      }
    });
    this.#onSurfacesChanged();
  }

  async #change(id: string, change: () => Promise<void>): Promise<void> {
    const previous = this.#changes.get(id) ?? Promise.resolve();
    const run = async () => {
      await previous;
      try {
        await change();
      } catch (error) {
        log.warn(`plugin ${id}`, Errors.toLogFormat(error));
      }
    };
    const current = run();
    this.#changes.set(id, current);
    await current;
  }

  async #stop(id: string): Promise<void> {
    const entry = this.#plugins.get(id);
    if (entry == null) {
      return;
    }
    // From here on its exit is not a crash.
    this.#plugins.delete(id);
    entry.dispatcher?.notifyPlugin('plugin/shutdown', {});
    entry.grants?.stop();
    entry.dispatcher?.close();
    entry.dispose();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      entry.exited,
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, STOP_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timer);
    await this.#onStopped(id);
  }

  async #start(id: string, restartCount: number): Promise<void> {
    // The files of the last process are removed when it has ended, and the next one gets
    // the same directory.
    await this.#exits.get(id);
    if (this.#isShuttingDown) {
      return;
    }
    // Checks the signature of the whole package and copies what was checked.
    const plugin = await this.#registry.prepare(id);
    if (plugin == null) {
      this.#plugins.delete(id);
      this.#audit.append({
        plugin_id: id,
        outcome: 'error',
        method: 'host/start',
        reason: 'not_allowed_or_changed',
      });
      this.#onSurfacesChanged();
      return;
    }
    const pluginVersion = plugin.manifest.plugin.version;
    // The audit log has its own closed set of names for the two places.
    const discoveredFrom: 'bundled_asar' | 'user_install' =
      plugin.origin === 'user-install' ? 'user_install' : 'bundled_asar';

    let runtime;
    try {
      runtime = await spawnPlugin(plugin, {
        getApprovedNetwork: () => this.#registry.getApprovedNetwork(id),
        onRefusedConnection: address =>
          this.#audit.append({
            plugin_id: id,
            outcome: 'denied',
            method: 'host/network',
            detail: address,
          }),
      });
    } catch (error) {
      log.warn(`spawn ${id}`, Errors.toLogFormat(error));
    }
    if (!runtime) {
      log.warn(`plugin ${id} could not be spawned on ${process.platform}`);
      await rm(plugin.pluginDir, { recursive: true, force: true });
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
      pluginId: id,
      capabilities: plugin.approved,
      send: (method, params) => dispatcher.notifyPlugin(method, params),
    });

    const entry: RegisteredPlugin = {
      manifest: plugin,
      dispatcher,
      grants,
      dispose: runtime.dispose,
      exited: new Promise(resolve => {
        runtime.onExit(() => {
          Promise.all(
            [plugin.pluginDir, plugin.exchangeDir].map(path =>
              rm(path, { recursive: true, force: true })
            )
          )
            .catch(error => log.warn(`remove files of ${id}: ${String(error)}`))
            .finally(resolve);
        });
      }),
      status: 'starting',
      restartCount,
    };
    this.#plugins.set(id, entry);
    this.#exits.set(id, entry.exited);
    runtime.onExit(code => {
      void this.#onPluginExit(entry, code);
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
    if (entry.status === 'running') {
      this.#onStarted(id);
    }
  }

  async #onPluginExit(
    entry: RegisteredPlugin,
    code: number | null
  ): Promise<void> {
    const { manifest } = entry.manifest;
    const { id } = manifest.plugin;
    if (this.#plugins.get(id) !== entry || this.#isShuttingDown) {
      return;
    }
    this.#audit.append({
      plugin_id: id,
      outcome: 'plugin_crash',
      detail: `exit_code=${code ?? 'null'}`,
    });
    entry.grants?.stop();
    entry.dispatcher?.close();
    Object.assign(entry, { grants: null, dispatcher: null, status: 'crashed' });
    this.#onSurfacesChanged();

    const { lifecycle } = manifest;
    const maxRestarts = lifecycle.max_restart_attempts ?? 3;
    if (lifecycle.restart_on_crash && entry.restartCount < maxRestarts) {
      const attempt = entry.restartCount + 1;
      log.info(`restarting plugin ${id} (attempt ${attempt}/${maxRestarts})`);
      await this.#change(id, async () => {
        // The user may have decided something else in the meantime.
        if (this.#plugins.get(id) === entry) {
          await this.#start(id, attempt);
        }
      });
      return;
    }
    Object.assign(entry, { status: 'disabled' });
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

  /** `profileId` is the profile of the window that shows it. */
  async renderSurface(
    request: PluginSurfaceRequest,
    profileId?: string
  ): Promise<PluginRenderResult> {
    try {
      const result = await this.#requireSurface(request).sendToPlugin(
        'plugin/renderUI',
        { slot: request.slot, ...(profileId && { profile_id: profileId }) }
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
      const dispatcher = this.#requireSurface(request);
      this.#onUserAction(request.pluginId);
      await dispatcher.sendToPlugin('plugin/onUIAction', {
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

  /** It runs once, in the first process, and its pages are for all profiles. */
  servesProfiles(pluginId: string): boolean {
    return this.#registry.servesProfiles(pluginId);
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

  notifyPlugin(pluginId: string, method: string, params: JsonValue): void {
    this.#plugins.get(pluginId)?.dispatcher?.notifyPlugin(method, params);
  }

  /** Generic broadcast notification to all running plugins (no response). */
  notifyAllPlugins(method: string, params: JsonValue = {}): void {
    for (const entry of this.#plugins.values()) {
      if (entry.status !== 'running') {
        continue; // `onStarted` tells it what it has missed.
      }
      try {
        entry.dispatcher?.notifyPlugin(method, params);
      } catch (err) {
        log.warn(
          `notifyAllPlugins ${method}, ${entry.manifest.manifest.plugin.id}: ${String(err)}`
        );
      }
    }
  }

  getRunningIds(): Array<string> {
    return [...this.#plugins]
      .filter(([, entry]) => entry.status === 'running')
      .map(([id]) => id);
  }

  /** Where the files of a running plugin are. */
  getDirectories(pluginId: string): PluginDirectories {
    const entry = this.#plugins.get(pluginId);
    if (!entry?.dispatcher) {
      throw new RpcError(ERR_INTERNAL, 'the plugin is not running');
    }
    return entry.manifest;
  }

  #shutdownAll(): void {
    this.#isShuttingDown = true;
    this.notifyAllPlugins('plugin/shutdown');
    for (const entry of this.#plugins.values()) {
      entry.grants?.stop();
      entry.dispose();
      // May be large, and nobody waits for the exit here.
      rmSync(entry.manifest.exchangeDir, { recursive: true, force: true });
    }
  }
}
