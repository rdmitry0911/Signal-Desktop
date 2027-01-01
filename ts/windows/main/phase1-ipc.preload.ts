// Copyright 2022 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { ipcRenderer as ipc } from 'electron';
import * as semver from 'semver';

import { parseIntWithFallback } from '../../util/parseIntWithFallback.std.ts';
import { ThemeType } from '../../types/Util.std.ts';
import { Environment } from '../../environment.std.ts';
import { drop } from '../../util/drop.std.ts';
import { createLogger } from '../../logging/log.std.ts';
import * as Errors from '../../types/errors.std.ts';

import { ConversationController } from '../../ConversationController.preload.ts';

const log = createLogger('phase1-ipc');

// We are comfortable doing this because we verified the type on the other side!
const { config } = window.SignalContext;

// Flags for testing
const Flags = {
  GV2_ENABLE_CHANGE_PROCESSING: true,
  GV2_ENABLE_PRE_JOIN_FETCH: true,
  GV2_ENABLE_SINGLE_CHANGE_PROCESSING: true,
  GV2_ENABLE_STATE_PROCESSING: true,
  GV2_MIGRATION_DISABLE_ADD: false,
  GV2_MIGRATION_DISABLE_INVITE: false,
};

window.Flags = Flags;

window.RETRY_DELAY = false;

window.ConversationController = new ConversationController();
window.platform = process.platform;
// Empty unless several accounts are in use, see getProfileLabel.
let accountLabel = '';
window.getAccountLabel = () => accountLabel;
window.getTitle = () => (accountLabel ? `${title} · ${accountLabel}` : title);
const updateAccountLabel = async () => {
  const old = window.getTitle();
  accountLabel = await ipc.invoke('plugins:get-account-label');
  // With the unread count behind it.
  if (document.title.startsWith(old)) {
    document.title = window.getTitle() + document.title.slice(old.length);
  }
};
ipc.on('plugins:changed', () => drop(updateAccountLabel()));
ipc.on('plugins:mute-call', () =>
  window.reduxActions?.calling?.setLocalAudio({ enabled: false })
);
drop(updateAccountLabel());

// On macOS only the process that was started first gets the clicks.
let elsewhere: { id: number; onclick: (() => unknown) | null } | undefined;
let nextNotificationId = 1;
const createNotificationElsewhere: typeof window.createNotificationElsewhere = (
  notificationTitle,
  { body }
) => {
  const id = nextNotificationId;
  nextNotificationId += 1;
  const notification = {
    id,
    onclick: null,
    close: () => ipc.send('plugins:notification-close', id),
  };
  elsewhere = notification;
  ipc.send('plugins:notification-show', { id, title: notificationTitle, body });
  return notification;
};
ipc.on('plugins:notification-click', (_event, id: unknown) => {
  if (elsewhere?.id === id) {
    elsewhere?.onclick?.();
  }
});
drop(
  (async () => {
    if (await ipc.invoke('plugins:are-notifications-elsewhere')) {
      window.createNotificationElsewhere = createNotificationElsewhere;
    }
  })()
);
window.getAppInstance = () => config.appInstance;
window.getVersion = () => config.version;
window.getBuildCreation = () => parseIntWithFallback(config.buildCreation, 0);
window.getBuildExpiration = () => config.buildExpiration;
window.getHostName = () => config.hostname;
window.getServerTrustRoots = () => config.serverTrustRoots;
window.getServerPublicParams = () => config.serverPublicParams;
window.getGenericServerPublicParams = () => config.genericServerPublicParams;
window.getBackupServerPublicParams = () => config.backupServerPublicParams;
window.getSfuUrl = () => config.sfuUrl;

let title = config.name;
if (config.environment !== Environment.PackagedApp) {
  title += ` - ${config.environment}`;
}
if (config.appInstance) {
  title += ` - ${config.appInstance}`;
}

if (config.theme === 'light') {
  window.initialTheme = ThemeType.light;
} else if (config.theme === 'dark') {
  window.initialTheme = ThemeType.dark;
}

window.isBeforeVersion = (toCheck, baseVersion) => {
  try {
    return semver.lt(toCheck, baseVersion);
  } catch (error) {
    log.error(
      `isBeforeVersion error: toCheck: ${toCheck}, baseVersion: ${baseVersion}`,
      Errors.toLogFormat(error)
    );
    return true;
  }
};
window.isAfterVersion = (toCheck, baseVersion) => {
  try {
    return semver.gt(toCheck, baseVersion);
  } catch (error) {
    log.error(
      `isBeforeVersion error: toCheck: ${toCheck}, baseVersion: ${baseVersion}`,
      Errors.toLogFormat(error)
    );
    return true;
  }
};

// We never do these in our code, so we'll prevent it everywhere
window.open = () => null;

// Playwright uses `eval` for `.evaluate()` API
if (config.ciMode !== 'full' && config.environment !== Environment.Test) {
  // oxlint-disable-next-line no-multi-assign, no-eval
  window.eval = global.eval = () => null;
}
