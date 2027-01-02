// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Connects the generic plugin host to the app: called once from
// app/main.main.ts. Without an installed plugin it does nothing. A failure here
// is logged and never stops the app.
//
// Reference doc: Signal-plugin/docs/rinq-desktop-plugin-runtime-contract.md.

import {
  BrowserWindow,
  Notification,
  app,
  dialog,
  ipcMain,
  powerMonitor,
} from 'electron';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { join } from 'node:path';
import config from './config.main.ts';

import { Environment, getEnvironment } from '../ts/environment.std.ts';
import { createLogger } from '../ts/logging/log.std.ts';
import type { MainSQL } from '../ts/sql/main.main.ts';
import type { LocalizerType } from '../ts/types/I18N.std.ts';
import * as Errors from '../ts/types/errors.std.ts';
import { backupAccountSchema } from '../ts/types/IsolatedBackup.std.ts';
import {
  pluginHostProgressSchema,
  LinkState,
  pluginCallEventSchema,
  pluginIncomingCallSchema,
  pluginOutgoingCallSchema,
  pluginAccountStatusSchema,
  pluginActionRequestSchema,
  pluginConsentSchema,
  pluginSurfaceRequestSchema,
  pluginWindowResultSchema,
  type PluginAccountStatus,
  type PluginSurface,
  type PluginWindowRequest,
  type PluginWindowResult,
  type PluginHostProgress,
  type ReportProgress,
} from '../ts/types/PluginSurface.std.ts';
import { drop } from '../ts/util/drop.std.ts';
import { appRelaunch } from '../ts/util/relaunch.main.ts';
import {
  clearRemount,
  getBaseUserDataPath,
  getMountedProfileId,
  getProfileLabel,
  getProfilesRoot,
  isAdditionalInstance,
  readPointer,
  readProfileConfig,
  readRemount,
  selectProfile,
  updateProfileConfig,
  writeRemount,
} from '../ts/util/rinqProfileSelection.node.ts';
import { isStaging } from '../ts/util/version.std.ts';
import { decryptHistoryKey } from './HistoryKey.main.ts';
import { PluginAccount } from './PluginAccount.main.ts';
import { PluginAuditLog } from './PluginAuditLog.main.ts';
import { PluginConsentStore } from './PluginConsentStore.node.ts';
import { PluginDialogs } from './PluginDialogs.main.ts';
import { findPluginDirectories } from './PluginDiscovery.main.ts';
import { PluginLifecycle } from './PluginLifecycle.main.ts';
import { PluginRegistry } from './PluginRegistry.node.ts';
import { ProfileTransportHost } from './ProfileTransportHost.main.ts';
import type { TransportSettings } from './ProfileTransportProcess.main.ts';
import type { JsonValue } from './SPPDispatcher.main.ts';
import { HistoryReader } from './historyReader.main.ts';
import {
  readIsolatedBackup,
  writeIsolatedBackup,
} from './IsolatedBackup.main.ts';
import { createBackupHandlers } from './pluginBackupHandlers.main.ts';
import { PluginExports } from './pluginExports.main.ts';
import {
  connectToFirstProcess,
  type ProfileChannel,
} from './ProfileChannel.node.ts';
import { ProfileWindows } from './ProfileWindows.node.ts';
import { PluginCalls } from './pluginCallHandlers.main.ts';
import {
  createFileHandlers,
  type FileDialogs,
} from './pluginFileHandlers.main.ts';
import {
  createHistoryHandlers,
  findSignalDesktop,
} from './pluginHistoryHandlers.main.ts';
import { createNetworkHandlers } from './pluginNetworkHandlers.main.ts';
import { createProfileHandlers } from './rinqProfileHandlers.main.ts';
import {
  MAX_DRAIN_BUDGET_MS,
  createTransportHandlers,
} from './rinqTransportHandlers.main.ts';

const log = createLogger('setupRinqPluginHost');

// Audit entries of the host itself, not of one plugin.
const HOST_PLUGIN_ID = 'host-substrate';
// Leave time for the answer to reach the plugin and the window.
const RELAUNCH_DELAY_MS = 200;

type OnMounted = (sql: MainSQL) => void;

