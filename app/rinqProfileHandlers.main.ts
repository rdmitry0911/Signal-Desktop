// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Generic `signal/*` profile methods for plugins. They list and add profile
// directories, read and write their metadata, link the open profile, and ask for
// a relaunch into another one. When and why to do that is decided by the plugin.

import { randomBytes } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { LinkState } from '../ts/types/PluginSurface.std.js';
import {
  PRIMARY_PROFILE_ID,
  createProfile,
  getProfileDir,
  isValidProfileId,
  profileExists,
  readPointer,
  readProfileConfig,
  updateProfileConfig,
  writePointer,
  writeRemount,
} from '../ts/util/rinqProfileSelection.node.js';
import type { PluginAccount } from './PluginAccount.main.js';
import {
  ERR_INVALID_PARAMS,
  RpcError,
  type JsonValue,
  type SignalHandlerMap,
} from './SPPDispatcher.main.js';

type JsonObject = { [key: string]: JsonValue };

export type ProfileHandlerOptions = Readonly<{
  /** The `multi-profile` directory. */
  root: string;
  mountedProfileId: string;
  /** The account in the mounted profile. */
  account: PluginAccount;
  /** Restart the app; called after the answer has been returned. */
  relaunch: () => void;
  /** Already on the requested profile, so there is nothing to restart. */
  onAlreadyMounted: (reason: string) => void;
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
  relaunch,
  onAlreadyMounted,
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
    const status = id === mountedProfileId ? account.status : undefined;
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
      return { profile_id: id, directory: getProfileDir(root, id) };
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

    // There is no import into the database yet. The files stay where they are,
    // because an event must not be deleted before it is durably imported.
    'signal/importPendingProfileEvents': async (_pluginId, params) => {
      const id = requireProfile(params);
      const files = await readdir(
        join(getProfileDir(root, id), 'pending')
      ).catch(() => []);
      const remaining = files.filter(name => name.endsWith('.json')).length;
      audit(
        `signal/importPendingProfileEvents: profile_id=${id} imported=0 remaining=${remaining} (import not implemented)`
      );
      return { imported: 0, remaining, supported: false };
    },
  };
}
