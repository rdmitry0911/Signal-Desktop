// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Generic `signal/*` profile methods for plugins. They list the profile
// directories, read and write their metadata, and ask for a relaunch into
// another profile. When and why to do that is decided by the plugin.

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  PRIMARY_PROFILE_ID,
  getProfileDir,
  isValidProfileId,
  profileExists,
  readPointer,
  writeFileAtomic,
  writePointer,
  writeRemount,
} from '../ts/util/rinqProfileSelection.node.js';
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
  /** Restart the app; called after the answer has been returned. */
  relaunch: () => void;
  /** Already on the requested profile, so there is nothing to restart. */
  onAlreadyMounted: (reason: string) => void;
  audit: (detail: string) => void;
}>;

const METADATA_FIELDS = ['display_name', 'account_name', 'avatar_path'];

function getString(params: JsonValue, name: string): string | undefined {
  const value = (params as JsonObject | null)?.[name];
  return typeof value === 'string' ? value : undefined;
}

export function createProfileHandlers({
  root,
  mountedProfileId,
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

  async function readMetadata(id: string): Promise<JsonObject> {
    try {
      const path = join(getProfileDir(root, id), 'config.json');
      const value = JSON.parse(await readFile(path, 'utf8'));
      return value != null && typeof value === 'object' ? value : {};
    } catch {
      return {}; // The plugin shows a fallback label.
    }
  }

  async function getProfile(id: string): Promise<JsonObject> {
    return {
      ...(await readMetadata(id)),
      // Never taken from the file: these decide what a click acts on.
      id,
      profile_id: id,
      is_active: id === mountedProfileId,
      is_primary: id === PRIMARY_PROFILE_ID,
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
      return Promise.all([PRIMARY_PROFILE_ID, ...ids].map(getProfile));
    },

    'signal/getProfile': async (_pluginId, params) => {
      return getProfile(requireProfile(params));
    },

    'signal/readProfileDb': async (_pluginId, params) => {
      return getProfile(requireProfile(params));
    },

    'signal/updateProfileConfig': async (_pluginId, params) => {
      const id = requireProfile(params);
      const metadata = await readMetadata(id);
      for (const field of METADATA_FIELDS) {
        const value = getString(params, field);
        if (value !== undefined) {
          metadata[field] = value;
        }
      }
      writeFileAtomic(
        join(getProfileDir(root, id), 'config.json'),
        JSON.stringify(metadata)
      );
      return { ok: true };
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
