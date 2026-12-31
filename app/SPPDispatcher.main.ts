// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

/* eslint-disable local-rules/file-suffix, max-classes-per-file */

// Generic SPP JSON-RPC 2.0 dispatcher for the Signal-Desktop plugin host.
//
// Closure: rinq-desktop-plugin-runtime-contract
// (D5 generic dispatch over the already-accepted SPP surface;
//  D7 grant token enforcement on every signal/* call).
// Reference doc: Signal-plugin/docs/rinq-desktop-plugin-runtime-contract.md.
//
// Direction map:
//   plugin -> Signal (signal/*) : validate bearer grant token before dispatch;
//                                 deny with CapabilityDenied (-1003) on
//                                 invalid/expired/over-rate.
//   Signal -> plugin (plugin/*) : invoked by PluginLifecycle to deliver
//                                 lifecycle hooks (initialize/onSuspend/
//                                 onResume/shutdown) and other plugin-side
//                                 methods declared in `provides`.
//
// No new SPP method, capability, or grant schema is introduced — this
// dispatcher routes only the already-accepted surface (S1/S2 of the
// host/plugin boundary contract). When a `signal/*` method is unknown to
// the host, the dispatcher returns -32601 method-not-found without
// inventing one.

import type { MessagePortMain } from 'electron';

import { createLogger } from '../ts/logging/log.std.ts';
import type { GrantStore } from './GrantStore.main.ts';
import type { PluginAuditLog } from './PluginAuditLog.main.ts';

const log = createLogger('SPPDispatcher');

// JSON-RPC 2.0 error codes (subset; mirrored in
// rinq-multiprofile-plugin/desktop/src/index.mjs).
export const ERR_PARSE = -32700;
export const ERR_INVALID_REQUEST = -32600;
export const ERR_METHOD_NOT_FOUND = -32601;
export const ERR_INVALID_PARAMS = -32602;
export const ERR_INTERNAL = -32603;
export const ERR_CAPABILITY_DENIED = -1003;
/** The host asks the user only right after a click in the UI of the plugin. */
export const ERR_CLICK_REQUIRED = -1011;

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | Array<JsonValue>
  | { [k: string]: JsonValue };

export type SignalHandler = (
  pluginId: string,
  params: JsonValue
) => Promise<JsonValue>;

export type SignalHandlerMap = Readonly<Record<string, SignalHandler>>;

/** An error with a JSON-RPC code, thrown by handlers or received from a plugin. */
export class RpcError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: JsonValue
  ) {
    super(message);
  }
}

const REQUEST_TIMEOUT_MS = 30_000;

type RpcRequest = Readonly<{
  jsonrpc: '2.0';
  id: number | string;
  method: string;
  params?: JsonValue;
}>;

type RpcNotification = Readonly<{
  jsonrpc: '2.0';
  method: string;
  params?: JsonValue;
}>;

type RpcResponse = Readonly<{
  jsonrpc: '2.0';
  id: number | string | null;
  result?: JsonValue;
  error?: { code: number; message: string; data?: JsonValue };
}>;

function isRequest(m: unknown): m is RpcRequest {
  return (
    !!m &&
    typeof m === 'object' &&
    (m as { method?: unknown }).method !== undefined &&
    (m as { id?: unknown }).id !== undefined
  );
}

function isResponse(m: unknown): m is RpcResponse {
  return (
    !!m &&
    typeof m === 'object' &&
    'id' in m &&
    ('result' in m || 'error' in m) &&
    !('method' in m)
  );
}

export class SPPDispatcher {
  readonly #pluginId: string;
  readonly #port: MessagePortMain;
  readonly #grants: GrantStore;
  readonly #audit: PluginAuditLog;
  readonly #signalHandlers: SignalHandlerMap;
  readonly #isolationMode: string;
  readonly #onUiUpdated: () => void;
  #nextHostRequestId = 1;
  readonly #refusedWithoutClick = new Set<string>();
  readonly #pendingHostRequests = new Map<
    number | string,
    {
      resolve: (v: JsonValue) => void;
      reject: (e: unknown) => void;
    }
  >();

  constructor(args: {
    pluginId: string;
    port: MessagePortMain;
    grants: GrantStore;
    audit: PluginAuditLog;
    signalHandlers: SignalHandlerMap;
    isolationMode: string;
    /** The plugin has something new to show; its surfaces render again. */
    onUiUpdated?: () => void;
  }) {
    this.#pluginId = args.pluginId;
    this.#port = args.port;
    this.#grants = args.grants;
    this.#audit = args.audit;
    this.#signalHandlers = args.signalHandlers;
    this.#isolationMode = args.isolationMode;
    this.#onUiUpdated = args.onUiUpdated ?? (() => undefined);

    this.#port.on('message', event => this.#onIncoming(event.data));
    this.#port.start();
  }