type SetupOptions = Readonly<{
  /** Called only when a dialog opens; the texts are not loaded yet at the start. */
  getI18n: () => LocalizerType;
  getMainWindow: () => BrowserWindow | undefined;
  showWindow: (isFocused: boolean) => void;
  /** All windows of this process are hidden; can the user get them back? */
  canShowAgain: () => Promise<boolean>;
}>;

function sendToWindows(channel: string, ...args: Array<unknown>): void {
  for (const window of BrowserWindow.getAllWindows()) {
    window.webContents.send(channel, ...args);
  }
}

ipcMain.handle(
  'plugins:are-notifications-elsewhere',
  () => process.platform === 'darwin' && firstProcess != null
);
ipcMain.on('plugins:notification-show', (_event, value: unknown) => {
  firstProcess
    ?.call('notify', value)
    .catch(error => log.warn('notification', Errors.toLogFormat(error)));
});
ipcMain.on('plugins:notification-close', (_event, id: unknown) => {
  firstProcess?.call('closeNotification', id).catch(() => undefined);
});
ipcMain.handle('plugins:get-account-label', () =>
  getProfileLabel(
    getProfilesRoot(getBaseUserDataPath() ?? app.getPath('userData')),
    getMountedProfileId()
  )
);

const account = new PluginAccount({
  startLinking: () => sendToWindows('plugins:start-linking'),
});

let lifecycle: PluginLifecycle | undefined;
let onAccountChanged: (status: PluginAccountStatus) => void = () => undefined;

// Several accounts can be open, each in a process. In the first one `windows` looks
// after the others; in the others `firstProcess` leads to it.
let windows: ProfileWindows | undefined;
let firstProcess: ProfileChannel | undefined;
const QUIT_TIMEOUT_MS = 15_000;
const STAY_IN_FRONT_MS = 5_000;

let isToldToQuit = false;
let getWaitingMessages: (() => Promise<Array<string>>) | undefined;

// Plugins that look after all profiles run only in the first process. The others show
// the same pages and pass on what the user does there.
let surfacesElsewhere: ReadonlyArray<PluginSurface> = [];
const isElsewhere = ({ pluginId }: Readonly<{ pluginId: string }>) =>
  surfacesElsewhere.some(it => it.pluginId === pluginId);

async function updateSurfacesElsewhere(): Promise<void> {
  try {
    surfacesElsewhere = (await firstProcess?.call(
      'surfaces'
    )) as ReadonlyArray<PluginSurface>;
  } catch (error) {
    // An error that nobody handles would open a dialog, and this process could not end.
    log.warn('the first process does not answer', Errors.toLogFormat(error));
    return;
  }
  sendToWindows('plugins:changed');
}

ipcMain.handle('plugins:get-surfaces', () => [
  ...(lifecycle?.getSurfaces() ?? []),
  ...surfacesElsewhere,
]);
ipcMain.handle('plugins:get-packages', () => lifecycle?.getPackages() ?? []);
ipcMain.handle('plugins:consent', async (_event, value: unknown) => {
  const consent = pluginConsentSchema.parse(value);
  await lifecycle?.decide(consent);
  // An answer counts for all accounts, and at once.
  windows?.broadcast('consent', consent);
  await firstProcess?.call('consent', consent);
});
ipcMain.handle('plugins:render', (_event, value: unknown) => {
  const request = pluginSurfaceRequestSchema.parse(value);
  return isElsewhere(request)
    ? firstProcess?.call('render', request)
    : lifecycle?.renderSurface(request, getMountedProfileId());
});
ipcMain.handle('plugins:action', (_event, value: unknown) => {
  const request = pluginActionRequestSchema.parse(value);
  return isElsewhere(request)
    ? firstProcess?.call('action', request)
    : lifecycle?.runSurfaceAction(request);
});
ipcMain.handle('plugins:account-status', (_event, value: unknown) => {
  const status = pluginAccountStatusSchema.parse(value);
  account.update(status);
  onAccountChanged(status);
  firstProcess?.call('account', status).catch(() => undefined);
});

