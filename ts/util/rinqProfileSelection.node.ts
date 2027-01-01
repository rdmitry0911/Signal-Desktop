// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Chooses the data directory of the mounted profile before anything opens it.
//
//   <base>                                  upstream userData = profile `default`
//   <base>/multi-profile/runtime/default_profile   pointer to the mounted profile
//   <base>/multi-profile/profiles/<id>/data        userData of any other profile
//
// Without a pointer the result is always <base>, exactly as upstream. Only a
// plugin writes the pointer, but it stays valid when the plugin is gone. Only
// generic mechanics live here.

import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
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

// Not a valid id, so never listed. Profiles that are being added or removed.
const NEW_PROFILE_PREFIX = '.new-';

let baseUserDataPath: string | undefined;
let mountedProfileId = PRIMARY_PROFILE_ID;
let isAdditional = false;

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

/** Its database and settings. Throws on an unsafe id. */
export function getProfileUserDataPath(base: string, id: string): string {
  return id === PRIMARY_PROFILE_ID
    ? base
    : join(getProfileDir(getProfilesRoot(base), id), 'data');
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

export type ProfileConfig = { [key: string]: string | boolean };

function getConfigPath(root: string, id: string): string {
  return join(getProfileDir(root, id), 'config.json');
}

/** Metadata for display. A damaged or missing file reads as empty. */
export function readProfileConfig(root: string, id: string): ProfileConfig {
  try {
    const value = JSON.parse(readFileSync(getConfigPath(root, id), 'utf8'));
    return value != null && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

export function updateProfileConfig(
  root: string,
  id: string,
  changes: ProfileConfig
): void {
  const config = { ...readProfileConfig(root, id), ...changes };
  writeFileAtomic(getConfigPath(root, id), JSON.stringify(config));
}

/**
 * Adds an empty profile. It appears with its metadata in one step, so a crash
 * leaves either a complete profile or none. Throws on an unsafe or used id.
 */
export function createProfile(
  root: string,
  id: string,
  config: ProfileConfig
): void {
  const target = getProfileDir(root, id);
  const profiles = dirname(target);
  mkdirSync(profiles, { recursive: true, mode: 0o700 });
  if (!lstatSync(profiles).isDirectory()) {
    throw new Error('profiles is not a directory');
  }
  for (const name of readdirSync(profiles)) {
    if (name.startsWith(NEW_PROFILE_PREFIX)) {
      rmSync(join(profiles, name), { recursive: true });
    }
  }
  if (
    id === PRIMARY_PROFILE_ID ||
    lstatSync(target, { throwIfNoEntry: false }) != null
  ) {
    throw new Error('profile exists');
  }
  const tmp = mkdtempSync(join(profiles, NEW_PROFILE_PREFIX));
  writeFileAtomic(join(tmp, 'config.json'), JSON.stringify(config));
  renameSync(tmp, target);
}

/** Removes a profile. It disappears in one step; the caller has closed it. */
export function deleteProfile(root: string, id: string): void {
  if (id === PRIMARY_PROFILE_ID || !profileExists(root, id)) {
    throw new Error('unknown profile');
  }
  const directory = getProfileDir(root, id);
  // `createProfile` removes what a crash leaves behind.
  const tmp = join(
    dirname(directory),
    `${NEW_PROFILE_PREFIX}${randomBytes(6).toString('hex')}`
  );
  renameSync(directory, tmp);
  rmSync(tmp, { recursive: true, force: true });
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

/**
 * Tells the windows and notifications of several accounts apart. Empty while there is
 * only one: then everything looks as in Signal.
 */
export function getProfileLabel(root: string, id: string): string {
  let others: Array<string>;
  try {
    others = readdirSync(join(root, 'profiles')).filter(
      it => it !== PRIMARY_PROFILE_ID && profileExists(root, it)
    );
  } catch {
    return '';
  }
  if (others.length === 0) {
    return '';
  }
  const { display_name: name, account_name: account } = readProfileConfig(
    root,
    id
  );
  return String(name || account || '').slice(0, 64);
}

const PROFILE_ARGUMENT = '--rinq-profile=';

export function getProfileArgument(id: string): string {
  return `${PROFILE_ARGUMENT}${id}`;
}

/**
 * The profile that this process has to open next to the first one, which has the
 * shared lock. Undefined for the first process, and for a profile that is not there.
 */
export function getRequestedProfile(
  base: string,
  argv: ReadonlyArray<string>
): string | undefined {
  const id = argv
    .find(it => it.startsWith(PROFILE_ARGUMENT))
    ?.slice(PROFILE_ARGUMENT.length);
  const root = getProfilesRoot(base);
  if (
    !isValidProfileId(id) ||
    id === PRIMARY_PROFILE_ID ||
    !profileExists(root, id) ||
    selectProfile(base).id === id
  ) {
    return undefined;
  }
  const data = lstatSync(getProfileUserDataPath(base, id), {
    throwIfNoEntry: false,
  });
  return data == null || data.isDirectory() ? id : undefined;
}

export type SelectedProfile = Readonly<{ id: string; userDataPath: string }>;

/** False until a plugin has switched for the first time. */
export function usesProfiles(base: string): boolean {
  return existsSync(getPointerPath(getProfilesRoot(base)));
}

export function selectProfile(base: string): SelectedProfile {
  const primary = { id: PRIMARY_PROFILE_ID, userDataPath: base };
  const root = getProfilesRoot(base);
  const id = readPointer(root);
  if (id == null || id === PRIMARY_PROFILE_ID || !profileExists(root, id)) {
    return primary;
  }
  const userDataPath = getProfileUserDataPath(base, id);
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

export function setMountedProfile(
  base: string,
  id: string,
  options: Readonly<{ isAdditional?: boolean }> = {}
): void {
  baseUserDataPath = base;
  mountedProfileId = id;
  isAdditional = options.isAdditional === true;
}

/**
 * True in a process that has one more account open next to the first process. Only
 * the first one switches, receives for closed accounts and repairs the pointer.
 */
export function isAdditionalInstance(): boolean {
  return isAdditional;
}

/** Undefined until `user_config` has selected a profile (unit tests, tools). */
export function getBaseUserDataPath(): string | undefined {
  return baseUserDataPath;
}

export function getMountedProfileId(): string {
  return mountedProfileId;
}