  /**
   * Send a host->plugin request (plugin/initialize, plugin/renderUI, etc.).
   * The plugin must respond with a matching id; the promise resolves with
   * the plugin's result or rejects with the plugin's JSON-RPC error.
   */
  sendToPlugin(
    method: string,
    params: JsonValue = {},
    timeoutMs = REQUEST_TIMEOUT_MS
  ): Promise<JsonValue> {
    const id = this.#nextHostRequestId;
    this.#nextHostRequestId += 1;
    return new Promise<JsonValue>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new RpcError(ERR_INTERNAL, `${method} timed out`)),
        timeoutMs
      );
      this.#pendingHostRequests.set(id, {
        resolve: value => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: error => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.#port.postMessage({ jsonrpc: '2.0', id, method, params });
    }).finally(() => this.#pendingHostRequests.delete(id));
  }

  /** The plugin is gone: fail everything that still waits for it. */
  close(): void {
    for (const { reject } of this.#pendingHostRequests.values()) {
      reject(new RpcError(ERR_INTERNAL, 'plugin stopped'));
    }
  }

  /** Best-effort plugin-side notification (no response expected). */
  notifyPlugin(method: string, params: JsonValue = {}): void {
    this.#port.postMessage({
      jsonrpc: '2.0',
      method,
      params,
    } satisfies RpcNotification);
  }

  async #onIncoming(msg: unknown): Promise<void> {
    if (isResponse(msg)) {
      const { id } = msg;
      if (id == null) {
        return;
      }
      const pending = this.#pendingHostRequests.get(id);
      if (!pending) {
        return;
      }
      if (msg.error) {
        const { code, message, data } = msg.error;
        pending.reject(new RpcError(code, String(message), data));
      } else {
        pending.resolve(msg.result ?? null);
      }
      return;
    }
    if ((msg as { method?: unknown } | null)?.method === 'plugin/uiUpdated') {
      this.#onUiUpdated();
      return;
    }
    if (!isRequest(msg)) {
      log.warn(`[${this.#pluginId}] ignored unparseable message`);
      return;
    }
    const { id, method } = msg;
    const params = (msg.params ?? {}) as JsonValue;
    if (!method.startsWith('signal/')) {
      this.#respondError(
        id,
        ERR_METHOD_NOT_FOUND,
        `not a signal/* method: ${method}`
      );
      return;
    }
    // Grant validation. The plugin includes its grant token under
    // params.grantToken (protocol-v2 §3.4) — the dispatcher never accepts
    // an unauthenticated signal/* call.
    const { grantToken } = params as { grantToken?: unknown };
    const validation = this.#grants.validate(
      grantToken,
      this.#pluginId,
      method
    );
    if (!validation.ok) {
      this.#audit.append({
        plugin_id: this.#pluginId,
        direction: 'plugin->signal',
        method,
        outcome: 'denied',
        isolation_mode: this.#isolationMode,
        detail: validation.reason,
      });
      this.#respondError(
        id,
        ERR_CAPABILITY_DENIED,
        `CapabilityDenied: ${validation.reason}`
      );
      return;
    }
    const handler = this.#signalHandlers[method];
    if (!handler) {
      // No new SPP method is introduced here (D5). If a plugin requests a
      // method the host does not implement, surface method-not-found rather
      // than silently inventing one.
      this.#respondError(
        id,
        ERR_METHOD_NOT_FOUND,
        `host has no handler for ${method}`
      );
      return;
    }
    try {
      const result = await handler(this.#pluginId, params);
      this.#audit.append({
        plugin_id: this.#pluginId,
        direction: 'plugin->signal',
        method,
        outcome: 'granted',
        isolation_mode: this.#isolationMode,
      });
      this.#respondResult(id, result);
    } catch (err) {
      const isWithoutClick =
        err instanceof RpcError && err.code === ERR_CLICK_REQUIRED;
      // A plugin may try this again and again on its own: one entry is enough.
      if (!isWithoutClick || !this.#refusedWithoutClick.has(method)) {
        this.#audit.append({
          plugin_id: this.#pluginId,
          direction: 'plugin->signal',
          method,
          outcome: 'error',
          isolation_mode: this.#isolationMode,
          detail: err instanceof Error ? err.message : String(err),
        });
      }
      if (isWithoutClick) {
        this.#refusedWithoutClick.add(method);
      }
      this.#respondError(
        id,
        err instanceof RpcError ? err.code : ERR_INTERNAL,
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  #respondResult(id: number | string, result: JsonValue): void {
    this.#port.postMessage({
      jsonrpc: '2.0',
      id,
      result,
    } satisfies RpcResponse);
  }

  #respondError(id: number | string, code: number, message: string): void {
    this.#port.postMessage({
      jsonrpc: '2.0',
      id,
      error: { code, message },
    } satisfies RpcResponse);
  }
}
