// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Shared by the rinq-desktop-mp*-harness scripts. These are module tests, not
// e2e runs: the plugin runs in this process, `electron` is a stub and a restart
// is only simulated. The host side is the real code: GrantStore with signed
// tokens, grant renewal, SPPDispatcher, the profile handlers and the audit log.

const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { pathToFileURL } = require('node:url');

const DESKTOP_ROOT = path.resolve(__dirname, '..');
const PLUGIN_ID = 'org.rinq.multi-profile';
const DEFAULT_BUNDLE = path.join(
  DESKTOP_ROOT,
  '../rinq-multiprofile-plugin/desktop/src/index.mjs'
);

function parseArgs() {
  const args = {};
  for (let i = 2; i < process.argv.length; i += 2) {
    const name = process.argv[i].replace(/^--/, '');
    args[name.replace(/-(\w)/g, (_, c) => c.toUpperCase())] =
      process.argv[i + 1];
  }
  if (!args.runtimeRoot) {
    throw new Error('--runtime-root is required');
  }
  return args;
}

function stubElectron(userData, appPath) {
  const stub = new Module('electron-stub', null);
  stub.exports = {
    app: { getAppPath: () => appPath, getPath: () => userData, on() {} },
    Notification: { isSupported: () => false },
  };
  stub.loaded = true;
  Module._cache[Module._resolveFilename('electron', module)] = stub;
}

/** Two connected ends that deliver asynchronously, like a MessagePort. */
function createPorts() {
  const make = () => ({
    listeners: [],
    peer: null,
    on(event, callback) {
      if (event === 'message') {
        this.listeners.push(callback);
      }
    },
    start() {},
    postMessage(data) {
      setImmediate(() => this.peer.listeners.forEach(l => l({ data })));
    },
  });
  const [a, b] = [make(), make()];
  a.peer = b;
  b.peer = a;
  return [a, b];
}

let starts = 0;

