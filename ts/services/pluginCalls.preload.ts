// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// The window's part of plugins in calls; see app/pluginCallHandlers.main.ts.
// `calling` reports what happens to every direct call. Only calls that a plugin
// takes part in are kept and passed on.

import type { Call } from '@signalapp/ringrtc';
import { CallEndReason, CallState } from '@signalapp/ringrtc';

import * as Bytes from '../Bytes.std.ts';
import { createLogger } from '../logging/log.std.ts';
import * as Errors from '../types/errors.std.ts';
import type {
  PluginCallEvent,
  PluginCallInfo,
  PluginWindowRequest,
  PluginWindowResult,
} from '../types/PluginSurface.std.ts';
import { drop } from '../util/drop.std.ts';
import { isAciString } from '../util/isAciString.std.ts';
import { SECOND } from '../util/durations/index.std.ts';
import { itemStorage } from '../textsecure/Storage.dom.ts';
import { showConfirmationDialog } from '../util/showConfirmationDialog.dom.tsx';

const log = createLogger('pluginCalls');

type PluginCallRequest = Extract<PluginWindowRequest, { type: 'call' }>;

const MESSAGE_LIFETIME = 60 * SECOND;
const MAX_MESSAGE_SIZE = 4096;
const MAX_WAITING_MESSAGES = 50;
const MAX_CONTACTS = 20;
const OPENING_BRACE = 0x7b;

type Dialer = Readonly<{
  isBusy: () => boolean;
  sendOpaque: (
    recipient: string,
    data: Uint8Array<ArrayBuffer>
  ) => Promise<boolean>;
  startCall: (conversationId: string) => Promise<void>;
}>;

/** The reasons that the plugin protocol knows. */
function getEndReason(call: Call): string {
  switch (call.endedReason) {
    case CallEndReason.LocalHangup:
      return 'local_hangup';
    case CallEndReason.RemoteHangup:
      return 'remote_hangup';
    case CallEndReason.RemoteHangupDeclined:
      return 'declined';
    case CallEndReason.RemoteBusy:
    case CallEndReason.RemoteHangupBusy:
      return 'busy';
    case CallEndReason.Timeout:
      return 'timeout';
    default:
      return 'error';
  }
}

const getCallId = (call: Call): string =>
  BigInt.asUintN(64, BigInt(call.callId)).toString();

class PluginCallTracker {
  /** Data for a plugin whose call has not come yet, by the id of the sender. */
  readonly #waiting = new Map<
    string,
    { data: Uint8Array<ArrayBuffer>; receivedAt: number }
  >();
  /** Calls with a plugin, by conversation. */
  #calls: ReadonlyMap<string, PluginCallInfo & { callId: string | null }> =
    new Map();
  readonly #listeners = new Set<() => void>();
  #dialer: Dialer | undefined;

  setDialer(dialer: Dialer): void {
    this.#dialer = dialer;
  }

  // ---- for React

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly getCalls = (): ReadonlyMap<string, PluginCallInfo> => this.#calls;

