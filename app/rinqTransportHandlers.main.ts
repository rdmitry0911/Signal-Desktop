// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Generic `signal/*` methods for plugins that look after profiles which are not
// open: receive their messages, show their state and notify the user. Which
// profiles, when, and what the user sees is decided by the plugin.

import { BrowserWindow, Notification } from 'electron';

import type { MainSQL } from '../ts/sql/main.main.ts';
import { pluginCallSchema } from '../ts/types/PluginSurface.std.ts';
import {
  getProfileUserDataPath,
  isValidProfileId,
  profileExists,
} from '../ts/util/rinqProfileSelection.node.ts';
import type { ProfileTransportHost } from './ProfileTransportHost.main.ts';
import {
  ERR_INTERNAL,
  ERR_INVALID_PARAMS,
  RpcError,
  type JsonValue,
  type SignalHandlerMap,
} from './SPPDispatcher.main.ts';

type JsonObject = { [key: string]: JsonValue };

/** Time for one drain, also when a plugin asks for more. */
export const MAX_DRAIN_BUDGET_MS = 30_000;

const MAX_TITLE_LENGTH = 100;
const MAX_NOTIFICATION_LENGTH = 300;

export type TransportHandlerOptions = Readonly<{
  base: string;
  /** The `multi-profile` directory. */
  root: string;
  mountedProfileId: string;
  serverUrl: string;
  transportHost: Pick<
    ProfileTransportHost,
    'getAccount' | 'drain' | 'close' | 'closeAll'
  >;
  /** The database of the mounted profile; undefined until it is open. */
  getMountedSql: () => MainSQL | undefined;
  /** Open in a process of its own. */
  isOpenElsewhere: (profileId: string) => boolean;
  /** Ids of the messages that the other process has not imported yet. */
  getWaitingElsewhere: (profileId: string) => Promise<Array<string>>;
  onShellStateChanged: () => void;
  onNotificationClick: (
    pluginId: string,
    method: string,
    params: JsonValue
  ) => void;
  audit: (detail: string) => void;
}>;

export type ProfileTransports = Readonly<{
  handlers: SignalHandlerMap;
  /** Unread messages of the profiles that are not open. */
  getUnreadCount: () => number;
  closeProfile: (profileId: string) => Promise<void>;
  /** Stop receiving for this plugin, but not for the others. */
  closePlugin: (pluginId: string) => Promise<void>;
  /** Call before another process opens one of the databases. */
  closeAll: () => Promise<void>;
}>;

const MAX_EVENT_IDS = 100_000;

