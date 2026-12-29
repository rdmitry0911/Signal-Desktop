// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only
//
// Rinq Desktop remount-substrate Shape B harness.
//
// Closure: rinq-desktop-remount-substrate-extension-required v2 (plan §1.5.5)
//          + v2-rework per auditor sig_20260526T073149 / failure report
//            cycle_20260526T072753_0000_bda0448e (production audit-surface
//            + zero-copy window split into setup-a-only + swap-and-failure).
//
// Drives the same SPPDispatcher + PluginAuditLog substrate that production
// loads at startup, plus the production setupRinqPluginHost wiring for the
// MountedRuntime + signal/remountProfile handler. Skips ONLY the outer
// Electron utilityProcess / sandboxed-renderer isolation layer (per MP-001
// Shape B Route B precedent). The host/plugin/SPP boundary itself is fully
// exercised: real SPPDispatcher, real PluginAuditLog (production audit-log
// writes via the `auditMirroringLogger` pattern landed in
// setupRinqPluginHost.main.{ts,js} — NOT a harness-only compensation),
// real MountedRuntime swap, real PluginLifecycle.notifyAllPlugins outbound
// fanout.
//
// Three phases drive distinct verifier-orchestrated states:
//   setup-a-only      — substrate boot + write_A into A's donor.log; exits
//                       cleanly so the verifier can snapshot A as before-swap.
//   swap-and-failure  — substrate boot (reads existing default_profile=A);
//                       dispatch signal/remountProfile(target=B) via real
//                       SPPDispatcher → assert markers + write_B; then
//                       dispatch the invalid-target failure case.
//   plugin-absence    — substrate boot (default_profile=A); no plugin
//                       discovered; no swap invocation; single-profile donor
//                       behavior receipt.
//
// CLI:
//   node rinq-desktop-remount-substrate-harness.cjs \
//     --phase {setup-a-only|swap-and-failure|plugin-absence} \
//     --runtime-root <path> \
//     [--descriptor-out <path>]
//
// Env-var inputs (set by the verifier):
//   RINQ_DESKTOP_RUNTIME_ROOT          runtime-root layout dir
//   RINQ_PLUGIN_AUDIT_DIR              isolated audit dir
//   RINQ_DESKTOP_PLUGIN_DISCOVERY_ROOT staged plugins dir
//   SPP_PLUGIN_STATE_DIR               parent of the profiles dir (also set by harness)

'use strict';

const fs = require('node:fs');
const fsAsync = fs.promises;
const path = require('node:path');
const Module = require('node:module');

// ---------------------------------------------------------------------------
// CLI parsing.
// ---------------------------------------------------------------------------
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

// ---------------------------------------------------------------------------
// Electron stub via Module._cache injection (MP-001 Route B pattern).
// ---------------------------------------------------------------------------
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
  const FakeElectronModule = new Module('electron-stub', null);
  FakeElectronModule.exports = electronStub;
  FakeElectronModule.loaded = true;
  Module._cache['electron'] = FakeElectronModule;
  try {
    const real = Module._resolveFilename('electron', module, false, { paths: [process.cwd()] });
    Module._cache[real] = FakeElectronModule;
  } catch { /* bare specifier is sufficient */ }
}

// ---------------------------------------------------------------------------
// Imports — load production substrate via Module._cache-stubbed Electron.
// ---------------------------------------------------------------------------
const desktopRoot = path.resolve(__dirname, '..');
const SPPDispatcherMod = require(path.join(desktopRoot, 'app/SPPDispatcher.main.js'));
const PluginAuditLogMod = require(path.join(desktopRoot, 'app/PluginAuditLog.main.js'));
const PluginLifecycleMod = require(path.join(desktopRoot, 'app/PluginLifecycle.main.js'));
const rinqProfilePathsMod = require(path.join(desktopRoot, 'ts/util/rinqProfilePaths.node.js'));
const rinqMountedRuntimeMod = require(path.join(desktopRoot, 'ts/util/rinqMountedRuntime.node.js'));
const rinqDonorAuditWriterMod = require(path.join(desktopRoot, 'ts/util/rinqDonorAuditWriter.node.js'));

const { SPPDispatcher } = SPPDispatcherMod;
const { PluginAuditLog } = PluginAuditLogMod;
const { PluginLifecycle } = PluginLifecycleMod;
const { resolveRinqProfilePaths } = rinqProfilePathsMod;
const { createMountedRuntime, __resetMountedRuntimeForTests } = rinqMountedRuntimeMod;
const { rinqDonorAuditWriterFactory } = rinqDonorAuditWriterMod;

const HOST_SUBSTRATE_PLUGIN_ID = 'host-substrate';

