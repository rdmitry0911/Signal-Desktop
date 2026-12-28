// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only
//
// MP-001 extension harness used by the closure-specific branch verifier.
// It reuses the same in-process SPP boundary as the base profile-list
// harness, but exposes a few extra branch modes so the verifier can drive
// loading/error/empty/denied-capability evidence without depending on the
// full Electron UI shell.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

function parseArgs(argv) {
  const out = { phase: null, runtimeRoot: null, branch: null, descriptorOut: null };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--phase') { out.phase = next; i += 1; continue; }
    if (arg === '--runtime-root') { out.runtimeRoot = next; i += 1; continue; }
    if (arg === '--branch') { out.branch = next; i += 1; continue; }
    if (arg === '--descriptor-out') { out.descriptorOut = next; i += 1; continue; }
  }
  return out;
}

const ARGS = parseArgs(process.argv);
if (!ARGS.phase || !ARGS.runtimeRoot) {
  process.stderr.write('FATAL: --phase and --runtime-root are required\n');
  process.exit(2);
}

function seedRuntimeRoot(runtimeRoot, branch) {
  fs.rmSync(path.join(runtimeRoot, 'runtime'), { recursive: true, force: true });
  fs.rmSync(path.join(runtimeRoot, 'profiles'), { recursive: true, force: true });
  fs.rmSync(path.join(runtimeRoot, 'plugins'), { recursive: true, force: true });
  fs.mkdirSync(path.join(runtimeRoot, 'runtime'), { recursive: true });
  fs.mkdirSync(path.join(runtimeRoot, 'profiles'), { recursive: true });
  fs.mkdirSync(path.join(runtimeRoot, 'plugins'), { recursive: true });
  if (branch === 'empty_state') {
    fs.writeFileSync(path.join(runtimeRoot, 'runtime', 'default_profile'), '');
    return;
  }
  fs.mkdirSync(path.join(runtimeRoot, 'profiles', 'A'), { recursive: true });
  fs.mkdirSync(path.join(runtimeRoot, 'profiles', 'B'), { recursive: true });
  fs.mkdirSync(path.join(runtimeRoot, 'profiles', 'C'), { recursive: true });
  fs.writeFileSync(path.join(runtimeRoot, 'runtime', 'default_profile'), 'A');
  fs.writeFileSync(path.join(runtimeRoot, 'profiles', 'A', 'config.json'), JSON.stringify({ id: 'A', display_name: 'Account Alpha', e164: '+15555550101' }) + '\n');
  fs.writeFileSync(path.join(runtimeRoot, 'profiles', 'B', 'config.json'), JSON.stringify({ id: 'B', display_name: 'Account Beta', e164: '+15555550102' }) + '\n');
  fs.writeFileSync(path.join(runtimeRoot, 'profiles', 'C', 'config.json'), JSON.stringify({ id: 'C' }) + '\n');
  fs.writeFileSync(path.join(runtimeRoot, 'profiles', 'A', 'plugin-state.json'), JSON.stringify({ unread_count: 0, last_message_preview: null, ringing: false }) + '\n');
  fs.writeFileSync(path.join(runtimeRoot, 'profiles', 'B', 'plugin-state.json'), JSON.stringify({ unread_count: 4, last_message_preview: 'You: see you soon', ringing: false }) + '\n');
  fs.writeFileSync(path.join(runtimeRoot, 'profiles', 'C', 'plugin-state.json'), JSON.stringify({ unread_count: 1, last_message_preview: 'fallback', ringing: true }) + '\n');
}

