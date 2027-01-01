// Copyright 2017 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { app } from 'electron';

import { start } from './base_config.node.ts';
import config from './config.main.ts';
import * as Errors from '../ts/types/errors.std.ts';
import OS from '../ts/util/os/osMain.node.ts';
import {
  PRIMARY_PROFILE_ID,
  beginRemount,
  getProfileUserDataPath,
  getRequestedProfile,
  getProfilesRoot,
  selectProfile,
  setMountedProfile,
  usesProfiles,
} from '../ts/util/rinqProfileSelection.node.ts';

let userData: string | undefined;
// Use separate data directory for benchmarks & development
if (process.env.SIGNAL_TEST_INFRA_TEST) {
  // Signal-Test-Infra-Private uses this
  // Note: only storagePath from NODE_CONFIG, not local config files
  const { storagePath } = JSON.parse(config.util.getEnv('NODE_CONFIG')) as {
    storagePath?: string;
  };
  if (storagePath !== undefined) {
    userData = storagePath;
  } else {
    // oxlint-disable-next-line no-console
    console.info('skipping user data override for test');
  }
} else if (config.has('storagePath')) {
  userData = String(config.get('storagePath'));
} else if (config.has('storageProfile')) {
  userData = join(
    app.getPath('appData'),
    // oxlint-disable-next-line typescript/restrict-template-expressions
    `${app.getName()}-${config.get('storageProfile')}`
  );
} else if (OS.isAppImage()) {
  userData = join(app.getPath('appData'), `${app.getName()} AppImage`);
}

if (userData !== undefined) {
  try {
    mkdirSync(userData, { recursive: true });
  } catch (error) {
    // oxlint-disable-next-line no-console
    console.error('Failed to create userData', Errors.toLogFormat(error));
  }

  app.setPath('userData', userData);
}

// A plugin may have selected another profile, which stays selected without it.
// Everything below, and the rest of the app, only sees the data directory of that
// one profile.
const baseUserData = app.getPath('userData');
setMountedProfile(baseUserData, PRIMARY_PROFILE_ID);
// Only the first process starts others, and they end with it.
const requestedProfile = getRequestedProfile(baseUserData, process.argv);
if (requestedProfile != null && !process.connected) {
  // It ended already, or this is a copied command line.
  app.exit(1);
}
if (requestedProfile != null) {
  // One more account at the same time. `main` takes the lock of this directory, so
  // each account is open once, and starting it again shows its window.
  const path = getProfileUserDataPath(baseUserData, requestedProfile);
  setMountedProfile(baseUserData, requestedProfile, { isAdditional: true });
  mkdirSync(path, { recursive: true, mode: 0o700 });
  app.setPath('userData', path);
} else if (
  usesProfiles(baseUserData) &&
  // Take the lock while still in the shared directory, so that there is one
  // running instance for all profiles. `main` asks again: it then keeps this
  // lock, or quits if we did not get it.
  (process.mas || app.requestSingleInstanceLock())
) {
  beginRemount(getProfilesRoot(baseUserData));
  const { id, userDataPath } = selectProfile(baseUserData);
  setMountedProfile(baseUserData, id);
  if (id !== PRIMARY_PROFILE_ID) {
    mkdirSync(userDataPath, { recursive: true, mode: 0o700 });
    app.setPath('userData', userDataPath);
  }
}

// Use console.log because logger isn't fully initialized yet
// oxlint-disable-next-line no-console
console.log(`userData: ${app.getPath('userData')}`);

const userDataPath = app.getPath('userData');
const targetPath = join(userDataPath, 'config.json');

export const userConfig = start({
  name: 'user',
  targetPath,
  throwOnFilesystemErrors: true,
});

export const get = userConfig.get.bind(userConfig);
export const remove = userConfig.remove.bind(userConfig);
export const set = userConfig.set.bind(userConfig);