function getTransportSettings(): TransportSettings {
  const serverUrl = config.get<string>('serverUrl');
  const appVersion = app.getVersion();
  return {
    appPath: app.getAppPath(),
    appVersion,
    cdn0Url: config.get<string>('cdn.0'),
    certificateAuthority: config.get<string>('certificateAuthority'),
    environment: getEnvironment(),
    isIpv6Disabled: process.argv.includes('--disable-ipv6'),
    isPackaged: app.isPackaged,
    isStaging:
      getEnvironment() === Environment.Staging ||
      isStaging(appVersion) ||
      /staging/i.test(serverUrl),
    proxyUrl: process.env.HTTPS_PROXY || process.env.https_proxy,
    serverUrl,
    trustRoots: config.get<Array<string>>('serverTrustRoots'),
  };
}

const windowRequests = new Map<
  string,
  Readonly<{
    resolve: (result: PluginWindowResult) => void;
    onProgress: ReportProgress | undefined;
  }>
>();
ipcMain.handle('plugins:window-result', (_event, id: string, value) => {
  windowRequests.get(id)?.resolve(pluginWindowResultSchema.parse(value));
  windowRequests.delete(id);
});
ipcMain.on('plugins:window-progress', (_event, id: string, value) => {
  windowRequests.get(id)?.onProgress?.(pluginHostProgressSchema.parse(value));
});
function askWindow(
  request: PluginWindowRequest,
  onProgress?: ReportProgress
): Promise<PluginWindowResult> {
  return new Promise(resolve => {
    const id = randomUUID();
    windowRequests.set(id, { resolve, onProgress });
    sendToWindows('plugins:window-request', id, request);
  });
}

/** Nobody sees a question in a window that is behind others. */
function drawAttention(window: BrowserWindow | undefined): void {
  if (window == null || window.isFocused()) {
    return;
  }
  if (app.dock) {
    app.dock.bounce('critical'); // until the user comes
  } else {
    window.once('focus', () => window.flashFrame(false));
    window.flashFrame(true);
  }
}

const calls = new PluginCalls({ getHost: () => lifecycle, askWindow });
ipcMain.handle('plugins:call-incoming', (_event, call: unknown) => {
  return calls.announce(pluginIncomingCallSchema.parse(call));
});
ipcMain.handle('plugins:call-outgoing', (_event, call: unknown) => {
  return calls.takesOver(pluginOutgoingCallSchema.parse(call));
});
ipcMain.handle('plugins:call-event', (_event, event: unknown) => {
  calls.report(pluginCallEventSchema.parse(event));
});

const historyReader = new HistoryReader(
  app.getPath('userData'),
  readIsolatedBackup
);
ipcMain.handle(
  'plugins:read-history',
  (event, snapshotDir: string, readAccount: unknown) =>
    historyReader.read(
      snapshotDir,
      backupAccountSchema.parse(readAccount),
      (done, total) =>
        event.sender.send('plugins:read-history-progress', done, total)
    )
);
ipcMain.handle('plugins:remove-read-history', () => historyReader.clean());

function createFileDialogs({
  getI18n,
  getMainWindow,
}: SetupOptions): FileDialogs {
  const requireWindow = () => {
    const window = getMainWindow();
    if (window == null) {
      throw new Error('no window');
    }
    return window;
  };
  return {
    chooseFile: async (plugin, extensions) => {
      const title = getI18n()('icu:PluginFiles__open', { plugin });
      const { canceled, filePaths } = await dialog.showOpenDialog(
        requireWindow(),
        {
          title,
          message: title, // The only text that macOS shows.
          properties: ['openFile'],
          ...(extensions.length > 0 && {
            filters: [
              {
                name: extensions.map(it => `.${it}`).join(', '),
                // The systems know only the last part of `tar.gz`.
                extensions: [
                  ...new Set(extensions.map(it => it.split('.').at(-1) ?? it)),
                ],
              },
            ],
          }),
        }
      );
      return canceled ? null : (filePaths[0] ?? null);
    },
    chooseTarget: async (plugin, name) => {
      const title = getI18n()('icu:PluginFiles__save', { plugin });
      const { canceled, filePath } = await dialog.showSaveDialog(
        requireWindow(),
        {
          title,
          message: title,
          defaultPath: join(app.getPath('downloads'), name),
          properties: ['showOverwriteConfirmation', 'createDirectory'],
          showsTagField: false,
        }
      );
      return canceled ? null : filePath || null;
    },
  };
}

// What the first process knows about the accounts in the others.
const openAccounts = new Map<
  string,
  { status?: PluginAccountStatus; unreadCount?: number }
>();