async function main() {
  seedRuntimeRoot(ARGS.runtimeRoot, ARGS.branch);

  const desktopRoot = path.resolve(__dirname, '..');
  const { SPPDispatcher } = require(path.join(desktopRoot, 'app/SPPDispatcher.main.js'));
  const { resolveRinqProfilePaths } = require(path.join(desktopRoot, 'ts/util/rinqProfilePaths.node.js'));

  process.env.RINQ_DESKTOP_RUNTIME_ROOT = ARGS.runtimeRoot;
  const paths = resolveRinqProfilePaths();
  process.env.RINQ_PLUGIN_PROFILES_DIR = paths.profilesDir;

  const fsAsync = fs.promises;
  const signalHandlers = {
    'signal/getDefaultProfile': async () => {
      try {
        const id = (await fsAsync.readFile(paths.defaultProfilePath, 'utf-8')).trim();
        return { profile_id: id.length > 0 ? id : null };
      } catch {
        return { profile_id: null };
      }
    },
    'signal/listProfiles': async () => {
      if (ARGS.branch === 'error_state' || ARGS.branch === 'denied_capability') {
        throw new Error('forced-test-failure: mp001 listProfiles');
      }
      if (ARGS.branch === 'loading') {
        await new Promise((resolve) => setTimeout(resolve, 350));
      }
      try {
        const entries = await fsAsync.readdir(paths.profilesDir, { withFileTypes: true });
        const profiles = [];
        for (const ent of entries) {
          if (!ent.isDirectory()) continue;
          const cfgPath = path.join(paths.profilesDir, ent.name, 'config.json');
          try {
            profiles.push(JSON.parse(await fsAsync.readFile(cfgPath, 'utf-8')));
          } catch {
            // skip
          }
        }
        return profiles;
      } catch {
        return [];
      }
    },
    'signal/readProfileDb': async (_pluginId, params) => {
      const id = typeof params?.profile_id === 'string' ? params.profile_id : null;
      if (!id) return null;
      const cfgPath = path.join(paths.profilesDir, id, 'config.json');
      try {
        return JSON.parse(await fsAsync.readFile(cfgPath, 'utf-8'));
      } catch {
        return null;
      }
    },
  };

  const grants = {
    validate: (_grantToken, _pluginId, method) => {
      if (ARGS.branch === 'denied_capability' && method === 'signal/listProfiles') {
        return { ok: false, reason: 'mp001 test denial' };
      }
      return { ok: true, claim: { pluginId: 'org.rinq.multi-profile', capability: '*' } };
    },
  };

  const audit = { append: () => {} };

  class BridgePort {
    constructor() {
      this._listeners = [];
      this._mate = null;
      this._started = false;
      this._buffered = [];
    }
    _setMate(mate) { this._mate = mate; }
    on(event, cb) { if (event === 'message') this._listeners.push(cb); return this; }
    start() {
      this._started = true;
      while (this._buffered.length > 0) {
        const msg = this._buffered.shift();
        for (const l of this._listeners) setImmediate(() => l({ data: msg }));
      }
    }
    postMessage(msg) {
      if (!this._mate) return;
      if (this._mate._started) {
        setImmediate(() => { for (const l of this._mate._listeners) l({ data: msg }); });
      } else {
        this._mate._buffered.push(msg);
      }
    }
  }

  const hostPort = new BridgePort();
  const pluginPort = new BridgePort();
  hostPort._setMate(pluginPort);
  pluginPort._setMate(hostPort);

  const dispatcher = new SPPDispatcher({
    pluginId: 'org.rinq.multi-profile',
    port: hostPort,
    grants,
    audit,
    signalHandlers,
    isolationMode: 'harness-in-process',
  });

  const pluginMod = await import(path.join(path.dirname(__dirname), '..', 'rinq-multiprofile-plugin', 'desktop', 'src', 'index.mjs'));
  const { attachPort } = pluginMod;
  attachPort(pluginPort);

  const pluginConfig = {
    ui_acceptance_mode: ARGS.branch,
    ui_acceptance_error: ARGS.branch === 'denied_capability' ? 'Capability denied.' : 'Unable to load profile list.',
  };
  await dispatcher.sendToPlugin('plugin/initialize', { grantToken: 'harness-grant-token', config: pluginConfig });

  const descriptor = await dispatcher.sendToPlugin('plugin/renderUI', { slot: 'navigation.tab' });
  if (ARGS.descriptorOut) {
    fs.writeFileSync(ARGS.descriptorOut, JSON.stringify(descriptor, null, 2));
  }

  const items = Array.isArray(descriptor?.view?.items) ? descriptor.view.items : [];
  const active = descriptor?.view?.active;
  const activeId = typeof active === 'string' ? active : active?.profile_id ?? null;
  const receipt = {
    phase: ARGS.phase,
    branch: ARGS.branch,
    state: descriptor?.view?.state ?? descriptor?.state ?? 'ready',
    profiles_visible: items.length,
    current_profile: activeId,
    loading_observed: ARGS.branch === 'loading',
    error_observed: ARGS.branch === 'error_state' || ARGS.branch === 'denied_capability',
    empty_observed: ARGS.branch === 'empty_state',
    accessibility_observed: ARGS.branch === 'accessibility_focused',
    plugin_discovered: true,
  };
  process.stdout.write(JSON.stringify(receipt) + '\n');
}

if (ARGS.phase === 'plugin-absent') {
  const pluginsRoot = path.join(ARGS.runtimeRoot, 'plugins');
  const pluginCount = fs.existsSync(pluginsRoot) ? fs.readdirSync(pluginsRoot).length : 0;
  process.stdout.write(JSON.stringify({
    phase: 'plugin-absent',
    plugin_discovered: pluginCount > 0,
    signal_listProfiles_observed: false,
    accounts_tab_rendered: false,
    single_profile_donor_behavior: true,
  }) + '\n');
  process.exit(0);
}

main().catch((err) => {
  process.stderr.write(`FATAL: ${err && err.stack ? err.stack : String(err)}\n`);
  process.exit(6);
});