export function createTransportHandlers({
  base,
  root,
  mountedProfileId,
  serverUrl,
  transportHost,
  getMountedSql,
  isOpenElsewhere,
  getWaitingElsewhere,
  onShellStateChanged,
  onNotificationClick,
  audit,
}: TransportHandlerOptions): ProfileTransports {
  const unreadCounts = new Map<string, number>();
  // Profile id -> the plugins that receive for it.
  const receivers = new Map<string, Set<string>>();
  // One per profile. This also keeps them alive: a collected one has no events.
  const notifications = new Map<string, Notification>();
  let isClosed = false;

  function requireProfile(params: JsonObject): string {
    const id = params.profile_id;
    if (!isValidProfileId(id) || !profileExists(root, id)) {
      throw new RpcError(ERR_INVALID_PARAMS, 'profile_id: unknown profile');
    }
    return id;
  }

  // The open app receives for its own profile. A second client would take
  // messages away from it.
  function requireClosedProfile(params: JsonObject): string {
    const id = requireProfile(params);
    if (id === mountedProfileId || isOpenElsewhere(id)) {
      throw new RpcError(ERR_INVALID_PARAMS, 'profile_id: is mounted');
    }
    if (isClosed) {
      throw new RpcError(ERR_INTERNAL, 'the app is closing');
    }
    return id;
  }

  async function closeProfile(id: string): Promise<void> {
    receivers.delete(id);
    notifications.get(id)?.close();
    notifications.delete(id);
    unreadCounts.delete(id);
    await transportHost.close(id);
  }

  const handlers: SignalHandlerMap = {
    // The password stays here: `drainProfileTransport` does not need it.
    'signal/getProfileTransportCredentials': async (_pluginId, params) => {
      const id = requireClosedProfile(params as JsonObject);
      try {
        const account = await transportHost.getAccount(
          id,
          getProfileUserDataPath(base, id)
        );
        return {
          profile_id: id,
          credentials_ok: true,
          aci: account.aci,
          ...(account.pni && { pni: account.pni }),
          ...(account.e164 && { e164: account.e164 }),
          device_id: account.deviceId,
          server_url: serverUrl,
        };
      } catch (error) {
        audit(
          `signal/getProfileTransportCredentials: profile_id=${id} ${error.message}`
        );
        return { profile_id: id, credentials_ok: false };
      }
    },

    // Extensions: `keep_open` keeps the connection after the queue is empty, and
    // `plugin/onWake` then tells about new events. `replay` returns everything
    // that is not imported yet, for a plugin that has just started.
    'signal/drainProfileTransport': async (pluginId, params) => {
      const {
        budget_ms: budget,
        keep_open: keepOpen,
        replay,
      } = params as JsonObject;
      const id = requireClosedProfile(params as JsonObject);
      const userDataPath = getProfileUserDataPath(base, id);
      receivers.set(id, (receivers.get(id) ?? new Set()).add(pluginId));
      const { events, timedOut, error } = await transportHost.drain(
        id,
        userDataPath,
        {
          budgetMs:
            typeof budget === 'number' && budget > 0
              ? Math.min(budget, MAX_DRAIN_BUDGET_MS)
              : MAX_DRAIN_BUDGET_MS,
          keepOpen: keepOpen === true,
          replay: replay === true,
        }
      );
      audit(
        `signal/drainProfileTransport: profile_id=${id} events=${events.length} timed_out=${timedOut} error=${error ?? 'none'}`
      );
      return {
        profile_id: id,
        drained: events.length,
        timed_out: timedOut,
        ...(error && { error }),
        events: [...events],
      };
    },

    // The messages are already in the database of the profile, and the app itself
    // processes them when it starts. The plugin keeps one mark for each event and
    // asks here which of them it can remove.
    'signal/importPendingProfileEvents': async (_pluginId, params) => {
      const id = requireProfile(params as JsonObject);
      const sql = getMountedSql();
      const isElsewhere = isOpenElsewhere(id);
      if (!isElsewhere && (id !== mountedProfileId || !sql)) {
        throw new RpcError(ERR_INVALID_PARAMS, 'profile_id: not mounted');
      }
      const { event_ids: eventIds } = params as JsonObject;
      if (
        !Array.isArray(eventIds) ||
        eventIds.length > MAX_EVENT_IDS ||
        !eventIds.every(it => typeof it === 'string')
      ) {
        throw new RpcError(ERR_INVALID_PARAMS, 'event_ids: invalid');
      }
      const getWaiting = async () =>
        isElsewhere
          ? getWaitingElsewhere(id)
          : ((await sql?.sqlRead('peekUnprocessed')) ?? []).map(row => row.id);
      const waiting = new Set(eventIds.length > 0 ? await getWaiting() : []);
      const imported = eventIds.filter(it => !waiting.has(it));
      const remaining = eventIds.length - imported.length;
      audit(
        `signal/importPendingProfileEvents: profile_id=${id} imported=${imported.length} remaining=${remaining}`
      );
      return { imported, remaining };
    },

    'signal/updateShellState': async (_pluginId, params) => {
      const id = requireProfile(params as JsonObject);
      const { unread_count: count } = params as JsonObject;
      if (typeof count === 'number' && Number.isInteger(count) && count >= 0) {
        unreadCounts.set(id, count);
      }
      onShellStateChanged();
      return { updated: true };
    },

    // `action` is a plugin call like that of a button; a click on the
    // notification runs it.
    'signal/showNotification': async (pluginId, params) => {
      const { title, body, action } = params as JsonObject;
      const id = requireProfile(params as JsonObject);
      const call = pluginCallSchema.optional().safeParse(action);
      if (typeof title !== 'string' || typeof body !== 'string') {
        throw new RpcError(ERR_INVALID_PARAMS, 'title, body: must be text');
      }
      if (!call.success) {
        throw new RpcError(ERR_INVALID_PARAMS, 'action: invalid');
      }
      if (!Notification.isSupported()) {
        return { shown: false };
      }
      const notification = new Notification({
        title: title.slice(0, MAX_TITLE_LENGTH),
        body: body.slice(0, MAX_NOTIFICATION_LENGTH),
      });
      notification.on('click', () => {
        audit(`notification clicked profile_id=${id}`);
        if (call.data == null) {
          const [window] = BrowserWindow.getAllWindows();
          window?.show();
          window?.focus();
        } else {
          onNotificationClick(
            pluginId,
            call.data.method,
            call.data.params ?? {}
          );
        }
      });
      notifications.get(id)?.close();
      notifications.set(id, notification);
      notification.show();
      audit(`signal/showNotification: profile_id=${id}`);
      return { shown: true };
    },
  };

  return {
    handlers,
    getUnreadCount: () =>
      [...unreadCounts]
        .filter(([id]) => id !== mountedProfileId)
        .reduce((sum, [, count]) => sum + count, 0),
    closeProfile,
    closePlugin: async pluginId => {
      const unused = [...receivers].filter(
        ([, plugins]) => plugins.delete(pluginId) && plugins.size === 0
      );
      await Promise.all(unused.map(([id]) => closeProfile(id)));
    },
    closeAll: async () => {
      isClosed = true;
      await transportHost.closeAll();
    },
  };
}
