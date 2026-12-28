// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Connects the generic plugin host to the app: called once from
// app/main.main.ts. Without an installed plugin it does nothing. A failure here
// is logged and never stops the app.
//
// Reference doc: Signal-plugin/docs/rinq-desktop-plugin-runtime-contract.md.

import { BrowserWindow, app, ipcMain, powerMonitor } from 'electron';
import { join } from 'node:path';

import { createLogger } from '../ts/logging/log.std.js';
import * as Errors from '../ts/types/errors.std.js';
import {
  pluginActionRequestSchema,
  pluginSurfaceRequestSchema,
} from '../ts/types/PluginSurface.std.js';
import { appRelaunch } from '../ts/util/relaunch.main.js';
import {
  clearRemount,
  getBaseUserDataPath,
  getMountedProfileId,
  getProfilesRoot,
  readRemount,
  selectProfile,
  writeRemount,
} from '../ts/util/rinqProfileSelection.node.js';
import { PluginAuditLog } from './PluginAuditLog.main.js';
import { discoverPlugins } from './PluginDiscovery.main.js';
import { PluginLifecycle } from './PluginLifecycle.main.js';
import { createProfileHandlers } from './rinqProfileHandlers.main.js';

const log = createLogger('setupRinqPluginHost');

// Audit entries of the host itself, not of one plugin.
const HOST_PLUGIN_ID = 'host-substrate';
// Leave time for the answer to reach the plugin and the window.
const RELAUNCH_DELAY_MS = 200;

type OnMounted = () => void;

let lifecycle: PluginLifecycle | undefined;

ipcMain.handle('plugins:get-surfaces', () => lifecycle?.getSurfaces() ?? []);
ipcMain.handle('plugins:render', (_event, request: unknown) => {
  return lifecycle?.renderSurface(pluginSurfaceRequestSchema.parse(request));
});
ipcMain.handle('plugins:action', (_event, request: unknown) => {
  return lifecycle?.runSurfaceAction(pluginActionRequestSchema.parse(request));
});

async function start(): Promise<OnMounted> {
  const plugins = await discoverPlugins();
  if (plugins.length === 0) {
    return () => undefined;
  }

  const base = getBaseUserDataPath() ?? app.getPath('userData');
  const root = getProfilesRoot(base);
  const mountedProfileId = getMountedProfileId();

  // Plugins read their own per-profile files below this directory.
  process.env.RINQ_PLUGIN_PROFILES_DIR = join(root, 'profiles');

  const auditLog = new PluginAuditLog();
  const audit = (detail: string) => {
    log.info(detail);
    auditLog.append({
      plugin_id: HOST_PLUGIN_ID,
      outcome: 'lifecycle',
      detail,
    });
  };

  const sendRemountComplete = (
    profileId: string,
    ok: boolean,
    reason: string
  ) => {
    audit(
      `plugin/onProfileRemountComplete profile_id=${profileId} ok=${ok} reason=${reason}`
    );
    lifecycle?.notifyAllPlugins('plugin/onProfileRemountComplete', {
      profile_id: profileId,
      ok,
      reason,
    });
  };

  const host = new PluginLifecycle({
    audit: auditLog,
    signalHandlers: createProfileHandlers({
      root,
      mountedProfileId,
      audit,
      relaunch: () => {
        setTimeout(() => {
          audit(`relaunch to change the profile, mounted=${mountedProfileId}`);
          appRelaunch();
          app.quit();
        }, RELAUNCH_DELAY_MS);
      },
      onAlreadyMounted: reason =>
        sendRemountComplete(mountedProfileId, true, reason),
    }),
    onSurfacesChanged: () => {
      for (const window of BrowserWindow.getAllWindows()) {
        window.webContents.send('plugins:changed');
      }
    },
  });
  lifecycle = host;
  powerMonitor.on('suspend', () => host.suspend());
  powerMonitor.on('resume', () => host.resume());
  await host.startAll(plugins);

  // A plugin may repair the pointer here, before any profile data is opened.
  const remount = readRemount(root);
  await host.preMountProfile(mountedProfileId);
  const { id: target } = selectProfile(base);
  if (target !== mountedProfileId && remount == null) {
    audit(`relaunch before mount, from=${mountedProfileId} to=${target}`);
    writeRemount(root, { target, from: mountedProfileId, reason: 'pre_mount' });
    appRelaunch();
    app.exit();
    return new Promise(() => undefined); // Nothing may be opened any more.
  }

  return () => {
    clearRemount(root);
    audit(`profile mounted profile_id=${mountedProfileId}`);
    if (remount == null) {
      sendRemountComplete(mountedProfileId, true, 'startup_mount');
    } else {
      sendRemountComplete(
        remount.target,
        remount.target === mountedProfileId,
        remount.reason
      );
    }
  };
}

/**
 * Starts the plugins. Await the result before opening the database, and call
 * the returned function when the database is open.
 */
export async function setupRinqPluginHost(): Promise<OnMounted> {
  try {
    return await start();
  } catch (error) {
    log.warn('plugin host setup failed', Errors.toLogFormat(error));
    return () => undefined;
  }
}