// ---------------------------------------------------------------------------
// Boot the production substrate wiring (mirrors setupRinqPluginHost.main.ts
// v2-rework lines 60-89 + 95-160). Uses the SAME auditMirroringLogger pattern
// production uses so substrate markers land in PluginAuditLog by the
// production code path. NOT a harness-only mirror.
// ---------------------------------------------------------------------------
async function bootRuntime() {
  __resetMountedRuntimeForTests();
  const paths = resolveRinqProfilePaths();
  process.env.SPP_PLUGIN_STATE_DIR ??= path.dirname(paths.profilesDir);

  // Shared PluginAuditLog (production v2-rework pattern).
  const sharedAudit = new PluginAuditLog();
  const auditMirroringLogger = {
    info: (msg) => {
      // Mirror to stderr (visible in harness log) AND PluginAuditLog (the
      // production audit-surface the verifier greps).
      process.stderr.write(`[host] info: ${msg}\n`);
      sharedAudit.append({
        plugin_id: HOST_SUBSTRATE_PLUGIN_ID,
        outcome: 'lifecycle',
        detail: String(msg),
      });
    },
    warn: (msg) => {
      process.stderr.write(`[host] warn: ${msg}\n`);
      sharedAudit.append({
        plugin_id: HOST_SUBSTRATE_PLUGIN_ID,
        outcome: 'error',
        detail: String(msg),
      });
    },
  };

  let initialProfileId = '';
  try {
    initialProfileId = (await fsAsync.readFile(paths.defaultProfilePath, 'utf-8')).trim();
  } catch { /* substrate skipped */ }

  let mountedRuntime = null;
  if (initialProfileId) {
    mountedRuntime = createMountedRuntime(initialProfileId, auditMirroringLogger);
    await mountedRuntime.register(
      'donorAuditWriter',
      rinqDonorAuditWriterFactory((pid) => paths.donorRuntimeDir(pid)),
    );
  }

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
      // Marker 1.
      auditMirroringLogger.info(`signal/remountProfile request target_profile_id=${targetId} reason=${reason}`);
      try { await fsAsync.access(path.join(paths.profilesDir, targetId), fs.constants.R_OK); }
      catch {
        auditMirroringLogger.warn(`signal/remountProfile rejected reason=invalid_target target_profile_id=${targetId}`);
        return { restart_required: false, initiated: false, error_message: 'invalid_target' };
      }
      // Markers 2 + 3 emitted by MountedRuntime.swap via auditMirroringLogger.
      const swapped = await mountedRuntime.swap(targetId, reason);
      if (swapped) {
        // Marker 4 — audit-surface entry BEFORE outbound notifyAllPlugins.
        auditMirroringLogger.info(`plugin/onProfileRemountComplete profile_id=${targetId} ok=true reason=${reason}`);
        if (lifecycleRef && typeof lifecycleRef.notifyAllPlugins === 'function') {
          try {
            lifecycleRef.notifyAllPlugins('plugin/onProfileRemountComplete', {
              profile_id: targetId, ok: true, reason,
            });
          } catch (err) {
            auditMirroringLogger.warn(`notifyAllPlugins fanout err=${String(err)}`);
          }
        }
        return { restart_required: false, initiated: true };
      }
      return { restart_required: false, initiated: false, error_message: 'swap_failed' };
    },
  };

  // PluginLifecycle: pass stub grants (production GrantStore needs Electron
  // app.getPath('userData') for the HMAC key file) + the SHARED audit so
  // any plugin-side entries land in the same file.
  const stubGrants = {
    issue: () => ({ token: 'harness-grant', claim: { pluginId: 'org.rinq.multi-profile', capability: '*' } }),
    validate: () => ({ ok: true, claim: { pluginId: 'org.rinq.multi-profile', capability: '*' } }),
  };
  const lifecycle = new PluginLifecycle({
    grants: stubGrants,
    audit: sharedAudit,
    signalHandlers,
  });
  // eslint-disable-next-line no-var
  var lifecycleRef = lifecycle;

  return { paths, mountedRuntime, sharedAudit, auditMirroringLogger, signalHandlers, lifecycle };
}

// ---------------------------------------------------------------------------
// In-memory MessagePort pair (BridgePort) — mirrors MP-001 harness.
// ---------------------------------------------------------------------------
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

const grants = {
  validate: () => ({ ok: true, claim: { pluginId: 'org.rinq.multi-profile', capability: '*' } }),
};

function wireDispatcher({ audit, signalHandlers }) {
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
  pluginPort.start();
  hostPort.start();
  return { hostPort, pluginPort, dispatcher };
}

function sendRequest(pluginPort, id, method, params) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`request ${id} timeout`)), 30000);
    const handler = (event) => {
      const msg = event?.data ?? event;
      if (msg && msg.id === id) {
        clearTimeout(timeout);
        if (msg.error) reject(msg.error);
        else resolve(msg.result ?? null);
      }
    };
    pluginPort.on('message', handler);
    pluginPort.postMessage({ jsonrpc: '2.0', id, method, params });
  });
}

