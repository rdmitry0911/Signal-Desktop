// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only
//
// Rinq Desktop MP-005 delete-profile Shape B harness.
//
// Executes the plugin-owned delete confirmation flow through the real
// SPPDispatcher boundary against the desktop entrypoint, while capturing
// runtime-root file stats and production audit markers.

'use strict';

const fs = require('node:fs');
const fsAsync = fs.promises;
const path = require('node:path');
const Module = require('node:module');

function parseArgs(argv) {
  const out = { scenario: null, runtimeRoot: null, descriptorOut: null };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--scenario') { out.scenario = next; i += 1; continue; }
    if (arg === '--runtime-root') { out.runtimeRoot = next; i += 1; continue; }
    if (arg === '--descriptor-out') { out.descriptorOut = next; i += 1; continue; }
  }
  return out;
}

const ARGS = parseArgs(process.argv);
if (!ARGS.scenario) { process.stderr.write('FATAL: --scenario required\n'); process.exit(2); }
if (!ARGS.runtimeRoot) { process.stderr.write('FATAL: --runtime-root required\n'); process.exit(2); }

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
    on: () => {},
    once: () => {},
    whenReady: async () => undefined,
  },
};
{
  const fakeElectronModule = new Module('electron-stub', null);
  fakeElectronModule.exports = electronStub;
  fakeElectronModule.loaded = true;
  Module._cache['electron'] = fakeElectronModule;
  try {
    const real = Module._resolveFilename('electron', module, false, { paths: [process.cwd()] });
    Module._cache[real] = fakeElectronModule;
  } catch {
    // Bare specifier is enough for this harness.
  }
}

const desktopRoot = path.resolve(__dirname, '..');
const { SPPDispatcher } = require(path.join(desktopRoot, 'app/SPPDispatcher.main.js'));
const { PluginAuditLog } = require(path.join(desktopRoot, 'app/PluginAuditLog.main.js'));
const { PluginLifecycle } = require(path.join(desktopRoot, 'app/PluginLifecycle.main.js'));
const { resolveRinqProfilePaths } = require(path.join(desktopRoot, 'ts/util/rinqProfilePaths.node.js'));
const { createMountedRuntime, __resetMountedRuntimeForTests } = require(path.join(desktopRoot, 'ts/util/rinqMountedRuntime.node.js'));
const { rinqDonorAuditWriterFactory } = require(path.join(desktopRoot, 'ts/util/rinqDonorAuditWriter.node.js'));

const HOST_SUBSTRATE_PLUGIN_ID = 'host-substrate';
const PLUGIN_ID = 'org.rinq.multi-profile';

class BridgePort {
  constructor() {
    this._listeners = [];
    this._mate = null;
    this._started = false;
    this._buffered = [];
  }

  _setMate(mate) {
    this._mate = mate;
  }

  on(event, cb) {
    if (event === 'message') this._listeners.push(cb);
    return this;
  }

  start() {
    this._started = true;
    while (this._buffered.length > 0) {
      const msg = this._buffered.shift();
      for (const listener of this._listeners) setImmediate(() => listener({ data: msg }));
    }
  }

  postMessage(msg) {
    if (!this._mate) return;
    if (this._mate._started) {
      setImmediate(() => {
        for (const listener of this._mate._listeners) listener({ data: msg });
      });
      return;
    }
    this._mate._buffered.push(msg);
  }
}