function createWindows({
  getHost,
  noteAccount,
  beforeOpen,
  onOpened,
  onClosed,
  options,
}: Readonly<{
  getHost: () => PluginLifecycle;
  noteAccount: (profileId: string, status: PluginAccountStatus) => void;
  beforeOpen: (profileId: string) => Promise<void>;
  onOpened: (profileId: string) => void;
  onClosed: (profileId: string) => void;
  options: SetupOptions;
}>): ProfileWindows {
  const change = (
    id: string,
    changes: { status?: PluginAccountStatus; unreadCount?: number }
  ) => openAccounts.set(id, { ...openAccounts.get(id), ...changes });
  return new ProfileWindows({
    beforeOpen,
    onClosed,
    handlers: {
      opened: onOpened,
      surfaces: () =>
        getHost()
          .getSurfaces()
          .filter(it => getHost().servesProfiles(it.pluginId)),
      render: (id, request) =>
        getHost().renderSurface(pluginSurfaceRequestSchema.parse(request), id),
      action: (_id, request) =>
        getHost().runSurfaceAction(pluginActionRequestSchema.parse(request)),
      account: (id, value) => {
        const status = pluginAccountStatusSchema.parse(value);
        change(id, { status });
        noteAccount(id, status);
      },
      unread: (id, value) => {
        change(id, { unreadCount: z.number().int().min(0).parse(value) });
        sendToWindows('plugins:changed');
        windows?.broadcast('changed');
      },
      consent: async (_id, value) => {
        const consent = pluginConsentSchema.parse(value);
        await getHost().decide(consent);
        windows?.broadcast('consent', consent);
      },
      callStarted: id => {
        muteCall();
        windows?.broadcast('muteCall', undefined, id);
      },
      visible: () => quitIfNothingIsLeft(options),
      notify: (id, value) => showNotificationOf(id, value),
      closeNotification: (id, value) => closeNotificationOf(id, value),
      quitAll: () => app.quit(),
    },
  });
}

const notificationSchema = z.object({
  id: z.number(),
  title: z.string(),
  body: z.string().optional(),
});
const notificationsOfOthers = new Map<
  string,
  Readonly<{ id: number; notification: Notification }>
>();

function closeNotificationOf(profileId: string, id: unknown): void {
  const shown = notificationsOfOthers.get(profileId);
  if (shown?.id === id) {
    shown?.notification.close();
    notificationsOfOthers.delete(profileId);
  }
}

/** For an account in another process: macOS would not tell that one about a click. */
function showNotificationOf(profileId: string, value: unknown): void {
  const { id, title, body } = notificationSchema.parse(value);
  notificationsOfOthers.get(profileId)?.notification.close();
  const notification = new Notification({ title, body, silent: true });
  notification.on('click', () => {
    windows
      ?.call(profileId, 'notificationClicked', id)
      .catch(error =>
        log.warn('notification of', profileId, Errors.toLogFormat(error))
      );
  });
  notificationsOfOthers.set(profileId, { id, notification });
  notification.show();
}

/**
 * macOS activates the first process, which has shown the notification, up to twice within
 * the next seconds. After that it is the user who wants another window.
 */
function stayInFront(options: SetupOptions): void {
  const window = options.getMainWindow();
  let count = 0;
  const show = () => {
    count += 1;
    if (count === 2) {
      window?.off('blur', show);
    }
    options.showWindow(true);
  };
  window?.on('blur', show);
  setTimeout(() => window?.off('blur', show), STAY_IN_FRONT_MS);
}

/** In the process of one more account. */
function connect(options: SetupOptions): void {
  const quit = () => {
    isToldToQuit = true;
    app.quit();
  };
  firstProcess = connectToFirstProcess(
    {
      show: () => options.showWindow(true),
      notificationClicked: id => {
        options.showWindow(true);
        stayInFront(options);
        sendToWindows('plugins:notification-click', id);
      },
      quit,
      muteCall,
      changed: updateSurfacesElsewhere,
      consent: async value => {
        await lifecycle?.decide(pluginConsentSchema.parse(value));
      },
      waiting: async () => getWaitingMessages?.() ?? [],
    },
    () => {
      // Not app.exit: that ends the database thread in the middle of a query, which the
      // system reports as a crash. The database itself survives both.
      const end = () => process.kill(process.pid, 'SIGKILL');
      if (options.getMainWindow() == null) {
        end();
        return;
      }
      quit();
      // A window that is just starting does not answer when it is asked to close.
      setTimeout(end, QUIT_TIMEOUT_MS);
    }
  );
  app.on('before-quit', () => {
    // Quit means all of Rinq. To close one account there is a button.
    if (!isToldToQuit) {
      firstProcess?.call('quitAll').catch(() => undefined);
    }
  });
}

