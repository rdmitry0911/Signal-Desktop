// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Chooses the data directory of the mounted profile before anything opens it.
//
//   <base>                                  upstream userData = profile `default`
//   <base>/multi-profile/runtime/default_profile   pointer to the mounted profile
//   <base>/multi-profile/profiles/<id>/data        userData of any other profile
//
// Without a plugin that may switch profiles, or without a pointer, the result
// is always <base>, exactly as upstream. Only generic mechanics live here.

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';

/** The data directory that existed before profiles did. Never moved or deleted. */
export const PRIMARY_PROFILE_ID = 'default';

const SWITCH_CAPABILITY = 'signal/setDefaultProfile';

let baseUserDataPath: string | undefined;
let mountedProfileId = PRIMARY_PROFILE_ID;

/** One path segment: no separators, no dots, no leading dash. */
export function isValidProfileId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/.test(id);
}

export function getProfilesRoot(base: string): string {
  return join(base, 'multi-profile');
}

export function getPointerPath(root: string): string {
  return join(root, 'runtime', 'default_profile');
}

/** Directory with the metadata of a profile. Throws on an unsafe id. */
export function getProfileDir(root: string, id: string): string {
  if (!isValidProfileId(id)) {
    throw new Error('invalid profile id');
  }
  return join(root, 'profiles', id);
}

/** True only for a real directory: a symlink could lead out of the root. */
export function profileExists(root: string, id: string): boolean {
  if (id === PRIMARY_PROFILE_ID) {
    return true;
  }
  if (!isValidProfileId(id)) {
    return false;
  }
  return [join(root, 'profiles'), getProfileDir(root, id)].every(path => {
    try {
      return lstatSync(path).isDirectory();
    } catch {
      return false;
    }
  });
}

/** Returns null when there is no usable pointer. */
export function readPointer(root: string): string | null {
  try {
    const id = readFileSync(getPointerPath(root), 'utf8').trim();
    return isValidProfileId(id) ? id : null;
  } catch {
    return null;
  }
}

/** Write to a temporary file and rename, so a crash leaves the old content. */
export function writeFileAtomic(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, content, { mode: 0o600, flush: true });
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

export function writePointer(root: string, id: string): void {
  if (!profileExists(root, id)) {
    throw new Error('unknown profile');
  }
  writeFileAtomic(getPointerPath(root), id);
}

// A switch that has been requested but not finished. If the first start of the
// new profile dies before it is mounted, the next start goes back to `from`.
export type Remount = Readonly<{
  target: string;
  from: string;
  reason: string;
  state?: 'started' | 'failed';
}>;

function getRemountPath(root: string): string {
  return join(root, 'runtime', 'remount.json');
}

export function readRemount(root: string): Remount | null {
  try {
    const value = JSON.parse(readFileSync(getRemountPath(root), 'utf8'));
    return isValidProfileId(value.target) &&
      isValidProfileId(value.from) &&
      typeof value.reason === 'string'
      ? value
      : null;
  } catch {
    return null;
  }
}

export function writeRemount(root: string, remount: Remount): void {
  writeFileAtomic(getRemountPath(root), JSON.stringify(remount));
}

export function clearRemount(root: string): void {
  rmSync(getRemountPath(root), { force: true });
}

/** Call once per start, while holding the single instance lock. */
export function beginRemount(root: string): void {
  const remount = readRemount(root);
  if (remount == null || remount.state === 'failed') {
    return;
  }
  if (remount.state === 'started' && profileExists(root, remount.from)) {
    writePointer(root, remount.from);
    writeRemount(root, { ...remount, state: 'failed' });
    return;
  }
  writeRemount(root, { ...remount, state: 'started' });
}

/** Is a plugin installed that asks for the right to switch profiles? */
export function hasProfilePlugin(pluginRoots: ReadonlyArray<string>): boolean {
  return pluginRoots.some(root => {
    if (!existsSync(root)) {
      return false;
    }
    return readdirSync(root).some(name => {
      try {
        const manifest = JSON.parse(
          readFileSync(join(root, name, 'signal_plugin.json'), 'utf8')
        );
        return Object.hasOwn(manifest.requests ?? {}, SWITCH_CAPABILITY);
      } catch {
        return false;
      }
    });
  });
}

export type SelectedProfile = Readonly<{ id: string; userDataPath: string }>;

/** False without a plugin or a pointer: then nothing differs from upstream. */
export function usesProfiles(
  base: string,
  pluginRoots: ReadonlyArray<string>
): boolean {
  return (
    existsSync(getPointerPath(getProfilesRoot(base))) &&
    hasProfilePlugin(pluginRoots)
  );
}

export function selectProfile(base: string): SelectedProfile {
  const primary = { id: PRIMARY_PROFILE_ID, userDataPath: base };
  const root = getProfilesRoot(base);
  const id = readPointer(root);
  if (id == null || id === PRIMARY_PROFILE_ID || !profileExists(root, id)) {
    return primary;
  }
  const userDataPath = join(getProfileDir(root, id), 'data');
  try {
    if (!lstatSync(userDataPath).isDirectory()) {
      return primary;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      return primary;
    }
  }
  return { id, userDataPath };
}

export function setMountedProfile(base: string, id: string): void {
  baseUserDataPath = base;
  mountedProfileId = id;
}

/** Undefined until `user_config` has selected a profile (unit tests, tools). */
export function getBaseUserDataPath(): string | undefined {
  return baseUserDataPath;
}

export function getMountedProfileId(): string {
  return mountedProfileId;
}
