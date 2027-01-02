// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Plugins in calls. A plugin learns only of calls that it started itself and of
// calls whose caller sent data for a plugin just before the offer. Media and the
// call itself stay with Signal; see ts/services/pluginCalls.preload.ts.

import { z } from 'zod';

import { createLogger } from '../ts/logging/log.std.ts';
import * as Errors from '../ts/types/errors.std.ts';
import { isAciString } from '../ts/util/isAciString.std.ts';
import type {
  PluginCallEvent,
  PluginCallInfo,
  PluginIncomingCall,
  PluginOutgoingCall,
  PluginWindowRequest,
  PluginWindowResult,
} from '../ts/types/PluginSurface.std.ts';
import type { PluginLifecycle } from './PluginLifecycle.main.ts';
import {
  ERR_INTERNAL,
  ERR_INVALID_PARAMS,
  RpcError,
  type JsonValue,
  type SignalHandlerMap,
} from './SPPDispatcher.main.ts';

const log = createLogger('pluginCallHandlers');

// The call is not shown before this, so a plugin cannot take longer.
const ANNOUNCE_TIMEOUT_MS = 1500;
const MAX_LABEL_LENGTH = 100;

// Control characters and marks that change the direction of the text around them.
const UNSAFE = /[\p{Cc}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu;

const labelSchema = z
  .string()
  .nullish()
  .transform(
    value =>
      value?.replace(UNSAFE, '').trim().slice(0, MAX_LABEL_LENGTH) || null
  );

const incomingResultSchema = z.object({
  action: z.string(),
  enriched_name: labelSchema,
  enriched_number: labelSchema,
  enriched_subtitle: labelSchema,
});

const outgoingResultSchema = z.object({ action: z.string() });

const initiateCallSchema = z.object({
  recipient: z.string().refine(isAciString, 'not an account id'),
  has_video: z.literal(false),
  opaque_data: z.string().max(8192).base64().nullish(),
  display_name: labelSchema,
  display_number: labelSchema,
});

type Host = Pick<PluginLifecycle, 'getProviders' | 'callPlugin'>;

export class PluginCalls {
  readonly #getHost: () => Host | undefined;
  readonly #askWindow: (
    request: PluginWindowRequest
  ) => Promise<PluginWindowResult>;

  constructor({
    getHost,
    askWindow,
  }: {
    getHost: () => Host | undefined;
    askWindow: (request: PluginWindowRequest) => Promise<PluginWindowResult>;
  }) {
    this.#getHost = getHost;
    this.#askWindow = askWindow;
  }

  readonly signalHandlers: SignalHandlerMap = {
    'signal/initiateCall': (pluginId, params) =>
      this.#initiate(pluginId, params),
  };

  /** The first plugin that answers `modify` takes part in the call. */
  async announce(call: PluginIncomingCall): Promise<PluginCallInfo | null> {
    const host = this.#getHost();
    const deadline = Date.now() + ANNOUNCE_TIMEOUT_MS;
    for (const plugin of host?.getProviders('plugin/onCallIncoming') ?? []) {
      const timeLeft = deadline - Date.now();
      if (host == null || timeLeft <= 0) {
        break;
      }
      try {
        // One after another: a plugin with a lower priority must not learn of a
        // call that belongs to another one.
        // eslint-disable-next-line no-await-in-loop
        const answer = await host.callPlugin(
          plugin.pluginId,
          'plugin/onCallIncoming',
          {
            call_id: call.callId,
            caller: call.caller,
            has_video: call.hasVideo,
            opaque_data: call.opaqueData,
          },
          timeLeft
        );
        const result = incomingResultSchema.parse(answer);
        if (result.action === 'modify') {
          return {
            pluginId: plugin.pluginId,
            pluginName: plugin.name,
            name: result.enriched_name,
            number: result.enriched_number,
            subtitle: result.enriched_subtitle,
          };
        }
      } catch (error) {
        log.warn(`announce ${plugin.pluginId}`, Errors.toLogFormat(error));
        // It may have been too late, and take the call for its own.
        this.report({
          type: 'state',
          pluginId: plugin.pluginId,
          callId: call.callId,
          state: 'ended',
          reason: 'timeout',
        });
      }
    }
    return null;
  }

  /**
   * The user calls a contact that a plugin has had a call with. Returns true when
   * the plugin starts a call of its own instead, for which the user is asked.
   */
  async takesOver({
    pluginId,
    recipient,
  }: PluginOutgoingCall): Promise<boolean> {
    const host = this.#getHost();
    const plugin = host
      ?.getProviders('plugin/onCallOutgoing')
      .find(it => it.pluginId === pluginId);
    if (host == null || plugin == null) {
      return false;
    }
    try {
      const answer = await host.callPlugin(
        pluginId,
        'plugin/onCallOutgoing',
        { call_id: '', recipient, has_video: false },
        ANNOUNCE_TIMEOUT_MS
      );
      return outgoingResultSchema.parse(answer).action === 'abort';
    } catch (error) {
      log.warn(`takesOver ${pluginId}`, Errors.toLogFormat(error));
      return false;
    }
  }

  report(event: PluginCallEvent): void {
    const { pluginId, callId } = event;
    const [method, params]: [string, JsonValue] =
      event.type === 'state'
        ? [
            'plugin/onCallStateChanged',
            { call_id: callId, state: event.state, reason: event.reason },
          ]
        : [
            'plugin/onDataChannelMessage',
            { call_id: callId, data: event.data, label: 'call_message' },
          ];
    this.#getHost()
      ?.callPlugin(pluginId, method, params)
      .catch(error => log.warn(method, Errors.toLogFormat(error)));
  }

  async #initiate(pluginId: string, params: JsonValue): Promise<JsonValue> {
    const parsed = initiateCallSchema.safeParse(params);
    if (!parsed.success) {
      const issue = parsed.error.issues.at(0);
      throw new RpcError(
        ERR_INVALID_PARAMS,
        `${issue?.path.join('.')}: ${issue?.message}`
      );
    }
    const {
      recipient,
      opaque_data: opaqueData,
      display_name: name,
      display_number: number,
    } = parsed.data;
    const plugin = this.#getHost()
      ?.getProviders('plugin/onCallStateChanged')
      .find(it => it.pluginId === pluginId);
    if (plugin == null) {
      throw new RpcError(
        ERR_INTERNAL,
        'a plugin that calls must provide plugin/onCallStateChanged'
      );
    }
    const result = await this.#askWindow({
      type: 'call',
      recipient,
      opaqueData: opaqueData ?? null,
      info: {
        pluginId,
        pluginName: plugin.name,
        name,
        number,
        subtitle: null,
      },
    });
    if (!result.ok) {
      throw new RpcError(ERR_INTERNAL, result.error);
    }
    return result.value;
  }
}