  #set(
    conversationId: string,
    value: (PluginCallInfo & { callId: string | null }) | undefined
  ): void {
    const calls = new Map(this.#calls);
    if (value == null) {
      calls.delete(conversationId);
    } else {
      calls.set(conversationId, value);
    }
    this.#calls = calls;
    this.#listeners.forEach(listener => listener());
  }

  #report(event: PluginCallEvent): void {
    drop(window.IPC.plugins.reportCall(event));
  }

  // ---- called by `calling`

  /**
   * Returns true when the message is for a plugin. Those are JSON objects;
   * RingRTC's own messages are protobufs and never start with a brace.
   */
  onOpaqueMessage(
    sender: string,
    conversationId: string,
    data: Uint8Array<ArrayBuffer> | null | undefined
  ): boolean {
    if (data?.at(0) !== OPENING_BRACE) {
      return false;
    }
    if (data.byteLength > MAX_MESSAGE_SIZE) {
      log.warn('dropping a message that is too large');
      return true;
    }
    const call = this.#calls.get(conversationId);
    if (call?.callId != null) {
      this.#report({
        type: 'message',
        pluginId: call.pluginId,
        callId: call.callId,
        data: Bytes.toBase64(data),
      });
      return true;
    }
    this.#waiting.delete(sender);
    this.#waiting.set(sender, { data, receivedAt: Date.now() });
    const [oldest] = this.#waiting.keys();
    if (this.#waiting.size > MAX_WAITING_MESSAGES && oldest != null) {
      this.#waiting.delete(oldest);
    }
    return true;
  }

  /** Before an incoming call is shown. Never throws. */
  async onIncomingCall(call: Call, conversationId: string): Promise<void> {
    const message = this.#waiting.get(call.remoteUserId);
    this.#waiting.delete(call.remoteUserId);
    if (!message || Date.now() - message.receivedAt > MESSAGE_LIFETIME) {
      return;
    }
    try {
      const callId = getCallId(call);
      const info = await window.IPC.plugins.announceCall({
        callId,
        caller: call.remoteUserId,
        hasVideo: call.isVideoCall,
        opaqueData: Bytes.toBase64(message.data),
      });
      if (info == null) {
        return;
      }
      this.#set(conversationId, { ...info, callId });
      drop(this.#rememberContact(call.remoteUserId, info.pluginId));
      // It may have ended while the plugin was asked.
      this.onStateChanged(call, conversationId);
    } catch (error) {
      log.error('onIncomingCall', Errors.toLogFormat(error));
    }
  }

  onStateChanged(call: Call, conversationId: string): void {
    const plugin = this.#calls.get(conversationId);
    if (plugin == null) {
      return;
    }
    const callId = getCallId(call);
    if (plugin.callId !== callId) {
      this.#set(conversationId, { ...plugin, callId });
    }
    const { pluginId } = plugin;
    const report = (
      state: 'ringing' | 'connected' | 'ended',
      reason: string | null = null
    ) => this.#report({ type: 'state', pluginId, callId, state, reason });

    if (call.state === CallState.Ended) {
      this.#set(conversationId, undefined);
      report('ended', getEndReason(call));
    } else if (call.state === CallState.Accepted) {
      report('connected');
    } else if (call.state === CallState.Ringing) {
      report('ringing');
    }
  }

  // ---- calls that the user starts

  /**
   * True when a plugin makes this call instead. Plugins do not learn whom the user
   * calls: only the one that has had a call with this contact is asked.
   */
  async takesOver(recipient: string | undefined): Promise<boolean> {
    const pluginId = itemStorage
      .get('pluginCallContacts')
      ?.find(it => it.aci === recipient)?.pluginId;
    if (recipient == null || pluginId == null) {
      return false;
    }
    try {
      return await window.IPC.plugins.takeOverCall({ pluginId, recipient });
    } catch (error) {
      log.error('takesOver', Errors.toLogFormat(error));
      return false;
    }
  }

  async #rememberContact(aci: string, pluginId: string): Promise<void> {
    const old = itemStorage.get('pluginCallContacts') ?? [];
    if (!old.some(it => it.aci === aci && it.pluginId === pluginId)) {
      await itemStorage.put('pluginCallContacts', [
        { aci, pluginId },
        ...old.filter(it => it.aci !== aci).slice(0, MAX_CONTACTS - 1),
      ]);
    }
  }

  // ---- signal/initiateCall

  async start(request: PluginCallRequest): Promise<PluginWindowResult> {
    try {
      return await this.#start(request);
    } catch (error) {
      log.error('start', Errors.toLogFormat(error));
      return { ok: false, error: 'Rinq could not start the call' };
    }
  }

  async #start({
    recipient,
    opaqueData,
    info,
  }: PluginCallRequest): Promise<PluginWindowResult> {
    const dialer = this.#dialer;
    const conversation = isAciString(recipient)
      ? window.ConversationController.get(recipient)
      : undefined;
    if (dialer == null || conversation == null) {
      return { ok: false, error: 'this account is not among your contacts' };
    }
    if (dialer.isBusy()) {
      return { ok: false, error: 'another call is active' };
    }
    if (!(await this.#askUser(info, conversation.getTitle()))) {
      return { ok: false, error: 'you did not allow the call' };
    }
    if (dialer.isBusy()) {
      return { ok: false, error: 'another call is active' };
    }
    if (
      opaqueData != null &&
      !(await dialer.sendOpaque(recipient, Bytes.fromBase64(opaqueData)))
    ) {
      return { ok: false, error: 'the call request could not be sent' };
    }
    this.#set(conversation.id, { ...info, callId: null });
    drop(this.#rememberContact(recipient, info.pluginId));
    try {
      await dialer.startCall(conversation.id);
    } finally {
      if (this.#calls.get(conversation.id)?.callId == null) {
        this.#set(conversation.id, undefined);
      }
    }
    const callId = this.#calls.get(conversation.id)?.callId;
    return callId == null
      ? { ok: false, error: 'the call did not start' }
      : { ok: true, value: { call_id: callId } };
  }

  #askUser(info: PluginCallInfo, contact: string): Promise<boolean> {
    const { i18n } = window.SignalContext;
    const target = [info.name, info.number].filter(Boolean).join(' · ');
    return new Promise(resolve => {
      showConfirmationDialog({
        title: i18n('icu:PluginCall__title', { target: target || contact }),
        description: i18n('icu:PluginCall__body', {
          plugin: info.pluginName,
          contact,
        }),
        okText: i18n('icu:PluginCall__confirm'),
        resolve: () => resolve(true),
        reject: () => resolve(false),
      });
    });
  }
}

export const pluginCalls = new PluginCallTracker();
