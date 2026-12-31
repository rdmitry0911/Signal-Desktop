// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// `rinq --isolated-backup --user-data-dir=<work directory>`: writes a backup of a copied
// profile with Signal's own code, or reads one into a new profile, without any network.
// IsolatedBackup.main.ts starts it below a sandbox of the system and sends the job over
// stdin; every answer is one line of JSON on stdout.
//
// The profile may be one of an account that other programs use, so nothing here may ever
// reach a server. The copy has no credentials any more, and this process first tries the
// network itself and ends if it is there.

import { mkdir } from 'node:fs/promises';
import { connect } from 'node:net';
import { networkInterfaces, release, version as getOsVersion } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { inspect } from 'node:util';
import { app, BrowserWindow, ipcMain, protocol } from 'electron';

import { Environment, setEnvironment } from '../ts/environment.std.js';
import { createLogger } from '../ts/logging/log.std.js';
import { MainSQL } from '../ts/sql/main.main.js';
import * as Errors from '../ts/types/errors.std.js';
import { HourCyclePreference } from '../ts/types/I18N.std.js';
import {
  isolatedBackupJobSchema,
  type IsolatedBackupJob,
  type IsolatedBackupMessage,
} from '../ts/types/IsolatedBackup.std.js';
import type { RendererConfigType } from '../ts/types/RendererConfig.std.js';
import OS from '../ts/util/os/osMain.node.js';
import { initialize as initializeAttachments } from './attachment_channel.main.js';
import { load as loadLocale } from './locale.node.js';

const EXIT_REFUSED = 78;
const CONNECT_TIMEOUT_MS = 5000;

const send = process.stdout.write.bind(process.stdout);
// Stdout is only for the answers.
process.stdout.write = process.stderr.write.bind(process.stderr);

app.commandLine.appendSwitch('use-mock-keychain');
app.dock?.hide();
setEnvironment(Environment.PackagedApp, false);
// For the size of a picture, as in main.main.ts. It has to run before the 'ready' event.
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'attachment',
    privileges: { standard: true, supportFetchAPI: true, stream: true },
  },
]);

const log = createLogger('IsolatedBackupMode');

function answer(message: IsolatedBackupMessage): Promise<void> {
  return new Promise(resolve => {
    send(`${JSON.stringify(message)}\n`, () => resolve());
  });
}

/** Whether a connection to a program on this computer that does listen is possible. */
function canConnect(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = connect({ host: '127.0.0.1', port });
    const end = (result: boolean) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => end(false));
    socket.on('connect', () => end(true));
    socket.on('error', () => end(false));
  });
}

async function hasNetwork(port: number): Promise<boolean> {
  // The sandbox of Linux has a network of its own, with nothing in it.
  const interfaces =
    process.platform === 'linux' ? Object.values(networkInterfaces()) : [];
  return (
    interfaces.some(list => list?.some(it => !it.internal)) || canConnect(port)
  );
}

function getConfig(): RendererConfigType {
  const userDataPath = app.getPath('userData');
  // Without an address of a server the window does not even make a client.
  const none = '';
  return {
    name: app.getName(),
    availableLocales: ['en'],
    resolvedTranslationsLocale: 'en',
    resolvedTranslationsLocaleDirection: 'ltr',
    hourCyclePreference: HourCyclePreference.UnknownPreference,
    preferredSystemLocales: ['en'],
    localeOverride: null,
    version: app.getVersion(),
    environment: Environment.PackagedApp,
    isMockTestEnvironment: false,
    ciMode: false,
    ciForceUnprocessed: false,
    devTools: false,
    buildCreation: 0,
    buildExpiration: 0,
    dnsFallback: [],
    disableIPv6: false,
    disableScreenSecurity: false,
    nodeVersion: process.versions.node,
    hostname: 'localhost',
    osRelease: release(),
    osVersion: getOsVersion(),
    appInstance: undefined,
    proxyUrl: undefined,
    reducedMotionSetting: false,
    theme: 'system',
    appStartInitialSpellcheckSetting: false,
    crashDumpsPath: join(userDataPath, 'crashes'),
    homePath: userDataPath,
    installPath: app.getAppPath(),
    userDataPath,
    isMainWindowFullScreen: false,
    isMainWindowMaximized: false,
    argv: undefined,

    challengeUrl: none,
    serverUrl: none,
    storageUrl: none,
    updatesUrl: none,
    resourcesUrl: none,
    cdnUrl0: none,
    cdnUrl2: none,
    cdnUrl3: none,
    certificateAuthority: none,
    contentProxyUrl: none,
    sfuUrl: none,
    registrationChallengeUrl: none,
    serverPublicParams: none,
    serverTrustRoots: [],
    stripePublishableKey: none,
    genericServerPublicParams: none,
    backupServerPublicParams: none,
    directoryConfig: { directoryUrl: none, directoryMRENCLAVE: none },
  };
}