function muteCall(): void {
  sendToWindows('plugins:mute-call');
}

// All accounts use the same microphone. Who talks in one call must not be heard in
// another one that goes on; that call is not ended.
ipcMain.on('call-started', () => {
  firstProcess?.call('callStarted').catch(() => undefined);
  windows?.broadcast('muteCall');
});

/** A window was hidden. Without one, and without an icon, nobody could quit. */
async function quitIfNothingIsLeft(options: SetupOptions): Promise<void> {
  if (
    windows != null &&
    !windows.hasVisibleWindow() &&
    options.getMainWindow()?.isVisible() === false &&
    !(await options.canShowAgain())
  ) {
    app.quit();
  }
}

/** True when the window may be hidden, because the other accounts go on. */
export function isOneOfSeveral(): boolean {
  return (
    (firstProcess != null && !isToldToQuit) ||
    windows?.hasVisibleWindow() === true
  );
}

export function reportVisible(options: SetupOptions, isVisible: boolean): void {
  firstProcess?.call('visible', isVisible).catch(() => undefined);
  if (!isVisible) {
    drop(quitIfNothingIsLeft(options));
  }
}

export function reportUnread(count: number): void {
  firstProcess?.call('unread', count).catch(() => undefined);
}

/** Before the first process ends: the others use databases that it may open next. */
export async function closeOtherProfiles(): Promise<void> {
  await windows?.closeAll();
}