/** Starts host and plugin once, with the profile that the pointer names. */
async function startHost({
  root,
  bundle = DEFAULT_BUNDLE,
  config = {},
  grantTtlMs,
  // Capabilities for which the user gave no grant.
  withoutGrants = [],
  wrapHandlers = handlers => handlers,
}) {
  stubElectron(root, path.join(root, 'no-app'));
  const load = file => require(path.join(DESKTOP_ROOT, file));
  const { GrantStore } = load('app/GrantStore.main.js');
  const { PluginAuditLog } = load('app/PluginAuditLog.main.js');
  const { startGrantRenewal } = load('app/PluginLifecycle.main.js');
  const { SPPDispatcher } = load('app/SPPDispatcher.main.js');
  const { createProfileHandlers } = load('app/rinqProfileHandlers.main.js');
  const { createTransportHandlers } = load(
    'app/rinqTransportHandlers.main.js'
  );
  const { PluginAccount } = load('app/PluginAccount.main.js');
  const selection = load('ts/util/rinqProfileSelection.node.js');

  const mounted = selection.readPointer(root) ?? 'default';
  process.env.RINQ_PLUGIN_PROFILES_DIR = path.join(root, 'profiles');
  const auditLog = new PluginAuditLog();
  const audit = detail =>
    auditLog.append({
      plugin_id: 'host-substrate',
      outcome: 'lifecycle',
      detail,
    });
  // The file may hold entries of earlier runs.
  const auditStart = fs.existsSync(auditLog.path)
    ? fs.statSync(auditLog.path).size
    : 0;
  const calls = [];
  let relaunches = 0;

  // No database and no server here: every envelope counts as processed.
  const transports = createTransportHandlers({
    base: root,
    root,
    mountedProfileId: mounted,
    serverUrl: 'https://localhost:1',
    transportHost: {
      getAccount: async () => {
        throw new Error('no transport in this harness');
      },
      close: async () => {},
      closeAll: async () => {},
    },
    getMountedSql: () => ({ sqlRead: async () => [] }),
    onShellStateChanged: () => {},
    onNotificationClick: () => {},
    audit,
  });

  const handlers = Object.fromEntries(
    Object.entries(
      wrapHandlers({
        ...transports.handlers,
        ...createProfileHandlers({
          root,
          mountedProfileId: mounted,
          closeProfile: transports.closeProfile,
          // No window here, so its link state stays unknown.
          account: new PluginAccount({ startLinking: () => {} }),
          audit,
          relaunch: () => {
            relaunches += 1;
          },
          onAlreadyMounted: () => {},
        }),
      })
    ).map(([method, handler]) => [
      method,
      (pluginId, { grantToken: _, ...params }) => {
        calls.push({ method, params });
        return handler(pluginId, params);
      },
    ])
  );

  const [hostPort, pluginPort] = createPorts();
  const grants = new GrantStore();
  const dispatcher = new SPPDispatcher({
    pluginId: PLUGIN_ID,
    port: hostPort,
    grants,
    audit: auditLog,
    signalHandlers: handlers,
    isolationMode: 'harness-in-process',
  });
  const manifest = JSON.parse(
    fs.readFileSync(
      [path.dirname(bundle), path.dirname(path.dirname(bundle))]
        .map(dir => path.join(dir, 'signal_plugin.json'))
        .find(file => fs.existsSync(file))
    )
  );
  const renewal = startGrantRenewal({
    grants,
    plugin: {
      ...manifest,
      requests: Object.fromEntries(
        Object.entries(manifest.requests).filter(
          ([name]) => !withoutGrants.includes(name)
        )
      ),
    },
    send: (method, params) => dispatcher.notifyPlugin(method, params),
    ttlMs: grantTtlMs,
  });

  // A new query gives a new module instance, as a new process would.
  starts += 1;
  const plugin = await import(`${pathToFileURL(bundle)}?start=${starts}`);
  plugin.attachPort(pluginPort);
  const initialized = await dispatcher.sendToPlugin('plugin/initialize', {
    grantTokens: renewal.tokens,
    config,
  });

  return {
    audit,
    auditPath: auditLog.path,
    calls,
    initialized,
    mounted,
    renewal,
    selection,
    getRelaunches: () => relaunches,
    render: () =>
      dispatcher.sendToPlugin('plugin/renderUI', { slot: 'navigation.tab' }),
    act: (method, params = {}) =>
      dispatcher.sendToPlugin('plugin/onUIAction', {
        slot: 'navigation.tab',
        action_method: method,
        params,
      }),
    /** What the app does when the database of the profile is open. */
    async finishMount() {
      const remount = selection.readRemount(root);
      selection.clearRemount(root);
      audit(`profile mounted profile_id=${mounted}`);
      const params = {
        profile_id: remount?.target ?? mounted,
        ok: remount == null || remount.target === mounted,
        reason: remount?.reason ?? 'startup_mount',
      };
      audit(
        `plugin/onProfileRemountComplete profile_id=${params.profile_id} ok=${params.ok} reason=${params.reason}`
      );
      await dispatcher.sendToPlugin('plugin/onProfileRemountComplete', params);
    },
    readPointer: () => selection.readPointer(root),
    readAudit: () =>
      fs.readFileSync(auditLog.path).subarray(auditStart).toString('utf8'),
    stop: () => renewal.stop(),
  };
}

/** Real discovery on an empty plugin directory. */
async function runWithoutPlugin(root) {
  stubElectron(root, path.join(root, 'no-app'));
  const { discoverPlugins } = require(
    path.join(DESKTOP_ROOT, 'app/PluginDiscovery.main.js')
  );
  const plugins = await discoverPlugins();
  return { plugin_discovered: plugins.length > 0 };
}

function finish(args, result) {
  const json = JSON.stringify(result);
  if (args.descriptorOut) {
    fs.writeFileSync(args.descriptorOut, JSON.stringify(result, null, 2));
  }
  process.stdout.write(`${json}\n`);
  process.exit(0);
}

function run(main) {
  Promise.resolve()
    .then(() => main(parseArgs()))
    .catch(error => {
      process.stderr.write(`FATAL: ${error?.stack ?? JSON.stringify(error)}\n`);
      process.exit(6);
    });
}

module.exports = { finish, run, runWithoutPlugin, startHost };
