// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Starts every plugin below the sandbox of the system: bubblewrap on Linux,
// sandbox-exec on macOS. A plugin gets its package (read-only), its own state
// directory, files that the user has brought in (read-only), one socket to the
// proxy of the host, and the libraries of the system. It gets no other file of
// the user, no network, no D-Bus and no display. There is no start without it.

import { execFile } from 'node:child_process';
import { lstatSync, readlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

import {
  PluginSandboxProblem,
  type PluginSandboxProblemInfo,
} from '../ts/types/PluginSurface.std.js';

const CHECK_TIMEOUT_MS = 5000;
const MAX_DETAIL_LENGTH = 300;

export type SandboxDirectories = Readonly<{
  pluginDir: string;
  stateDir: string;
  /** Files that the user brought in; the plugin cannot write here. */
  exchangeDir: string;
  /** Has only the socket of the proxy. */
  socketDir: string;
}>;

export type SandboxOptions = SandboxDirectories &
  Readonly<{
    program: string;
    args: ReadonlyArray<string>;
    /** Everything the plugin gets from the environment. */
    env: Readonly<Record<string, string>>;
    /** The files of this app, when it is the program: the plugin-host mode. */
    appPaths: ReadonlyArray<string>;
  }>;

export type SandboxCommand = Readonly<{
  file: string;
  args: Array<string>;
  env: NodeJS.ProcessEnv;
  cwd: string;
}>;

// ---- Linux

const BWRAP = 'bwrap';
// Chromium leaves about a hundred files and sockets of the app open for every program
// that Node starts: IndexedDB, Local Storage, the display. bubblewrap passes them on,
// so they are closed first. This needs bash, others know only descriptors up to 9.
const CLOSE_FILES_AND_START_BWRAP = `
for file in /proc/self/fd/*; do
  file=\${file##*/}
  if [ "$file" -gt 2 ]; then eval "exec $file>&-"; fi
done
exec ${BWRAP} "$@"`;
const getBwrap = (args: ReadonlyArray<string>) => ({
  file: 'bash',
  args: ['-c', CLOSE_FILES_AND_START_BWRAP, BWRAP, ...args],
  // Not the environment of the app: a helper of bubblewrap stays in the sandbox, and
  // the plugin can read what it was started with, whatever `--clearenv` clears.
  env: { PATH: process.env.PATH },
  cwd: '/',
});

// Links on most systems (`/lib` -> `usr/lib`), directories on others.
const SYSTEM_DIRECTORIES = ['/bin', '/sbin', '/lib', '/lib32', '/lib64'];
const SYSTEM_FILES = [
  '/etc/alternatives',
  '/etc/ca-certificates',
  '/etc/fonts',
  '/etc/ld.so.cache',
  '/etc/localtime',
  '/etc/pki',
  '/etc/ssl',
  // Distributions without /usr.
  '/gnu/store',
  '/nix/store',
  '/run/current-system',
];

function getSystemArgs(): Array<string> {
  const args = [
    '--unshare-all',
    '--die-with-parent',
    '--new-session',
    ...['--cap-drop', 'ALL'],
    '--clearenv',
    ...['--ro-bind-try', '/usr', '/usr'],
  ];
  for (const path of SYSTEM_DIRECTORIES) {
    const stats = lstatSync(path, { throwIfNoEntry: false });
    if (stats?.isSymbolicLink()) {
      args.push('--symlink', readlinkSync(path), path);
    } else if (stats?.isDirectory()) {
      args.push('--ro-bind', path, path);
    }
  }
  for (const path of SYSTEM_FILES) {
    args.push('--ro-bind-try', path, path);
  }
  args.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp');
  return args;
}

function getLinuxCommand(options: SandboxOptions): SandboxCommand {
  const { pluginDir, stateDir, exchangeDir, socketDir, appPaths } = options;
  const args = getSystemArgs();
  for (const path of [...appPaths, pluginDir, exchangeDir, socketDir]) {
    args.push('--ro-bind', path, path);
  }
  args.push('--bind', stateDir, stateDir);
  args.push('--remount-ro', '/'); // Has only the way to these directories.
  for (const [name, value] of Object.entries(options.env)) {
    args.push('--setenv', name, value);
  }
  args.push('--chdir', pluginDir, '--', options.program, ...options.args);
  return getBwrap(args);
}

// ---- macOS

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

// Not all: `kern.procargs2` gives the arguments and the environment of the other
// programs of the user. That one also works as long as `process-info*` is not
// denied by name, `(deny default)` does not count.
const KERNEL_VALUES = [
  'kern.argmax',
  'kern.bootargs',
  'kern.hostname', // Without it Electron does not start.
  'kern.hv_vmm_present',
  'kern.maxfilesperproc',
  'kern.ngroups',
  'kern.osproductversion',
  'kern.osrelease',
  'kern.ostype',
  'kern.osvariant_status',
  'kern.osversion',
  'kern.secure_kernel',
  'kern.usrstack64',
  'kern.version',
  'security.mac.lockdown_mode_state',
  'sysctl.proc_cputype',
];
// Without it Electron does not start. Everything else that the frameworks look up
// is not here, on purpose: the window server, the Keychain (SecurityServer), the
// clipboard, privacy permissions (tccd), sound, camera, and notifications.
const APP_SERVICES = ['com.apple.coreservices.launchservicesd'];
const COMMON_SERVICES = [
  'com.apple.logd',
  'com.apple.system.logger',
  'com.apple.system.notification_center',
  'com.apple.system.opendirectoryd.libinfo',
];

// A string of the profile language; the escapes are the same as in JSON.
const quote = (text: string) => JSON.stringify(text);
const subpaths = (paths: ReadonlyArray<string>) =>
  paths.map(path => `(subpath ${quote(path)})`).join(' ');
const literals = (paths: ReadonlyArray<string>) =>
  paths.map(path => `(literal ${quote(path)})`).join(' ');

function getAncestors(paths: ReadonlyArray<string>): Array<string> {
  const result = new Set<string>();
  for (const path of paths) {
    for (let it = dirname(path); it !== dirname(it); it = dirname(it)) {
      result.add(it);
    }
  }
  return [...result];
}

/** Exported for the test. All paths must be real paths, without links. */
export function getMacProfile({
  pluginDir,
  stateDir,
  exchangeDir,
  socketDir,
  appPaths,
}: SandboxDirectories & Pick<SandboxOptions, 'appPaths'>): string {
  const isApp = appPaths.length > 0;
  const services = [...COMMON_SERVICES, ...(isApp ? APP_SERVICES : [])];
  // A native plugin is one process, so that it can be ended for sure. Electron needs
  // its helpers.
  const code = isApp ? appPaths : [pluginDir];
  const own = [pluginDir, stateDir, exchangeDir];
  return `(version 1)
(deny default)
${isApp ? '(allow process-fork)' : ''}
(allow process-exec* ${subpaths(code)})
(deny process-info*)
(allow process-info* (target self))
(allow signal (target same-sandbox))
(allow sysctl-read
  (sysctl-name-prefix "hw.") (sysctl-name-prefix "machdep.")
  ${KERNEL_VALUES.map(it => `(sysctl-name ${quote(it)})`).join(' ')})
(allow file-read-metadata
  (literal "/") (literal "/etc") (literal "/tmp") (literal "/var")
  (literal "/private/etc") (literal "/private/var/db")
  ${literals(getAncestors([...own, ...code, join(socketDir, 'proxy.sock')]))})
(allow file-read* file-map-executable
  (subpath "/System/Library") (subpath "/System/Cryptexes")
  (subpath "/System/Volumes/Preboot/Cryptexes")
  (subpath "/usr/lib") (subpath "/usr/share")
  ${subpaths(code)})
(allow file-read*
  (literal "/") (literal "/dev/null") (literal "/dev/zero")
  (literal "/dev/random") (literal "/dev/urandom")
  (literal "/private/etc/localtime") (literal "/private/etc/ssl/cert.pem")
  (subpath "/private/etc/ssl/certs") (subpath "/private/var/db/timezone")
  ${subpaths(own)})
(allow file-write* (literal "/dev/null") (subpath ${quote(stateDir)}))
(allow network-outbound
  (literal ${quote(join(socketDir, 'proxy.sock'))}))
(allow mach-lookup ${services.map(it => `(global-name ${quote(it)})`).join(' ')})
${
  isApp
    ? `(allow mach-lookup mach-register
  (global-name-regex #"^org\\.chromium\\.")
  (global-name-regex #"\\.MachPortRendezvousServer\\."))
(allow ipc-posix-shm*)
(allow iokit-open-user-client
  (iokit-user-client-class "RootDomainUserClient"))`
    : ''
}
`;
}

function getMacCommand(options: SandboxOptions): SandboxCommand {
  return {
    file: SANDBOX_EXEC,
    args: ['-p', getMacProfile(options), options.program, ...options.args],
    env: options.env,
    cwd: options.pluginDir,
  };
}

// ---- The app itself without network; see IsolatedBackup.main.ts

export type IsolatedAppOptions = Readonly<{
  program: string;
  args: ReadonlyArray<string>;
  appPaths: ReadonlyArray<string>;
  /** The only place where it may write. All paths must be real paths, without links. */
  directory: string;
  /** What it may read besides, but not change. */
  readablePaths?: ReadonlyArray<string>;
  /** Such as `Europe/Paris`: the sandbox of Linux hides where the system has it. */
  timeZone: string;
}>;

/** Even a window that nobody sees needs a display on Linux. */
function getDisplay(): { args: Array<string>; env: Record<string, string> } {
  const { DISPLAY, WAYLAND_DISPLAY, XDG_RUNTIME_DIR, XAUTHORITY, HOME } =
    process.env;
  const screen = /^(?:unix)?:(\d+)/.exec(DISPLAY ?? '')?.[1];
  if (screen != null) {
    const socket = `/tmp/.X11-unix/X${screen}`;
    const authority = XAUTHORITY || join(HOME ?? '/', '.Xauthority');
    return {
      args: [
        ...['--ro-bind-try', socket, socket],
        ...['--ro-bind-try', authority, authority],
      ],
      env: { DISPLAY: `:${screen}`, XAUTHORITY: authority },
    };
  }
  if (WAYLAND_DISPLAY && XDG_RUNTIME_DIR) {
    const socket = resolve(XDG_RUNTIME_DIR, WAYLAND_DISPLAY);
    return {
      args: ['--ro-bind', socket, socket],
      env: { WAYLAND_DISPLAY: socket, XDG_RUNTIME_DIR: dirname(socket) },
    };
  }
  throw new Error('no display on this computer');
}

function getLinuxIsolatedCommand(options: IsolatedAppOptions): SandboxCommand {
  const display = getDisplay();
  const args = [...getSystemArgs(), ...display.args];
  for (const path of [...options.appPaths, ...(options.readablePaths ?? [])]) {
    args.push('--ro-bind', path, path);
  }
  args.push('--bind', options.directory, options.directory);
  const env = {
    ...display.env,
    HOME: options.directory,
    TZ: options.timeZone,
  };
  for (const [name, value] of Object.entries(env)) {
    args.push('--setenv', name, value);
  }
  const ozone = `--ozone-platform=${display.env.DISPLAY ? 'x11' : 'wayland'}`;
  args.push('--chdir', options.directory, '--', options.program);
  return getBwrap([...args, ...options.args, ozone]);
}

/** It is our own code, so this only takes away what it must not use by mistake. */
function getMacIsolatedCommand(options: IsolatedAppOptions): SandboxCommand {
  const profile = `(version 1)
(allow default)
(deny network*)
(deny mach-lookup
  (global-name "com.apple.nsurlsessiond")
  (global-name "com.apple.nsurlstorage-cache"))
(deny process-exec*)
(allow process-exec* ${subpaths(options.appPaths)})
(deny file-write*)
(allow file-write* (literal "/dev/null") ${subpaths([options.directory])})
`;
  return {
    file: SANDBOX_EXEC,
    args: ['-p', profile, options.program, ...options.args],
    env: {
      HOME: options.directory,
      TMPDIR: options.directory,
      TZ: options.timeZone,
    },
    cwd: options.directory,
  };
}

export function getIsolatedAppCommand(
  options: IsolatedAppOptions
): SandboxCommand {
  switch (process.platform) {
    case 'linux':
      return getLinuxIsolatedCommand(options);
    case 'darwin':
      return getMacIsolatedCommand(options);
    default:
      throw new Error(`no sandbox for ${process.platform}`);
  }
}

// ----

export function getSandboxCommand(options: SandboxOptions): SandboxCommand {
  switch (process.platform) {
    case 'linux':
      return getLinuxCommand(options);
    case 'darwin':
      return getMacCommand(options);
    default:
      throw new Error(`no sandbox for ${process.platform}`);
  }
}

/**
 * Tries the sandbox with a program that does nothing. Looking for the file is not
 * enough: a system can have bubblewrap and still forbid it to work.
 */
export async function checkSandbox(): Promise<PluginSandboxProblemInfo | null> {
  const run = promisify(execFile);
  const timeout = CHECK_TIMEOUT_MS;
  try {
    if (process.platform === 'darwin') {
      const args = ['-p', '(version 1)(allow default)', '/usr/bin/true'];
      await run(SANDBOX_EXEC, args, { timeout });
    } else {
      await run(BWRAP, ['--version'], { timeout });
      const { file, args, env, cwd } = getBwrap([
        ...getSystemArgs(),
        ...['--', '/usr/bin/env', 'true'],
      ]);
      await run(file, args, { env, cwd, timeout }).catch(error => {
        throw error.code === 'ENOENT' ? new Error('bash is missing') : error;
      });
    }
    return null;
  } catch (error) {
    const { code, stderr } = error as { code?: unknown; stderr?: string };
    return code === 'ENOENT'
      ? { problem: PluginSandboxProblem.Missing, detail: null }
      : {
          problem: PluginSandboxProblem.Failed,
          detail: (stderr || String(error)).trim().slice(0, MAX_DETAIL_LENGTH),
        };
  }
}