async function start(base: string, options: SetupOptions): Promise<OnMounted> {
  const root = getProfilesRoot(base);
  if ((await findPluginDirectories()).length === 0) {
    return () => clearRemount(root);
  }
  const registry = new PluginRegistry({
    findDirectories: findPluginDirectories,
    consents: new PluginConsentStore(join(base, 'plugins', 'consent.json')),
    base,
    instance: isAdditionalInstance() ? getMountedProfileId() : undefined,
  });

  const mountedProfileId = getMountedProfileId();
  drop(historyReader.clean());

  const auditLog = new PluginAuditLog();
  const audit = (detail: string) => {
    log.info(detail);
    auditLog.append({
      plugin_id: HOST_PLUGIN_ID,
      outcome: 'lifecycle',
      detail,
    });
  };

  // To all plugins, or to one that started later than the others.
  const notify = (
    method: string,
    params: { [key: string]: JsonValue },
    pluginId?: string
  ) => {
    if (pluginId == null) {
      lifecycle?.notifyAllPlugins(method, params);
    } else {
      lifecycle?.notifyPlugin(pluginId, method, params);
    }
  };

  const sendRemountComplete = (
    profileId: string,
    ok: boolean,
    reason: string,
    pluginId?: string
  ) => {
    audit(
      `plugin/onProfileRemountComplete profile_id=${profileId} ok=${ok} reason=${reason}`
    );
    notify(
      'plugin/onProfileRemountComplete',
      { profile_id: profileId, ok, reason },
      pluginId
    );
  };

  const sendWake = (reason: string, profileId?: string, pluginId?: string) => {
    audit(`plugin/onWake reason=${reason} profile_id=${profileId ?? 'all'}`);
    notify(
      'plugin/onWake',
      {
        reason,
        budget_ms: MAX_DRAIN_BUDGET_MS,
        current_profile_id: mountedProfileId,
        ...(profileId && { profile_id: profileId }),
      },
      pluginId
    );
  };

  const transportHost = new ProfileTransportHost({
    getSettings: getTransportSettings,
    onWake: (profileId, reason) => sendWake(reason, profileId),
  });
  let mountedSql: MainSQL | undefined;
  // What the plugins have to know about the mount, once per process. A plugin
  // that starts again later has already dealt with it.
  let mount = {
    profileId: mountedProfileId,
    ok: true,
    reason: 'startup_mount',
  };
  const informed = new Set<string>();
  const inform = (pluginId: string) => {
    const { profileId, ok, reason } = informed.has(pluginId)
      ? { profileId: mountedProfileId, ok: true, reason: 'startup_mount' }
      : mount;
    informed.add(pluginId);
    sendRemountComplete(profileId, ok, reason, pluginId);
    sendWake('app_start', undefined, pluginId);
  };
  const transports = createTransportHandlers({
    base,
    root,
    mountedProfileId,
    serverUrl: config.get<string>('serverUrl'),
    transportHost,
    getMountedSql: () => mountedSql,
    isOpenElsewhere: id => windows?.isOpen(id) === true,
    getWaitingElsewhere: async id =>
      z.array(z.string()).parse(await windows?.call(id, 'waiting')),
    onShellStateChanged: () => sendToWindows('plugins:changed'),
    onNotificationClick: (...args) => lifecycle?.runNotificationAction(...args),
    audit,
  });

  const relaunch = async () => {
    // The next process opens one of the databases that are in use here.
    await Promise.all([transports.closeAll(), windows?.closeAll()]);
    audit(`relaunch to change the profile, mounted=${mountedProfileId}`);
    appRelaunch();
    app.quit();
  };

  const dialogs = new PluginDialogs();
  const exports = new PluginExports(id => host.getDirectories(id));
  const sendProgress = (
    pluginId: string,
    method: string,
    progress: PluginHostProgress
  ) => {
    if (progress.waiting_for === 'user') {
      drawAttention(options.getMainWindow());
    }
    host.notifyPlugin(pluginId, 'plugin/onHostProgress', {
      method,
      ...progress,
    });
  };
  const onCopied = (id: string, method: string, size: number) =>
    auditLog.append({
      plugin_id: id,
      outcome: 'lifecycle',
      method,
      detail: `size=${size}`,
    });
  const host: PluginLifecycle = new PluginLifecycle({
    registry,
    audit: auditLog,
    signalHandlers: {
      ...transports.handlers,
      ...createBackupHandlers({
        account,
        exports,
        askWindow,
        sendProgress,
        getDirectories: id => host.getDirectories(id),
        getPluginName: id => registry.getName(id),
      }),
      ...createNetworkHandlers({ registry, dialogs, askWindow }),
      ...createFileHandlers({
        dialogs,
        fileDialogs: createFileDialogs(options),
        getName: id => registry.getName(id),
        getDirectories: id => host.getDirectories(id),
        onCopied,
      }),
      ...createHistoryHandlers({
        account,
        dialogs,
        exports,
        askWindow,
        decryptKey: decryptHistoryKey,
        findProfile: () => findSignalDesktop(app.getPath('appData')),
        getDirectories: id => host.getDirectories(id),
        getName: id => registry.getName(id),
        onCopied,
        sendProgress,
        writeBackup: writeIsolatedBackup,
      }),
      ...calls.signalHandlers,
      ...createProfileHandlers({
        root,
        mountedProfileId,
        account,
        audit,
        onProfilesChanged: () => {
          sendToWindows('plugins:changed');
          windows?.broadcast('changed');
        },
        closeProfile: transports.closeProfile,
        windows: {
          isOpen: id => windows?.isOpen(id) === true,
          getStatus: id => openAccounts.get(id)?.status,
          getUnreadCount: id => openAccounts.get(id)?.unreadCount ?? 0,
          open: async (id, isFocused) => {
            if (id === mountedProfileId) {
              options.showWindow(isFocused);
            } else {
              await windows?.open(id);
            }
          },
          close: async id => windows?.close(id),
        },
        relaunch: () => {
          setTimeout(() => drop(relaunch()), RELAUNCH_DELAY_MS);
        },
        onAlreadyMounted: reason =>
          sendRemountComplete(mountedProfileId, true, reason),
      }),
    },
    onSurfacesChanged: () => {
      sendToWindows('plugins:changed');
      windows?.broadcast('changed');
    },
    onStarted: pluginId => {
      // Otherwise it is told when the profile is open.
      if (mountedSql != null) {
        inform(pluginId);
      }
    },
    onUserAction: pluginId => dialogs.noteClick(pluginId),
    // Nothing goes on receiving for a plugin that may not run any more.
    onStopped: pluginId => transports.closePlugin(pluginId),
    getUnreadCount: transports.getUnreadCount,
  });
  lifecycle = host;
  const startPlugins = async () => {
    try {
      await registry.load();
      sendToWindows('plugins:changed');
      await host.startAll();
    } catch (error) {
      log.warn('plugins did not start', Errors.toLogFormat(error));
    }
  };
  let started: Promise<void> = Promise.resolve();
  const noteAccount = (profileId: string, status: PluginAccountStatus) => {
    const isLinked = status.state === LinkState.Linked;
    const { linked } = readProfileConfig(root, profileId);
    if (linked !== isLinked) {
      updateProfileConfig(root, profileId, { linked: isLinked });
    }
    // `linked` is on disk, so this also works after a crash during linking. It is
    // not false for an account that was linked before the plugin was installed.
    if (isLinked && linked === false) {
      const notifyLinked = async () => {
        await started;
        audit(`plugin/onDeviceLinked profile_id=${profileId}`);
        host.notifyAllPlugins('plugin/onDeviceLinked', {
          account_id: profileId,
          device_id: status.deviceId,
          user_number: status.number,
          status: 'linked',
        });
      };
      drop(notifyLinked());
    }
    sendToWindows('plugins:changed');
    windows?.broadcast('changed');
  };
  if (isAdditionalInstance()) {
    // The first process writes down the account of each profile.
    drop(updateSurfacesElsewhere());
  } else {
    onAccountChanged = status => noteAccount(mountedProfileId, status);
    windows = createWindows({
      getHost: () => host,
      noteAccount,
      beforeOpen: async id => transports.closeProfile(id),
      onOpened: id => sendRemountComplete(id, true, 'opened_next_to_others'),
      onClosed: id => {
        openAccounts.delete(id);
        sendToWindows('plugins:changed');
        windows?.broadcast('changed');
        sendWake('profile_closed', id);
      },
      options,
    });
  }
  powerMonitor.on('suspend', () => host.suspend());
  powerMonitor.on('resume', () => {
    host.resume();
    const wake = async () => {
      await transportHost.check();
      sendWake('resume');
    };
    drop(wake());
  });
  app.on('will-quit', () => transportHost.kill());
  started = startPlugins();
  if (isAdditionalInstance()) {
    return sql => {
      mountedSql = sql;
      getWaitingMessages = async () =>
        (await sql.sqlRead('peekUnprocessed')).map(row => row.id);
      audit(`profile mounted next to others profile_id=${mountedProfileId}`);
      host.getRunningIds().forEach(inform);
      firstProcess?.call('opened').catch(() => undefined);
    };
  }

  // The window does not wait for the plugins, with one exception: a switch went
  // wrong, or the pointer names a profile that is gone. A plugin may then repair
  // the pointer, before any profile data is opened.
  const remount = readRemount(root);
  const pointer = readPointer(root);
  if (
    remount?.state === 'failed' ||
    (pointer != null && pointer !== mountedProfileId)
  ) {
    await started;
    await host.preMountProfile(mountedProfileId);
  }
  const { id: target } = selectProfile(base);
  if (target !== mountedProfileId && remount == null) {
    audit(`relaunch before mount, from=${mountedProfileId} to=${target}`);
    writeRemount(root, { target, from: mountedProfileId, reason: 'pre_mount' });
    appRelaunch();
    app.exit();
    return new Promise(() => undefined); // Nothing may be opened any more.
  }

  return sql => {
    mountedSql = sql;
    clearRemount(root);
    audit(`profile mounted profile_id=${mountedProfileId}`);
    if (remount != null) {
      mount = {
        profileId: remount.target,
        ok: remount.target === mountedProfileId,
        reason: remount.reason,
      };
    }
    host.getRunningIds().forEach(inform);
  };
}

/**
 * Starts the plugins. Await the result before opening the database, and call
 * the returned function when the database is open.
 */
export async function setupRinqPluginHost(
  options: SetupOptions
): Promise<OnMounted> {
  const base = getBaseUserDataPath() ?? app.getPath('userData');
  if (isAdditionalInstance()) {
    connect(options);
  }
  try {
    return await start(base, options);
  } catch (error) {
    log.warn('plugin host setup failed', Errors.toLogFormat(error));
    return () => clearRemount(getProfilesRoot(base));
  }
}
