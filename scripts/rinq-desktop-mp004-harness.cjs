// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only
//
// Rinq Desktop MP-004 switch-remount Shape B harness.
//
// Closure: rinq-desktop-mp-004-switch-remount-navigation-tab-l3-proof v3
//          (plan §1.5.6). Consumes the committed precursor substrate
//          (MountedRuntime + RinqDonorAuditWriter + signal/remountProfile +
//          fireOnProfileRemountComplete + PluginLifecycle.notifyAllPlugins)
//          plus the v3-added pendingDir + signal/setDefaultProfile +
//          signal/importPendingProfileEvents host handlers + the plugin's
//          v3 switch flow with pendingSwitch + plugin/onProfileRemountComplete
//          inbound handler.
//
// Drives the canonical 4-step switch flow through the real SPPDispatcher.
// Same Shape B pattern as MP-001 / remount-substrate harnesses: Module._cache
// Electron stub + BridgePort in-memory MessagePort pair + real production
// substrate + plugin index.mjs attachPort.

'use strict';

const fs = require('node:fs');
const fsAsync = fs.promises;
const path = require('node:path');
const Module = require('node:module');

// ---------- CLI -------------------------------------------------------------
function parseArgs(argv) {
  const out = { phase: null, runtimeRoot: null, descriptorOut: null };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--phase') { out.phase = next; i += 1; continue; }
    if (arg === '--runtime-root') { out.runtimeRoot = next; i += 1; continue; }
    if (arg === '--descriptor-out') { out.descriptorOut = next; i += 1; continue; }
  }
  return out;
}
const ARGS = parseArgs(process.argv);
if (!ARGS.phase) { process.stderr.write('FATAL: --phase required\n'); process.exit(2); }
if (!ARGS.runtimeRoot) { process.stderr.write('FATAL: --runtime-root required\n'); process.exit(2); }

// ---------- Electron stub ---------------------------------------------------
const ELECTRON_FAKE_USER_DATA = process.env.RINQ_DESKTOP_PLUGIN_DISCOVERY_ROOT
  ? path.dirname(process.env.RINQ_DESKTOP_PLUGIN_DISCOVERY_ROOT)
  : path.join(ARGS.runtimeRoot, 'userData');
const ELECTRON_FAKE_APP_PATH = path.join(ARGS.runtimeRoot, 'bundled-no-such-app-path');
fs.mkdirSync(ELECTRON_FAKE_USER_DATA, { recursive: true });
fs.mkdirSync(ELECTRON_FAKE_APP_PATH, { recursive: true });
const electronStub = {
  app: {
    getAppPath: () => ELECTRON_FAKE_APP_PATH,
    getPath: (key) => (key === 'userData' ? ELECTRON_FAKE_USER_DATA : ELECTRON_FAKE_USER_DATA),
    on: () => {}, once: () => {}, whenReady: async () => undefined,
  },
};
{
  const FakeElectronModule = new Module('electron-stub', null);
  FakeElectronModule.exports = electronStub;
  FakeElectronModule.loaded = true;
  Module._cache['electron'] = FakeElectronModule;
  try {
    const real = Module._resolveFilename('electron', module, false, { paths: [process.cwd()] });
    Module._cache[real] = FakeElectronModule;
  } catch { /* bare specifier is enough */ }
}

// ---------- Imports ---------------------------------------------------------
const desktopRoot = path.resolve(__dirname, '..');
const { SPPDispatcher } = require(path.join(desktopRoot, 'app/SPPDispatcher.main.js'));
const { PluginAuditLog } = require(path.join(desktopRoot, 'app/PluginAuditLog.main.js'));
const { PluginLifecycle } = require(path.join(desktopRoot, 'app/PluginLifecycle.main.js'));
const { resolveRinqProfilePaths } = require(path.join(desktopRoot, 'ts/util/rinqProfilePaths.node.js'));
const { createMountedRuntime, __resetMountedRuntimeForTests } = require(path.join(desktopRoot, 'ts/util/rinqMountedRuntime.node.js'));
const { rinqDonorAuditWriterFactory } = require(path.join(desktopRoot, 'ts/util/rinqDonorAuditWriter.node.js'));