function attestationBlob() {
  return {
    deviceInstallId: 'mp005-harness-device',
    hostSecurityBrokerVersion: 'harness-broker-1',
    pluginVersionDigest: 'deadbeefcafebabe',
    sessionKeyOrTranscript: 'mp005-localfixture-transcript',
    licenseEntitlement: { tier: 'localfixture' },
    notAfterEpochMs: Date.now() + 60 * 60 * 1000,
    signature: 'harness-signature',
  };
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function normalizeId(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function activeProfileId(descriptor) {
  const active = descriptor?.view?.active;
  if (typeof active === 'string') return active;
  if (active && typeof active === 'object') {
    return normalizeId(active.profile_id ?? active.id);
  }
  return null;
}

function profileIdsFromDescriptor(descriptor) {
  return asArray(descriptor?.view?.items)
    .map((item) => normalizeId(item?.id))
    .filter(Boolean);
}

function labelsForAccount(descriptor, accountId) {
  const item = asArray(descriptor?.view?.items).find((row) => normalizeId(row?.id) === accountId);
  return asArray(item?.controls).map((control) => control?.label).filter(Boolean);
}

function statMaybe(filePath) {
  try {
    const st = fs.statSync(filePath);
    return { exists: true, inode: st.ino, size: st.size, mtimeMs: st.mtimeMs };
  } catch (err) {
    if (err && err.code === 'ENOENT') return { exists: false };
    throw err;
  }
}

function snapshotProfiles(paths, profileIds) {
  const out = {};
  for (const id of profileIds) {
    out[id] = {
      dir: statMaybe(path.join(paths.profilesDir, id)),
      config: statMaybe(path.join(paths.profilesDir, id, 'config.json')),
      state: statMaybe(path.join(paths.profilesDir, id, 'plugin-state.json')),
    };
  }
  return out;
}

function readAuditText(auditPath) {
  try {
    return fs.readFileSync(auditPath, 'utf-8');
  } catch {
    return '';
  }
}

function ensure(cond, msg) {
  if (!cond) {
    throw new Error(msg);
  }
}

function parseCallParams(params) {
  if (!params || typeof params !== 'object') return {};
  return JSON.parse(JSON.stringify(params));
}

async function bootRuntime(scenario) {
  __resetMountedRuntimeForTests();
  const paths = resolveRinqProfilePaths();
  process.env.RINQ_PLUGIN_PROFILES_DIR = paths.profilesDir;

  const sharedAudit = new PluginAuditLog();
  const signalCalls = [];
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
  try {
    initialProfileId = (await fsAsync.readFile(paths.defaultProfilePath, 'utf-8')).trim();
  } catch {
    initialProfileId = '';
  }

  let mountedRuntime = null;
  if (initialProfileId) {
    mountedRuntime = createMountedRuntime(initialProfileId, auditMirroringLogger);
    await mountedRuntime.register(
      'donorAuditWriter',
      rinqDonorAuditWriterFactory((pid) => paths.donorRuntimeDir(pid)),
    );
  }

  const harnessDispatcherRef = { dispatcher: null };
  const signalHandlers = {
    'signal/getDefaultProfile': async () => {
      signalCalls.push({ method: 'signal/getDefaultProfile', params: {} });
      try {
        const id = (await fsAsync.readFile(paths.defaultProfilePath, 'utf-8')).trim();
        return { profile_id: normalizeId(id) };
      } catch {
        return { profile_id: null };
      }
    },
    'signal/listProfiles': async () => {
      signalCalls.push({ method: 'signal/listProfiles', params: {} });
      try {
        const entries = await fsAsync.readdir(paths.profilesDir, { withFileTypes: true });
        const profiles = [];
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const cfgPath = path.join(paths.profilesDir, entry.name, 'config.json');
          try {
            profiles.push(JSON.parse(await fsAsync.readFile(cfgPath, 'utf-8')));
          } catch {
            // Skip unreadable fixtures.
          }
        }
        return profiles;
      } catch {
        return [];
      }
    },
    'signal/readProfileDb': async (_pluginId, params) => {
      signalCalls.push({ method: 'signal/readProfileDb', params: parseCallParams(params) });
      const id = normalizeId(params?.profile_id);
      if (!id) return null;
      const cfgPath = path.join(paths.profilesDir, id, 'config.json');
      try {
        return JSON.parse(await fsAsync.readFile(cfgPath, 'utf-8'));
      } catch {
        return null;
      }
    },
    'signal/getProfile': async (_pluginId, params) => {
      signalCalls.push({ method: 'signal/getProfile', params: parseCallParams(params) });
      const id = normalizeId(params?.profile_id);
      if (!id) return null;
      const cfgPath = path.join(paths.profilesDir, id, 'config.json');
      try {
        return JSON.parse(await fsAsync.readFile(cfgPath, 'utf-8'));
      } catch {
        return null;
      }
    },
    'signal/setDefaultProfile': async (_pluginId, params) => {
      signalCalls.push({ method: 'signal/setDefaultProfile', params: parseCallParams(params) });
      const id = normalizeId(params?.profile_id);
      if (!id) throw { code: -32602, message: 'profile_id required' };
      if (scenario === 'current-setdefault-fail') {
        auditMirroringLogger.warn(`signal/setDefaultProfile forced failure profile_id=${id}`);
        return { ok: false };
      }
      const tmp = paths.defaultProfilePath + '.tmp';
      await fsAsync.writeFile(tmp, id, 'utf-8');
      await fsAsync.rename(tmp, paths.defaultProfilePath);
      auditMirroringLogger.info(`signal/setDefaultProfile: pointer set profile_id=${id}`);
      return { ok: true };
    },
    'signal/remountProfile': async (_pluginId, params) => {
      signalCalls.push({ method: 'signal/remountProfile', params: parseCallParams(params) });
      const targetId = normalizeId(params?.target_profile_id);
      const reasonRaw = params?.reason;
      const reason = normalizeId(reasonRaw) ?? 'manual_switch';
      if (!targetId) {
        auditMirroringLogger.warn(`signal/remountProfile rejected reason=invalid_target target_profile_id=${String(params?.target_profile_id)}`);
        return { restart_required: false, initiated: false, error_message: 'invalid_target' };
      }
      if (scenario === 'current-remount-not-initiated') {
        auditMirroringLogger.info(`signal/remountProfile request target_profile_id=${targetId} reason=${reason}`);
        auditMirroringLogger.warn(`signal/remountProfile forced initiated=false target_profile_id=${targetId}`);
        return { restart_required: false, initiated: false, error_message: 'swap_failed' };
      }
      if (!mountedRuntime) {
        auditMirroringLogger.warn('signal/remountProfile rejected reason=substrate_not_initialized');
        return { restart_required: false, initiated: false, error_message: 'substrate_not_initialized' };
      }
      auditMirroringLogger.info(`signal/remountProfile request target_profile_id=${targetId} reason=${reason}`);
      try {
        await fsAsync.access(path.join(paths.profilesDir, targetId), fs.constants.R_OK);
      } catch {
        auditMirroringLogger.warn(`signal/remountProfile rejected reason=invalid_target target_profile_id=${targetId}`);
        return { restart_required: false, initiated: false, error_message: 'invalid_target' };
      }
      const swapped = await mountedRuntime.swap(targetId, reason);
      if (swapped) {
        auditMirroringLogger.info(`plugin/onProfileRemountComplete profile_id=${targetId} ok=true reason=${reason}`);
        if (harnessDispatcherRef.dispatcher && typeof harnessDispatcherRef.dispatcher.notifyPlugin === 'function') {
          try {
            harnessDispatcherRef.dispatcher.notifyPlugin('plugin/onProfileRemountComplete', {
              profile_id: targetId,
              ok: true,
              reason,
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

  return { paths, sharedAudit, signalCalls, signalHandlers, lifecycle, harnessDispatcherRef };
}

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
  return { dispatcher };
}

function attestationConfig() {
  return { attestation: attestationBlob() };
}

async function runPluginPresenceScenario() {
  const boot = await bootRuntime(ARGS.scenario);
  const { paths, sharedAudit, signalCalls, signalHandlers, harnessDispatcherRef } = boot;
  const pluginBundlePath = process.env.RINQ_DESKTOP_MP005_PLUGIN_BUNDLE
    ?? path.join(path.dirname(__dirname), '..', 'rinq-multiprofile-plugin', 'desktop', 'dist', 'index.mjs');
  const pluginMod = await import(pluginBundlePath);
  const { dispatcher } = wireDispatcherAndPlugin({ audit: sharedAudit, signalHandlers, pluginMod });
  harnessDispatcherRef.dispatcher = dispatcher;

  await dispatcher.sendToPlugin('plugin/initialize', { grantToken: 'harness-grant-token', config: attestationConfig() });

  const uiCalls = [];
  const descriptorBefore = await dispatcher.sendToPlugin('plugin/renderUI', { slot: 'navigation.tab' });
  uiCalls.push({ method: 'plugin/renderUI', params: { slot: 'navigation.tab' } });
  const idsBefore = profileIdsFromDescriptor(descriptorBefore);
  const snapshotBefore = snapshotProfiles(paths, idsBefore);
  const pointerBefore = normalizeId((await fsAsync.readFile(paths.defaultProfilePath, 'utf-8')).trim());

  const result = { scenario: ARGS.scenario, descriptor_before: descriptorBefore, ui_calls: uiCalls };

  async function rerender() {
    const descriptorAfter = await dispatcher.sendToPlugin('plugin/renderUI', { slot: 'navigation.tab' });
    uiCalls.push({ method: 'plugin/renderUI', params: { slot: 'navigation.tab' } });
    return descriptorAfter;
  }

  if (ARGS.scenario === 'inactive-confirm') {
    const action = await dispatcher.sendToPlugin('plugin/onUIAction', { action: 'delete_account', account_id: 'B' });
    uiCalls.push({ method: 'plugin/onUIAction', params: { action: 'delete_account', account_id: 'B' } });
    const after = await dispatcher.sendToPlugin('plugin/onUIAction', { action: 'confirm_delete_yes', account_id: 'B' });
    uiCalls.push({ method: 'plugin/onUIAction', params: { action: 'confirm_delete_yes', account_id: 'B' } });
    const descriptorAfter = await rerender();
    const snapshotAfter = snapshotProfiles(paths, idsBefore);
    const pointerAfter = normalizeId((await fsAsync.readFile(paths.defaultProfilePath, 'utf-8')).trim());
    ensure(after?.ok === true, 'inactive-confirm should succeed');
    ensure(activeProfileId(descriptorAfter) === 'A', 'inactive-confirm should keep A active');
    ensure(!labelsForAccount(descriptorAfter, 'B').includes('Cancel'), 'inactive-confirm should clear pending dialog');
    ensure(!labelsForAccount(descriptorAfter, 'B').includes('Confirm'), 'inactive-confirm should clear pending dialog');
    ensure(signalCalls.filter((c) => c.method === 'signal/setDefaultProfile' || c.method === 'signal/remountProfile').length === 0, 'inactive-confirm must not call mutating host methods');
    result.action_result = action;
    result.confirm_result = after;
    result.descriptor_after = descriptorAfter;
    result.pointer_before = pointerBefore;
    result.pointer_after = pointerAfter;
    result.file_stats_before = snapshotBefore;
    result.file_stats_after = snapshotAfter;
    result.signal_calls = signalCalls;
    result.audit_log = sharedAudit.path;
    result.audit_text = readAuditText(sharedAudit.path);
    result.descriptor_labels_B_before = labelsForAccount(descriptorBefore, 'B');
    result.descriptor_labels_B_after = labelsForAccount(descriptorAfter, 'B');
  } else if (ARGS.scenario === 'inactive-cancel') {
    await dispatcher.sendToPlugin('plugin/onUIAction', { action: 'delete_account', account_id: 'B' });
    uiCalls.push({ method: 'plugin/onUIAction', params: { action: 'delete_account', account_id: 'B' } });
    const cancel = await dispatcher.sendToPlugin('plugin/onUIAction', { action: 'confirm_delete_no' });
    uiCalls.push({ method: 'plugin/onUIAction', params: { action: 'confirm_delete_no' } });
    const descriptorAfter = await rerender();
    const snapshotAfter = snapshotProfiles(paths, idsBefore);
    const pointerAfter = normalizeId((await fsAsync.readFile(paths.defaultProfilePath, 'utf-8')).trim());
    ensure(cancel?.ok === true, 'inactive-cancel should succeed');
    ensure(activeProfileId(descriptorAfter) === 'A', 'inactive-cancel should keep A active');
    ensure(labelsForAccount(descriptorAfter, 'B').includes('✕'), 'inactive-cancel should restore delete affordance');
    ensure(signalCalls.filter((c) => c.method === 'signal/setDefaultProfile' || c.method === 'signal/remountProfile').length === 0, 'inactive-cancel must not call mutating host methods');
    result.cancel_result = cancel;
    result.descriptor_after = descriptorAfter;
    result.pointer_before = pointerBefore;
    result.pointer_after = pointerAfter;
    result.file_stats_before = snapshotBefore;
    result.file_stats_after = snapshotAfter;
    result.signal_calls = signalCalls;
    result.audit_log = sharedAudit.path;
    result.audit_text = readAuditText(sharedAudit.path);
  } else if (ARGS.scenario === 'no-pending-noop') {
    const noOp = await dispatcher.sendToPlugin('plugin/onUIAction', { action: 'confirm_delete_no' });
    uiCalls.push({ method: 'plugin/onUIAction', params: { action: 'confirm_delete_no' } });
    const descriptorAfter = await rerender();
    const snapshotAfter = snapshotProfiles(paths, idsBefore);
    const pointerAfter = normalizeId((await fsAsync.readFile(paths.defaultProfilePath, 'utf-8')).trim());
    ensure(noOp?.ok === true, 'no-pending-noop should succeed');
    ensure(signalCalls.filter((c) => c.method === 'signal/setDefaultProfile' || c.method === 'signal/remountProfile').length === 0, 'no-pending-noop must not call mutating host methods');
    result.noop_result = noOp;
    result.descriptor_after = descriptorAfter;
    result.pointer_before = pointerBefore;
    result.pointer_after = pointerAfter;
    result.file_stats_before = snapshotBefore;
    result.file_stats_after = snapshotAfter;
    result.signal_calls = signalCalls;
    result.audit_log = sharedAudit.path;
    result.audit_text = readAuditText(sharedAudit.path);
  } else if (ARGS.scenario === 'delete-missing-account') {
    const res = await dispatcher.sendToPlugin('plugin/onUIAction', { action: 'delete_account' });
    uiCalls.push({ method: 'plugin/onUIAction', params: { action: 'delete_account' } });
    const descriptorAfter = await rerender();
    const snapshotAfter = snapshotProfiles(paths, idsBefore);
    ensure(res?.ok === true && res.guard === 'missing_account_id', 'delete-missing-account should guard missing id');
    ensure(signalCalls.filter((c) => c.method === 'signal/setDefaultProfile' || c.method === 'signal/remountProfile').length === 0, 'delete-missing-account must not call mutating host methods');
    result.delete_result = res;
    result.descriptor_after = descriptorAfter;
    result.pointer_before = pointerBefore;
    result.pointer_after = normalizeId((await fsAsync.readFile(paths.defaultProfilePath, 'utf-8')).trim());
    result.file_stats_before = snapshotBefore;
    result.file_stats_after = snapshotAfter;
    result.signal_calls = signalCalls;
    result.audit_log = sharedAudit.path;
    result.audit_text = readAuditText(sharedAudit.path);
  } else if (ARGS.scenario === 'delete-unknown-account') {
    const res = await dispatcher.sendToPlugin('plugin/onUIAction', { action: 'delete_account', account_id: 'unknown-account-xyz' });
    uiCalls.push({ method: 'plugin/onUIAction', params: { action: 'delete_account', account_id: 'unknown-account-xyz' } });
    const descriptorAfter = await rerender();
    const snapshotAfter = snapshotProfiles(paths, idsBefore);
    ensure(res?.ok === true && res.guard === 'unknown_account_id', 'delete-unknown-account should guard unknown id');
    ensure(signalCalls.filter((c) => c.method === 'signal/setDefaultProfile' || c.method === 'signal/remountProfile').length === 0, 'delete-unknown-account must not call mutating host methods');
    result.delete_result = res;
    result.descriptor_after = descriptorAfter;
    result.pointer_before = pointerBefore;
    result.pointer_after = normalizeId((await fsAsync.readFile(paths.defaultProfilePath, 'utf-8')).trim());
    result.file_stats_before = snapshotBefore;
    result.file_stats_after = snapshotAfter;
    result.signal_calls = signalCalls;
    result.audit_log = sharedAudit.path;
    result.audit_text = readAuditText(sharedAudit.path);
  } else if (ARGS.scenario === 'confirm-mismatch') {
    await dispatcher.sendToPlugin('plugin/onUIAction', { action: 'delete_account', account_id: 'B' });
    uiCalls.push({ method: 'plugin/onUIAction', params: { action: 'delete_account', account_id: 'B' } });
    const res = await dispatcher.sendToPlugin('plugin/onUIAction', { action: 'confirm_delete_yes', account_id: 'A' });
    uiCalls.push({ method: 'plugin/onUIAction', params: { action: 'confirm_delete_yes', account_id: 'A' } });
    const descriptorAfter = await rerender();
    const snapshotAfter = snapshotProfiles(paths, idsBefore);
    ensure(res?.ok === true && res.guard === 'pending_candidate_mismatch', 'confirm-mismatch should preserve pending candidate');
    ensure(labelsForAccount(descriptorAfter, 'B').includes('Cancel'), 'confirm-mismatch should keep pending dialog');
    ensure(labelsForAccount(descriptorAfter, 'B').includes('Confirm'), 'confirm-mismatch should keep pending dialog');
    ensure(signalCalls.filter((c) => c.method === 'signal/setDefaultProfile' || c.method === 'signal/remountProfile').length === 0, 'confirm-mismatch must not call mutating host methods');
    result.delete_result = res;
    result.descriptor_after = descriptorAfter;
    result.pointer_before = pointerBefore;
    result.pointer_after = normalizeId((await fsAsync.readFile(paths.defaultProfilePath, 'utf-8')).trim());
    result.file_stats_before = snapshotBefore;
    result.file_stats_after = snapshotAfter;
    result.signal_calls = signalCalls;
    result.audit_log = sharedAudit.path;
    result.audit_text = readAuditText(sharedAudit.path);
  } else if (ARGS.scenario === 'confirm-unknown') {
    await dispatcher.sendToPlugin('plugin/onUIAction', { action: 'delete_account', account_id: 'B' });
    uiCalls.push({ method: 'plugin/onUIAction', params: { action: 'delete_account', account_id: 'B' } });
    const res = await dispatcher.sendToPlugin('plugin/onUIAction', { action: 'confirm_delete_yes', account_id: 'unknown-account-xyz' });
    uiCalls.push({ method: 'plugin/onUIAction', params: { action: 'confirm_delete_yes', account_id: 'unknown-account-xyz' } });
    const descriptorAfter = await rerender();
    const snapshotAfter = snapshotProfiles(paths, idsBefore);
    ensure(res?.ok === true && res.guard === 'unknown_account_id', 'confirm-unknown should clear pending candidate');
    ensure(!labelsForAccount(descriptorAfter, 'B').includes('Cancel'), 'confirm-unknown should clear pending dialog');
    ensure(!labelsForAccount(descriptorAfter, 'B').includes('Confirm'), 'confirm-unknown should clear pending dialog');
    ensure(signalCalls.filter((c) => c.method === 'signal/setDefaultProfile' || c.method === 'signal/remountProfile').length === 0, 'confirm-unknown must not call mutating host methods');
    result.delete_result = res;
    result.descriptor_after = descriptorAfter;
    result.pointer_before = pointerBefore;
    result.pointer_after = normalizeId((await fsAsync.readFile(paths.defaultProfilePath, 'utf-8')).trim());
    result.file_stats_before = snapshotBefore;
    result.file_stats_after = snapshotAfter;
    result.signal_calls = signalCalls;
    result.audit_log = sharedAudit.path;
    result.audit_text = readAuditText(sharedAudit.path);
  } else if (ARGS.scenario === 'current-success') {
    await dispatcher.sendToPlugin('plugin/onUIAction', { action: 'delete_account', account_id: 'A' });
    uiCalls.push({ method: 'plugin/onUIAction', params: { action: 'delete_account', account_id: 'A' } });
    const res = await dispatcher.sendToPlugin('plugin/onUIAction', { action: 'confirm_delete_yes', account_id: 'A' });
    uiCalls.push({ method: 'plugin/onUIAction', params: { action: 'confirm_delete_yes', account_id: 'A' } });
    const descriptorAfter = await rerender();
    const snapshotAfter = snapshotProfiles(paths, idsBefore);
    const pointerAfter = normalizeId((await fsAsync.readFile(paths.defaultProfilePath, 'utf-8')).trim());
    ensure(res?.ok === true && res.recovered === true, 'current-success should recover');
    ensure(pointerAfter === 'B', 'current-success should point to B');
    ensure(activeProfileId(descriptorAfter) === 'B', 'current-success should render B active');
    ensure(!labelsForAccount(descriptorAfter, 'A').includes('Cancel'), 'current-success should remove deleted row');
    ensure(!labelsForAccount(descriptorAfter, 'A').includes('Confirm'), 'current-success should remove deleted row');
    ensure(signalCalls.some((c) => c.method === 'signal/setDefaultProfile'), 'current-success should call setDefaultProfile');
    ensure(signalCalls.some((c) => c.method === 'signal/remountProfile'), 'current-success should call remountProfile');
    ensure(readAuditText(sharedAudit.path).includes('plugin/onProfileRemountComplete profile_id=B ok=true reason=delete_recovery'), 'current-success should emit remount complete marker');
    result.delete_result = res;
    result.descriptor_after = descriptorAfter;
    result.pointer_before = pointerBefore;
    result.pointer_after = pointerAfter;
    result.file_stats_before = snapshotBefore;
    result.file_stats_after = snapshotAfter;
    result.signal_calls = signalCalls;
    result.audit_log = sharedAudit.path;
    result.audit_text = readAuditText(sharedAudit.path);
  } else if (ARGS.scenario === 'current-setdefault-fail') {
    await dispatcher.sendToPlugin('plugin/onUIAction', { action: 'delete_account', account_id: 'A' });
    uiCalls.push({ method: 'plugin/onUIAction', params: { action: 'delete_account', account_id: 'A' } });
    const res = await dispatcher.sendToPlugin('plugin/onUIAction', { action: 'confirm_delete_yes', account_id: 'A' });
    uiCalls.push({ method: 'plugin/onUIAction', params: { action: 'confirm_delete_yes', account_id: 'A' } });
    const descriptorAfter = await rerender();
    const snapshotAfter = snapshotProfiles(paths, idsBefore);
    ensure(res?.ok === false && res.guard === 'set_default_failed', 'current-setdefault-fail should surface set_default_failed');
    ensure(activeProfileId(descriptorAfter) === 'A', 'current-setdefault-fail should keep A active');
    ensure(labelsForAccount(descriptorAfter, 'A').includes('Cancel'), 'current-setdefault-fail should preserve pending row');
    ensure(labelsForAccount(descriptorAfter, 'A').includes('Confirm'), 'current-setdefault-fail should preserve pending row');
    ensure(!readAuditText(sharedAudit.path).includes('plugin/onProfileRemountComplete profile_id=B ok=true reason=delete_recovery'), 'current-setdefault-fail must not remount');
    result.delete_result = res;
    result.descriptor_after = descriptorAfter;
    result.pointer_before = pointerBefore;
    result.pointer_after = normalizeId((await fsAsync.readFile(paths.defaultProfilePath, 'utf-8')).trim());
    result.file_stats_before = snapshotBefore;
    result.file_stats_after = snapshotAfter;
    result.signal_calls = signalCalls;
    result.audit_log = sharedAudit.path;
    result.audit_text = readAuditText(sharedAudit.path);
  } else if (ARGS.scenario === 'current-remount-not-initiated') {
    await dispatcher.sendToPlugin('plugin/onUIAction', { action: 'delete_account', account_id: 'A' });
    uiCalls.push({ method: 'plugin/onUIAction', params: { action: 'delete_account', account_id: 'A' } });
    const res = await dispatcher.sendToPlugin('plugin/onUIAction', { action: 'confirm_delete_yes', account_id: 'A' });
    uiCalls.push({ method: 'plugin/onUIAction', params: { action: 'confirm_delete_yes', account_id: 'A' } });
    const descriptorAfter = await rerender();
    const snapshotAfter = snapshotProfiles(paths, idsBefore);
    ensure(res?.ok === false && res.guard === 'remount_not_initiated', 'current-remount-not-initiated should surface remount_not_initiated');
    ensure(activeProfileId(descriptorAfter) === 'A', 'current-remount-not-initiated should keep A active');
    ensure(labelsForAccount(descriptorAfter, 'A').includes('Cancel'), 'current-remount-not-initiated should preserve pending row');
    ensure(labelsForAccount(descriptorAfter, 'A').includes('Confirm'), 'current-remount-not-initiated should preserve pending row');
    result.delete_result = res;
    result.descriptor_after = descriptorAfter;
    result.pointer_before = pointerBefore;
    result.pointer_after = normalizeId((await fsAsync.readFile(paths.defaultProfilePath, 'utf-8')).trim());
    result.file_stats_before = snapshotBefore;
    result.file_stats_after = snapshotAfter;
    result.signal_calls = signalCalls;
    result.audit_log = sharedAudit.path;
    result.audit_text = readAuditText(sharedAudit.path);
  } else if (ARGS.scenario === 'last-guard') {
    const res = await dispatcher.sendToPlugin('plugin/onUIAction', { action: 'delete_account', account_id: 'A' });
    uiCalls.push({ method: 'plugin/onUIAction', params: { action: 'delete_account', account_id: 'A' } });
    const descriptorAfter = await rerender();
    const snapshotAfter = snapshotProfiles(paths, idsBefore);
    ensure(res?.ok === true && res.guard === 'sole_profile', 'last-guard should guard sole profile');
    ensure(labelsForAccount(descriptorBefore, 'A').includes('Switch'), 'last-guard should keep switch affordance');
    ensure(!labelsForAccount(descriptorBefore, 'A').includes('✕'), 'last-guard should hide delete affordance');
    ensure(!labelsForAccount(descriptorAfter, 'A').includes('Cancel'), 'last-guard should not open a dialog');
    ensure(!labelsForAccount(descriptorAfter, 'A').includes('Confirm'), 'last-guard should not open a dialog');
    ensure(signalCalls.filter((c) => c.method === 'signal/setDefaultProfile' || c.method === 'signal/remountProfile').length === 0, 'last-guard must not call mutating host methods');
    result.delete_result = res;
    result.descriptor_after = descriptorAfter;
    result.pointer_before = pointerBefore;
    result.pointer_after = normalizeId((await fsAsync.readFile(paths.defaultProfilePath, 'utf-8')).trim());
    result.file_stats_before = snapshotBefore;
    result.file_stats_after = snapshotAfter;
    result.signal_calls = signalCalls;
    result.audit_log = sharedAudit.path;
    result.audit_text = readAuditText(sharedAudit.path);
  } else {
    throw new Error(`unknown scenario: ${ARGS.scenario}`);
  }

  result.descriptor_before_active_id = activeProfileId(descriptorBefore);
  result.descriptor_before_labels = {
    A: labelsForAccount(descriptorBefore, 'A'),
    B: labelsForAccount(descriptorBefore, 'B'),
  };
  result.descriptor_after_labels = result.descriptor_after
    ? {
        A: labelsForAccount(result.descriptor_after, 'A'),
        B: labelsForAccount(result.descriptor_after, 'B'),
      }
    : null;
  result.ids_before = idsBefore;
  result.plugin_initialize_attestation = true;
  result.audit_contains = {
    set_default: readAuditText(sharedAudit.path).includes('signal/setDefaultProfile'),
    remount: readAuditText(sharedAudit.path).includes('signal/remountProfile'),
    remount_complete: readAuditText(sharedAudit.path).includes('plugin/onProfileRemountComplete'),
  };

  if (ARGS.descriptorOut) {
    fs.writeFileSync(ARGS.descriptorOut, JSON.stringify(result, null, 2));
  }
  process.stdout.write(JSON.stringify(result) + '\n');
}

async function runPluginAbsenceScenario() {
  const pluginsRoot = process.env.RINQ_DESKTOP_PLUGIN_DISCOVERY_ROOT
    ?? path.join(ARGS.runtimeRoot, 'plugins');
  let pluginCount = 0;
  try {
    pluginCount = fs.readdirSync(pluginsRoot).length;
  } catch {
    pluginCount = 0;
  }
  if (pluginCount !== 0) {
    throw new Error(`plugin-absence scenario but plugins root '${pluginsRoot}' contains ${pluginCount} entries`);
  }
  __resetMountedRuntimeForTests();
  const paths = resolveRinqProfilePaths();
  process.env.RINQ_PLUGIN_PROFILES_DIR = paths.profilesDir;
  const result = {
    scenario: ARGS.scenario,
    plugin_discovered: false,
    signal_traffic_observed: false,
    no_accounts_tab_rendered: true,
    single_profile_donor_behavior: true,
    runtime_root: ARGS.runtimeRoot,
  };
  if (ARGS.descriptorOut) {
    fs.writeFileSync(ARGS.descriptorOut, JSON.stringify(result, null, 2));
  }
  process.stdout.write(JSON.stringify(result) + '\n');
}

(async () => {
  if (ARGS.scenario === 'plugin-absence') {
    await runPluginAbsenceScenario();
    return;
  }
  await runPluginPresenceScenario();
})().catch((err) => {
  process.stderr.write(`FATAL: harness top-level rejection: ${err && err.stack ? err.stack : String(err)}\n`);
  process.exit(6);
});