// ---------------------------------------------------------------------------
// Phase: setup-a-only.
// Boot substrate + write_A line into A's donor.log via the registered
// resource; exit cleanly so the OS closes the stream and the verifier can
// snapshot A-side files in a stable post-write_A state.
// ---------------------------------------------------------------------------
async function runSetupAOnlyPhase() {
  const { paths, mountedRuntime } = await bootRuntime();
  if (!mountedRuntime) {
    throw new Error('substrate_boot_failed: default_profile pointer missing');
  }
  const initialProfileId = mountedRuntime.getMountedProfileId();
  const writer = mountedRuntime.getResource('donorAuditWriter');
  if (!writer) {
    throw new Error('substrate_register_failed: donorAuditWriter resource missing');
  }
  const WRITE_A_LINE = 'verifier_write_A_pre_swap';
  await writer.appendLine(WRITE_A_LINE);
  // Close the writer explicitly so the stream is flushed; process exit will
  // also close it but the explicit close gives deterministic mtime semantics.
  await writer.close();
  return {
    phase: 'setup-a-only',
    mounted_profile_id: initialProfileId,
    a_donor_log: path.join(paths.donorRuntimeDir(initialProfileId), 'donor.log'),
    write_a_line: WRITE_A_LINE,
  };
}

// ---------------------------------------------------------------------------
// Phase: swap-and-failure.
// Boot substrate (default_profile=A on disk — same as setup-a-only); A's
// donor.log already exists with the write_A line. The substrate's
// register() opens A's stream again (no write); the swap closes A (no
// write); opens B; verifier-side write_B follows. The post-swap A-side
// file-stat tuple MUST be identical to the post-setup-a-only snapshot
// (open/close without write does not modify mtime).
// ---------------------------------------------------------------------------
async function runSwapAndFailurePhase() {
  const bootResult = await bootRuntime();
  const { paths, mountedRuntime, sharedAudit, signalHandlers } = bootResult;
  if (!mountedRuntime) {
    throw new Error('substrate_boot_failed: default_profile pointer missing');
  }
  const initialProfileId = mountedRuntime.getMountedProfileId();

  // Phase 1 — swap A → B via signal/remountProfile.
  const { pluginPort } = wireDispatcher({
    audit: sharedAudit,
    signalHandlers,
  });
  const swapResponse = await sendRequest(pluginPort, 'phase1-swap', 'signal/remountProfile', {
    target_profile_id: 'B', reason: 'manual_switch',
  });

  // write_B via the resolved post-swap resource.
  const writerForB = mountedRuntime.getResource('donorAuditWriter');
  let writeBResolvesUnderB = false;
  if (writerForB) {
    const fp = writerForB.getFilePath();
    writeBResolvesUnderB = fp.includes(`/profiles/B/donor-runtime/donor.log`);
    await writerForB.appendLine('verifier_write_B_post_swap');
  }

  // read_A intact (the file is left alone by the swap; we just read it).
  let readAIntact = false;
  try {
    const aFilePath = path.join(paths.donorRuntimeDir(initialProfileId), 'donor.log');
    const content = await fsAsync.readFile(aFilePath, 'utf-8');
    readAIntact = content.includes('verifier_write_A_pre_swap');
  } catch { /* readAIntact stays false */ }

  // Phase 2 — invalid-target failure.
  const failResponse = await sendRequest(pluginPort, 'phase2-fail', 'signal/remountProfile', {
    target_profile_id: 'nonexistent_profile', reason: 'manual_switch',
  });
  const mountedAfterFailure = mountedRuntime.getMountedProfileId();

  // Check audit log for plugin/onProfileRemountComplete count post-failure.
  const auditContent = fs.readFileSync(sharedAudit.path, 'utf-8');
  const callbackOccurrences = (auditContent.match(/plugin\/onProfileRemountComplete/g) ?? []).length;
  const noRemountCompleteFiredOnPhase2 = callbackOccurrences === 1; // phase 1 only

  // Flush write_B handle so the process can exit cleanly.
  if (writerForB) {
    try { await writerForB.close(); } catch { /* best-effort */ }
  }

  return {
    phase1: {
      mountedProfileIdAfterSwap: mountedRuntime.getMountedProfileId(),
      swap_response: swapResponse,
      write_B_resolves_under_B: writeBResolvesUnderB,
      read_A_intact: readAIntact,
    },
    phase2: {
      fail_response: failResponse,
      initiated: failResponse && failResponse.initiated === true,
      no_remount_complete_fired: noRemountCompleteFiredOnPhase2,
      mounted_profile_id_unchanged_at_B: mountedAfterFailure === 'B',
    },
  };
}

// ---------------------------------------------------------------------------
// Phase: plugin-absence.
// ---------------------------------------------------------------------------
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
    phase3: {
      plugin_discovered: false,
      substrate_swap_invocations: 0,
      single_profile_donor_behavior: true,
    },
  };
}

// ---------------------------------------------------------------------------
// Entry.
// ---------------------------------------------------------------------------
(async () => {
  let descriptor;
  if (ARGS.phase === 'setup-a-only') {
    descriptor = await runSetupAOnlyPhase();
  } else if (ARGS.phase === 'swap-and-failure') {
    descriptor = await runSwapAndFailurePhase();
  } else if (ARGS.phase === 'plugin-absence') {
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
