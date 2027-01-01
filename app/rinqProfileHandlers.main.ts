// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Generic `signal/*` profile methods for plugins. They list and add profile
// directories, read and write their metadata, link the open profile, and ask for
// a relaunch into another one. When and why to do that is decided by the plugin.

import { randomBytes } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { LinkState } from '../ts/types/PluginSurface.std.ts';
import {
  PRIMARY_PROFILE_ID,
  createProfile,
  deleteProfile,
  getProfileDir,
  isValidProfileId,
  profileExists,
  readPointer,
  readProfileConfig,
  updateProfileConfig,
  writePointer,
  writeRemount,
} from '../ts/util/rinqProfileSelection.node.ts';
import type { PluginAccountStatus } from '../ts/types/PluginSurface.std.ts';
import type { PluginAccount } from './PluginAccount.main.ts';
import {
  ERR_INVALID_PARAMS,
  RpcError,
  type JsonValue,
  type SignalHandlerMap,
} from './SPPDispatcher.main.ts';

type JsonObject = { [key: string]: JsonValue };

export type ProfileHandlerOptions = Readonly<{
  /** The `multi-profile` directory. */
  root: string;
  mountedProfileId: string;
  /** The account in the mounted profile. */
  account: PluginAccount;
  /** The profiles that are open in processes of their own. */
  windows: Readonly<{
    isOpen: (profileId: string) => boolean;
    getStatus: (profileId: string) => PluginAccountStatus | undefined;
    getUnreadCount: (profileId: string) => number;
    open: (profileId: string, isFocused: boolean) => Promise<void>;
    close: (profileId: string) => Promise<void>;
  }>;
  /** Stop using the files of a profile that is not mounted. */
  closeProfile: (profileId: string) => Promise<void>;
  /** Restart the app; called after the answer has been returned. */
  relaunch: () => void;
  /** Already on the requested profile, so there is nothing to restart. */
  onAlreadyMounted: (reason: string) => void;
  /** A name, or which profiles there are. */
  onProfilesChanged: () => void;
  audit: (detail: string) => void;
}>;

const METADATA_FIELDS = ['display_name', 'account_name', 'avatar_path'];
const MAX_NAME_LENGTH = 256;

function getString(params: JsonValue, name: string): string | undefined {
  const value = (params as JsonObject | null)?.[name];
  return typeof value === 'string' ? value : undefined;
}