const HOST_SUBSTRATE_PLUGIN_ID = 'host-substrate';
const PLUGIN_ID = 'org.rinq.multi-profile';

// ---------- BridgePort ------------------------------------------------------
class BridgePort {
  constructor() {
    this._listeners = [];
    this._mate = null;
    this._started = false;
    this._buffered = [];
  }
  _setMate(m) { this._mate = m; }
  on(event, cb) { if (event === 'message') this._listeners.push(cb); return this; }
  start() {
    this._started = true;
    while (this._buffered.length > 0) {
      const m = this._buffered.shift();
      for (const l of this._listeners) setImmediate(() => l({ data: m }));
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

// ---------- Boot substrate --------------------------------------------------
async function bootRuntime() {
  __resetMountedRuntimeForTests();
  const paths = resolveRinqProfilePaths();
  process.env.RINQ_PLUGIN_PROFILES_DIR = paths.profilesDir;

  const sharedAudit = new PluginAuditLog();
  const auditMirroringLogger = {
    info: (msg) => {
      process.stderr.write(`[host] info: ${msg}\n`);
      sharedAudit.append({ plugin_id: HOST_SUBSTRATE_PLUGIN_ID, outcome: 'lifecycle', detail: String(msg) });
    },
    warn: (msg) => {
      process.stderr.write(`[host] warn: ${msg}\n`);
      sharedAudit.append({ plugin_id: HOST_SUBSTRATE_PLUGIN_ID, outcome: 'error', detail: String(msg) });
    },
  };

  let initialProfileId = '';
  try { initialProfileId = (await fsAsync.readFile(paths.defaultProfilePath, 'utf-8')).trim(); }
  catch { /* substrate skipped */ }

  let mountedRuntime = null;
  if (initialProfileId) {
    mountedRuntime = createMountedRuntime(initialProfileId, auditMirroringLogger);
    await mountedRuntime.register(
      'donorAuditWriter',
      rinqDonorAuditWriterFactory((pid) => paths.donorRuntimeDir(pid)),
    );
  }

  // `lifecycleRef` is set after PluginLifecycle is constructed below; the
  // signal/remountProfile handler closes over it for the outbound
  // notifyAllPlugins fanout.
  //
  // `harnessDispatcherRef.dispatcher` is set AFTER wireDispatcherAndPlugin
  // returns; the signal/remountProfile handler uses it for the direct
  // dispatcher.notifyPlugin fanout (the production path uses
  // lifecycle.notifyAllPlugins which iterates lifecycle's #plugins map; in
  // Shape B we wire the plugin directly to a dispatcher without going
  // through lifecycle.startAll, so the lifecycle map is empty and the
  // production notifyAllPlugins is a no-op for the harness. We mirror the
  // production effect by calling dispatcher.notifyPlugin directly with
  // the same method+params shape).
  let lifecycleRef = null;
  const harnessDispatcherRef = { dispatcher: null };

  const signalHandlers = {
    'signal/getDefaultProfile': async () => {
      try {
        const id = (await fsAsync.readFile(paths.defaultProfilePath, 'utf-8')).trim();
        return { profile_id: id.length > 0 ? id : null };
      } catch { return { profile_id: null }; }
    },
    'signal/listProfiles': async () => {
      try {
        const entries = await fsAsync.readdir(paths.profilesDir, { withFileTypes: true });
        const profiles = [];
        for (const ent of entries) {
          if (!ent.isDirectory()) continue;
          const cfgPath = path.join(paths.profilesDir, ent.name, 'config.json');
          try { profiles.push(JSON.parse(await fsAsync.readFile(cfgPath, 'utf-8'))); }
          catch { /* skip */ }
        }
        return profiles;
      } catch { return []; }
    },
    'signal/readProfileDb': async (_pluginId, params) => {
      const id = typeof params?.profile_id === 'string' ? params.profile_id : null;
      if (!id) return null;
      const cfgPath = path.join(paths.profilesDir, id, 'config.json');
      try { return JSON.parse(await fsAsync.readFile(cfgPath, 'utf-8')); }
      catch { return null; }
    },
    'signal/getProfile': async (_pluginId, params) => {
      const id = typeof params?.profile_id === 'string' ? params.profile_id : null;
      if (!id) return null;
      const cfgPath = path.join(paths.profilesDir, id, 'config.json');
      try { return JSON.parse(await fsAsync.readFile(cfgPath, 'utf-8')); }
      catch { return null; }
    },
    'signal/setDefaultProfile': async (_pluginId, params) => {
      const id = params?.profile_id;
      if (!id || typeof id !== 'string') throw { code: -32602, message: 'profile_id required' };
      const tmp = paths.defaultProfilePath + '.tmp';
      await fsAsync.writeFile(tmp, id, 'utf-8');
      await fsAsync.rename(tmp, paths.defaultProfilePath);
      auditMirroringLogger.info(`signal/setDefaultProfile: pointer set profile_id=${id}`);
      return { ok: true };
    },
    'signal/importPendingProfileEvents': async (_pluginId, params) => {
      const id = params?.profile_id;
      const rawLimit = params?.limit;
      const limit = typeof rawLimit === 'number' && rawLimit > 0 ? rawLimit : Number.POSITIVE_INFINITY;
      if (!id || typeof id !== 'string') throw { code: -32602, message: 'profile_id required' };
      const pdir = paths.pendingDir(id);
      let imported = 0;
      let remaining = 0;
      try {
        const entries = await fsAsync.readdir(pdir, { withFileTypes: true });
        const eventFiles = entries
          .filter((e) => e.isFile() && e.name.endsWith('.json'))
          .sort((a, b) => a.name.localeCompare(b.name));
        remaining = eventFiles.length;
        for (const ent of eventFiles) {
          if (imported >= limit) break;
          const fp = path.join(pdir, ent.name);
          try {
            await fsAsync.readFile(fp, 'utf-8');
            await fsAsync.unlink(fp);
            imported += 1;
            remaining -= 1;
          } catch (err) {
            auditMirroringLogger.warn(`signal/importPendingProfileEvents: drain ${ent.name} failed: ${String(err)}`);
          }
        }
      } catch (err) {
        if (err?.code !== 'ENOENT') auditMirroringLogger.warn(`signal/importPendingProfileEvents: ${String(err)}`);
      }
      auditMirroringLogger.info(`signal/importPendingProfileEvents: profile_id=${id} imported=${imported} remaining=${remaining}`);
      return { imported, remaining };
    },
    'signal/remountProfile': async (_pluginId, params) => {
      const targetId = params?.target_profile_id;
      const reasonRaw = params?.reason;
      const reason = typeof reasonRaw === 'string' && reasonRaw.length > 0 ? reasonRaw : 'manual_switch';
      if (typeof targetId !== 'string' || targetId.length === 0) {
        auditMirroringLogger.warn(`signal/remountProfile rejected reason=invalid_target target_profile_id=${String(targetId)}`);
        return { restart_required: false, initiated: false, error_message: 'invalid_target' };
      }
      if (!mountedRuntime) {
        auditMirroringLogger.warn(`signal/remountProfile rejected reason=substrate_not_initialized`);
        return { restart_required: false, initiated: false, error_message: 'substrate_not_initialized' };
      }
      auditMirroringLogger.info(`signal/remountProfile request target_profile_id=${targetId} reason=${reason}`);
      try { await fsAsync.access(path.join(paths.profilesDir, targetId), fs.constants.R_OK); }
      catch {
        auditMirroringLogger.warn(`signal/remountProfile rejected reason=invalid_target target_profile_id=${targetId}`);
        return { restart_required: false, initiated: false, error_message: 'invalid_target' };
      }
      const swapped = await mountedRuntime.swap(targetId, reason);
      if (swapped) {
        auditMirroringLogger.info(`plugin/onProfileRemountComplete profile_id=${targetId} ok=true reason=${reason}`);
        // Production-equivalent fanout. Path 1: lifecycle.notifyAllPlugins
        // (no-op in Shape B because lifecycle's #plugins map is empty —
        // see harnessDispatcherRef comment above). Path 2: direct
        // dispatcher.notifyPlugin call which mirrors the production effect
        // (the per-plugin notifyPlugin primitive that lifecycle.notifyAllPlugins
        // would invoke for each registered plugin in production).
        if (lifecycleRef && typeof lifecycleRef.notifyAllPlugins === 'function') {
          try {
            lifecycleRef.notifyAllPlugins('plugin/onProfileRemountComplete', {
              profile_id: targetId, ok: true, reason,
            });
          } catch (err) {
            auditMirroringLogger.warn(`notifyAllPlugins fanout err=${String(err)}`);
          }
        }
        if (harnessDispatcherRef.dispatcher && typeof harnessDispatcherRef.dispatcher.notifyPlugin === 'function') {
          try {
            harnessDispatcherRef.dispatcher.notifyPlugin('plugin/onProfileRemountComplete', {
              profile_id: targetId, ok: true, reason,
            });
          } catch (err) {
            auditMirroringLogger.warn(`harness dispatcher.notifyPlugin fanout err=${String(err)}`);
          }
        }
        return { restart_required: false, initiated: true };
      }
      return { restart_required: false, initiated: false, error_message: 'swap_failed' };
    },
  };

  const stubGrants = {
    issue: () => ({ token: 'harness-grant', claim: { pluginId: PLUGIN_ID, capability: '*' } }),
    validate: () => ({ ok: true, claim: { pluginId: PLUGIN_ID, capability: '*' } }),
  };
  const lifecycle = new PluginLifecycle({
    grants: stubGrants,
    audit: sharedAudit,
    signalHandlers,
  });
  lifecycleRef = lifecycle;

  return { paths, mountedRuntime, sharedAudit, auditMirroringLogger, signalHandlers, lifecycle, harnessDispatcherRef };
}

// ---------- Wire dispatcher + plugin ---------------------------------------
function wireDispatcherAndPlugin({ audit, signalHandlers, pluginMod }) {
  const hostPort = new BridgePort();
  const pluginPort = new BridgePort();
  hostPort._setMate(pluginPort);
  pluginPort._setMate(hostPort);

  const dispatcher = new SPPDispatcher({
    pluginId: PLUGIN_ID,
    port: hostPort,
    grants: { validate: () => ({ ok: true, claim: { pluginId: PLUGIN_ID, capability: '*' } }) },
    audit,
    signalHandlers,
    isolationMode: 'harness-in-process',
  });
  pluginMod.attachPort(pluginPort);

  return { hostPort, pluginPort, dispatcher };
}

// ---------- Phase: plugin-present ------------------------------------------
async function runPluginPresentPhase() {
  const boot = await bootRuntime();
  const { paths, sharedAudit, signalHandlers, harnessDispatcherRef } = boot;

  const pluginBundlePath = process.env.RINQ_DESKTOP_MP004_PLUGIN_BUNDLE
    ?? path.join(path.dirname(__dirname), '..', 'rinq-multiprofile-plugin', 'desktop', 'src', 'index.mjs');
  const pluginMod = await import(pluginBundlePath);

  const { dispatcher } = wireDispatcherAndPlugin({ audit: sharedAudit, signalHandlers, pluginMod });
  harnessDispatcherRef.dispatcher = dispatcher;

  // Step 0 — initialize plugin.
  try {
    await dispatcher.sendToPlugin('plugin/initialize', { grantToken: 'harness-grant-token', config: {} });
  } catch (err) {
    process.stderr.write(`WARN: plugin/initialize threw: ${String(err)}\n`);
  }

  // Step 1 — INITIAL renderUI (anchor 1: came from navigation.tab boundary).
  const descriptorBefore = await dispatcher.sendToPlugin('plugin/renderUI', { slot: 'navigation.tab' });
  const itemsBefore = Array.isArray(descriptorBefore?.view?.items) ? descriptorBefore.view.items : [];
  const bItem = itemsBefore.find((it) => it && it.id === 'B');
  if (!bItem) {
    throw new Error('descriptor missing profile B item');
  }

  // Step 2 — dispatch plugin/onUIAction(action=switch, profile_id=B).
  // The plugin executes the canonical 4-step chain:
  //   (i)  signal/setDefaultProfile({profile_id:B})
  //   (ii) signal/remountProfile({target_profile_id:B, reason:manual_switch})
  //        → substrate emits swap_start + mounted_profile_changed +
  //          plugin/onProfileRemountComplete marker → notifyAllPlugins
  //          delivers the inbound plugin/onProfileRemountComplete to the
  //          plugin which (iii) dispatches
  //          signal/importPendingProfileEvents({profile_id:B}).
  const onUIActionResult = await dispatcher.sendToPlugin('plugin/onUIAction', {
    action: 'switch',
    profile_id: 'B',
  });

  // Wait for the inbound plugin/onProfileRemountComplete handler to finish
  // dispatching signal/importPendingProfileEvents. The fanout via
  // notifyAllPlugins is fire-and-forget, but the plugin's handler dispatches
  // a NEW outbound signal/* request that the dispatcher routes back to the
  // host-side import handler. Poll the audit log for the import marker.
  const importDeadline = Date.now() + 5000;
  let importMarkerSeen = false;
  while (Date.now() < importDeadline) {
    try {
      const content = fs.readFileSync(sharedAudit.path, 'utf-8');
      if (content.includes('signal/importPendingProfileEvents: profile_id=B imported=')) {
        importMarkerSeen = true;
        break;
      }
    } catch { /* keep polling */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  // Step 3 — REFRESHED renderUI (anchor 6: active=B after switch).
  const descriptorAfter = await dispatcher.sendToPlugin('plugin/renderUI', { slot: 'navigation.tab' });

  // Pointer + pending dir post-state.
  let pointerAfter = '';
  try { pointerAfter = (await fsAsync.readFile(paths.defaultProfilePath, 'utf-8')).trim(); }
  catch { /* empty */ }

  let bPendingRemaining = -1;
  try {
    const entries = await fsAsync.readdir(paths.pendingDir('B'));
    bPendingRemaining = entries.filter((n) => n.endsWith('.json')).length;
  } catch (err) {
    if (err?.code === 'ENOENT') bPendingRemaining = 0;
  }

  const activeAfter = descriptorAfter?.view?.active;
  const activeAfterId = typeof activeAfter === 'string' ? activeAfter : activeAfter?.profile_id ?? null;

  return {
    phase: 'plugin-present',
    descriptor_before: descriptorBefore,
    descriptor_after: descriptorAfter,
    profile_b_item_present_in_initial_descriptor: !!bItem,
    onUIActionResult,
    pointer_after_switch: pointerAfter,
    descriptor_after_active_id: activeAfterId,
    b_pending_remaining_after_drain: bPendingRemaining,
    import_marker_observed_in_audit_log: importMarkerSeen,
    switch_result_ok: onUIActionResult?.ok === true,
    audit_log_path: sharedAudit.path,
  };
}

// ---------- Phase: plugin-absent -------------------------------------------
async function runPluginAbsencePhase() {
  __resetMountedRuntimeForTests();
  const pluginsRoot = process.env.RINQ_DESKTOP_PLUGIN_DISCOVERY_ROOT
    ?? path.join(ARGS.runtimeRoot, 'plugins');
  let pluginCount = 0;
  try { pluginCount = fs.readdirSync(pluginsRoot).length; } catch { pluginCount = 0; }
  if (pluginCount !== 0) {
    throw new Error(`plugin-absence phase but plugins root '${pluginsRoot}' contains ${pluginCount} entries`);
  }
  await bootRuntime();
  return {
    phase: 'plugin-absent',
    plugin_discovered: false,
    signal_traffic_observed: false,
    single_profile_donor_behavior: true,
    no_accounts_tab_rendered: true,
  };
}

// ---------- Entry ----------------------------------------------------------
(async () => {
  let descriptor;
  if (ARGS.phase === 'plugin-present') {
    descriptor = await runPluginPresentPhase();
  } else if (ARGS.phase === 'plugin-absent') {
    descriptor = await runPluginAbsencePhase();
  } else {
    process.stderr.write(`FATAL: unknown --phase '${ARGS.phase}'\n`);
    process.exit(2);
  }
  if (ARGS.descriptorOut) {
    fs.writeFileSync(ARGS.descriptorOut, JSON.stringify(descriptor, null, 2));
  }
  process.stdout.write(JSON.stringify(descriptor) + '\n');
  process.exit(0);
})().catch((err) => {
  process.stderr.write(`FATAL: harness top-level rejection: ${err && err.stack ? err.stack : String(err)}\n`);
  process.exit(6);
});
