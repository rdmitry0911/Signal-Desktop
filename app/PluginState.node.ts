// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// The directories of one plugin, by its id and developer key: another developer
// never gets the state of the first one.
//
//   <base>/plugin-state/<id>-<key>      its own files; the only place it can write
//   <base>/plugin-exchange/<id>-<key>   files that the user brought in, written by
//                                       the host and read-only for the plugin
//
// Before there was a sandbox, plugins kept their files elsewhere. The first start
// moves them, so only the developer that the user has allowed gets them.

import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { createLogger } from '../ts/logging/log.std.ts';
import {
  getProfileDir,
  getProfilesRoot,
  isValidProfileId,
} from '../ts/util/rinqProfileSelection.node.ts';

const log = createLogger('PluginState');

const PROFILE_FILES = ['plugin-state.json', 'pending'];

/** Several processes run at the same time and clean up only after themselves. */
export function getInstanceDirectory(
  directory: string,
  instance: string | undefined
): string {
  return instance ? join(directory, `profile-${instance}`) : directory;
}

export type PluginDirectories = Readonly<{
  stateDir: string;
  /** Of this process only, as `exchangeDir`. */
  tmpDir: string;
  exchangeDir: string;
}>;

async function exists(path: string): Promise<boolean> {
  return (await lstat(path).catch(() => null)) != null;
}

/** Leaves the old place as it is when something fails. */
async function move(from: string, to: string): Promise<void> {
  const stats = await lstat(from).catch(() => null);
  if (!(stats?.isDirectory() || stats?.isFile()) || (await exists(to))) {
    return;
  }
  await mkdir(dirname(to), { recursive: true, mode: 0o700 });
  try {
    await rename(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') {
      throw error;
    }
    // Another file system. Appears in one step, also after a crash.
    const temporary = `${to}.moving`;
    await rm(temporary, { recursive: true, force: true });
    await cp(from, temporary, { recursive: true, verbatimSymlinks: true });
    await rename(temporary, to);
    await rm(from, { recursive: true });
  }
  log.info('moved the files of a plugin to its own directory');
}

async function adoptOldFiles(
  base: string,
  pluginId: string,
  stateDir: string,
  servesProfiles: boolean
): Promise<void> {
  const home = homedir();
  for (const directory of [
    join(home, '.local', 'state', 'signal-plugins'),
    join(home, 'Library', 'Application Support', 'signal-plugins'),
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await move(join(directory, pluginId), stateDir);
  }
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  if (!servesProfiles) {
    return;
  }
  const root = getProfilesRoot(base);
  const ids = await readdir(join(root, 'profiles')).catch(() => []);
  for (const id of ids.filter(isValidProfileId)) {
    for (const name of PROFILE_FILES) {
      // eslint-disable-next-line no-await-in-loop
      await move(
        join(getProfileDir(root, id), name),
        join(stateDir, 'profiles', id, name)
      );
    }
  }
}

/** Call only while the plugin does not run: it could swap what is prepared. */
export async function preparePluginDirectories({
  base,
  pluginId,
  developerKey,
  servesProfiles,
  instance,
}: {
  base: string;
  pluginId: string;
  developerKey: string;
  /** It receives for profiles that are not open. */
  servesProfiles: boolean;
  /** The profile, in a process that runs next to the first one. */
  instance?: string;
}): Promise<PluginDirectories> {
  const key = createHash('sha256')
    .update(Buffer.from(developerKey, 'base64url'))
    .digest('hex')
    .slice(0, 16);
  const name = `${pluginId}-${key}`;
  const stateDir = join(base, 'plugin-state', name);
  const exchangeDir = join(
    getInstanceDirectory(join(base, 'plugin-exchange'), instance),
    name
  );
  const tmpDir = join(stateDir, instance ? `tmp-${instance}` : 'tmp');
  if (!(await exists(stateDir))) {
    try {
      await adoptOldFiles(base, pluginId, stateDir, servesProfiles);
    } catch (error) {
      log.warn(`cannot move the old files of ${pluginId}: ${String(error)}`);
    }
  }
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  for (const directory of [exchangeDir, tmpDir]) {
    // eslint-disable-next-line no-await-in-loop
    await rm(directory, { recursive: true, force: true });
    // eslint-disable-next-line no-await-in-loop
    await mkdir(directory, { recursive: true, mode: 0o700 });
  }
  return { stateDir, tmpDir, exchangeDir };
}