type Wrapped = { ok: true; value: unknown } | { ok: false; error: Error };

/** A broken message may be left out, but not one that could not be read. */
let failedQuery: string | undefined;

/** What sql_channel.main.ts does, without the settings of this app. */
function handleSql(channel: string, call: (...args: Array<never>) => unknown) {
  ipcMain.handle(channel, async (_event, ...args): Promise<Wrapped> => {
    try {
      return { ok: true, value: await call(...(args as Array<never>)) };
    } catch (error) {
      failedQuery ??= Errors.toLogFormat(error);
      return { ok: false, error };
    }
  });
}

/** Everything that the window asks for while it loads. */
function provide(sql: MainSQL): void {
  const locale = loadLocale({
    hourCyclePreference: HourCyclePreference.UnknownPreference,
    isPackaged: app.isPackaged,
    localeDirectionTestingOverride: null,
    localeOverride: null,
    logger: log,
    preferredSystemLocales: ['en'],
  });
  const values: Record<string, unknown> = {
    'get-config': getConfig(),
    'locale-data': locale.messages,
    'locale-display-names': locale.localeDisplayNames,
    'country-display-names': locale.countryDisplayNames,
    'OS.getClassName': OS.getClassName(),
    'get-user-data-path': app.getPath('userData'),
    'native-theme:init': { shouldUseDarkColors: false },
  };
  for (const [channel, value] of Object.entries(values)) {
    ipcMain.on(channel, event => {
      // eslint-disable-next-line no-param-reassign
      event.returnValue = value;
    });
  }
  handleSql('sql-channel:read', sql.sqlRead.bind(sql));
  handleSql('sql-channel:write', sql.sqlWrite.bind(sql));
  ipcMain.handle('getMainWindowStats', () => ({
    isMaximized: false,
    isFullScreen: false,
  }));
  ipcMain.handle('getMenuOptions', () => ({
    development: false,
    devTools: false,
    includeSetup: false,
    isNightly: false,
    isProduction: true,
    platform: process.platform,
  }));
  ipcMain.handle('pause-sql-writes', () => sql.pauseWriteAccess());
  ipcMain.handle('resume-sql-writes', () => sql.resumeWriteAccess());
}

function openWindow(job: IsolatedBackupJob): Promise<IsolatedBackupMessage> {
  return new Promise(resolve => {
    const fail = (error: string) => resolve({ type: 'failed', error });
    ipcMain.on('isolated-backup:message', (_event, message) => {
      if (message.type === 'progress') {
        void answer(message);
      } else {
        resolve(message);
      }
    });
    ipcMain.handle('isolated-backup:get-job', () => job);
    const window = new BrowserWindow({
      show: false,
      skipTaskbar: true,
      webPreferences: {
        nodeIntegration: false,
        sandbox: false,
        contextIsolation: true,
        backgroundThrottling: false,
        additionalArguments: ['--isolated-backup'],
        preload: join(
          __dirname,
          app.isPackaged
            ? '../preload.wrapper.js'
            : '../ts/windows/main/preload.preload.js'
        ),
      },
    });
    window.webContents.on('preload-error', (_event, _path, error) =>
      fail(`the window did not load: ${inspect(error)}`)
    );
    window.webContents.on('console-message', ({ message }) =>
      process.stderr.write(`${message}\n`)
    );
    window.webContents.on('render-process-gone', (_event, { reason }) =>
      fail(`the window ended: ${reason}`)
    );
    window
      .loadFile(join(app.getAppPath(), 'isolated.html'))
      .catch(error => fail(String(error)));
  });
}

async function run(): Promise<void> {
  const lines = createInterface({ input: process.stdin });
  const [line] = await new Promise<[string]>(resolve => {
    lines.once('line', text => resolve([text]));
  });
  // The app has stopped this, or is gone.
  lines.on('close', () => app.exit(1));
  const job = isolatedBackupJobSchema.parse(JSON.parse(line));
  if (await hasNetwork(job.port)) {
    await answer({ type: 'failed', error: 'refused: there is a network' });
    app.exit(EXIT_REFUSED);
    return;
  }
  await answer({ type: 'isolated' });

  await app.whenReady();
  await mkdir(join(app.getPath('userData'), 'temp'), { recursive: true });
  const sql = new MainSQL();
  await sql.initialize({
    appVersion: app.getVersion(),
    configDir: app.getPath('userData'),
    key: job.key,
    logger: log,
  });
  provide(sql);
  initializeAttachments({ configDir: app.getPath('userData'), sql });
  let result = await openWindow(job);
  if (failedQuery != null) {
    result = { type: 'failed', error: `a query failed: ${failedQuery}` };
  }
  await answer(result);
  await sql.close(); // so that the database is one file
  app.exit(result.type === 'failed' ? 1 : 0);
}

run().catch(async error => {
  await answer({ type: 'failed', error: Errors.toLogFormat(error) });
  app.exit(1);
});