export function createProfileHandlers({
  root,
  mountedProfileId,
  account,
  windows,
  closeProfile,
  relaunch,
  onAlreadyMounted,
  onProfilesChanged,
  audit,
}: ProfileHandlerOptions): SignalHandlerMap {
  function requireProfile(params: JsonValue, name = 'profile_id'): string {
    const id = getString(params, name);
    if (!isValidProfileId(id) || !profileExists(root, id)) {
      throw new RpcError(ERR_INVALID_PARAMS, `${name}: unknown profile`);
    }
    return id;
  }

  function getAccountInfo(id: string): JsonObject {
    const { linked } = readProfileConfig(root, id);
    const status =
      id === mountedProfileId ? account.status : windows.getStatus(id);
    return {
      // Absent for a profile that has never been open while a plugin ran.
      ...(typeof linked === 'boolean' && { is_linked: linked }),
      ...(status && {
        is_linked: status.state === LinkState.Linked,
        link_state: status.state,
      }),
      ...(status?.state === LinkState.Failed && { link_error: status.error }),
      ...(status?.state === LinkState.Linked && {
        phone_number: status.number,
        profile_name: status.profileName,
      }),
    };
  }

  function getProfile(id: string): JsonObject {
    return {
      ...readProfileConfig(root, id),
      // Never taken from the file: these decide what a click acts on.
      id,
      profile_id: id,
      is_active: id === mountedProfileId,
      // It receives and shows its messages and calls itself.
      is_open: id === mountedProfileId || windows.isOpen(id),
      ...(windows.isOpen(id) && {
        open_unread_count: windows.getUnreadCount(id),
      }),
      is_primary: id === PRIMARY_PROFILE_ID,
      ...getAccountInfo(id),
    };
  }

  return {
    'signal/getDefaultProfile': async () => {
      return { profile_id: readPointer(root) ?? PRIMARY_PROFILE_ID };
    },

    'signal/listProfiles': async () => {
      const names = await readdir(join(root, 'profiles')).catch(() => []);
      const ids = names
        .filter(id => id !== PRIMARY_PROFILE_ID && profileExists(root, id))
        .sort();
      return [PRIMARY_PROFILE_ID, ...ids].map(getProfile);
    },

    'signal/getProfile': async (_pluginId, params) => {
      return getProfile(requireProfile(params));
    },

    'signal/readProfileDb': async (_pluginId, params) => {
      return getProfile(requireProfile(params));
    },

    'signal/updateProfileConfig': async (_pluginId, params) => {
      const id = requireProfile(params);
      const changes = Object.fromEntries(
        METADATA_FIELDS.flatMap(field => {
          const value = getString(params, field);
          return value === undefined ? [] : [[field, value]];
        })
      );
      updateProfileConfig(root, id, changes);
      onProfilesChanged();
      return { ok: true };
    },

    // The host chooses the id, so a plugin cannot ask for an unsafe or used one.
    'signal/createProfile': async (_pluginId, params) => {
      const name = getString(params, 'name')?.trim();
      if (!name || name.length > MAX_NAME_LENGTH) {
        throw new RpcError(ERR_INVALID_PARAMS, 'name: invalid');
      }
      const id = randomBytes(8).toString('hex');
      createProfile(root, id, { display_name: name, linked: false });
      audit(`signal/createProfile: created profile_id=${id}`);
      onProfilesChanged();
      return { profile_id: id, directory: getProfileDir(root, id) };
    },

    'signal/deleteProfile': async (_pluginId, params) => {
      const id = requireProfile(params);
      if (id === mountedProfileId || id === PRIMARY_PROFILE_ID) {
        throw new RpcError(ERR_INVALID_PARAMS, 'profile_id: cannot be deleted');
      }
      await windows.close(id);
      await closeProfile(id);
      deleteProfile(root, id);
      audit(`signal/deleteProfile: deleted profile_id=${id}`);
      onProfilesChanged();
      return { ok: true };
    },

    // Only the mounted profile has a running client that can be linked.
    'signal/linkDevice': async (_pluginId, params) => {
      const id = getString(params, 'account_id') ?? mountedProfileId;
      if (id !== mountedProfileId) {
        throw new RpcError(ERR_INVALID_PARAMS, 'account_id: not mounted');
      }
      const { url, expiresInMs } = await account.link();
      return {
        provisioning_url: url,
        qr_data: url,
        expires_in: Math.ceil(expiresInMs / 1000),
      };
    },

    'signal/setDefaultProfile': async (_pluginId, params) => {
      const id = requireProfile(params);
      writePointer(root, id);
      audit(`signal/setDefaultProfile: pointer set profile_id=${id}`);
      return { ok: true };
    },

    // Opens one more profile next to those that are open, in a window of its own, or
    // shows its window. `focus: false` leaves the keyboard where it is.
    'signal/openProfile': async (_pluginId, params) => {
      const id = requireProfile(params);
      const { focus } = params as JsonObject;
      await windows.open(id, focus !== false);
      audit(`signal/openProfile: profile_id=${id}`);
      return { ok: true };
    },

    'signal/closeProfile': async (_pluginId, params) => {
      const id = requireProfile(params);
      if (id === mountedProfileId) {
        throw new RpcError(ERR_INVALID_PARAMS, 'profile_id: is mounted');
      }
      await windows.close(id);
      audit(`signal/closeProfile: profile_id=${id}`);
      return { ok: true };
    },

    'signal/remountProfile': async (_pluginId, params) => {
      const target = requireProfile(params, 'target_profile_id');
      const reason = getString(params, 'reason') ?? 'manual_switch';
      audit(
        `signal/remountProfile request target_profile_id=${target} reason=${reason}`
      );
      writePointer(root, target);
      if (target === mountedProfileId) {
        onAlreadyMounted(reason);
        return { restart_required: false, initiated: true };
      }
      writeRemount(root, { target, from: mountedProfileId, reason });
      relaunch();
      return { restart_required: true, initiated: true };
    },
  };
}
