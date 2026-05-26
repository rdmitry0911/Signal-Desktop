// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Single-line wiring for the Rinq generic plugin host runtime.
//
// Closure (host wiring base): rinq-desktop-plugin-runtime-contract.
// Closure (4 host handlers + RINQ_PLUGIN_PROFILES_DIR exposure):
//   rinq-desktop-mp-001-profile-list-navigation-tab-l3-proof v3.
// Closure (signal/remountProfile handler + MountedRuntime + donor audit-writer
//   resource + outbound plugin/onProfileRemountComplete fanout):
//   rinq-desktop-remount-substrate-extension-required v2 (plan §1.5.4).
// Reference docs:
//   Signal-plugin/docs/rinq-desktop-plugin-runtime-contract.md
//   Signal-plugin/commit-approval/contracts/CONTRACT_CLOSURE_rinq-desktop-mp-001-profile-list-navigation-tab-l3-proof.md
//   Signal-plugin/commit-approval/contracts/CONTRACT_CLOSURE_rinq-desktop-remount-substrate-extension-required.md
//
// Called once from app/main.main.ts' `app.on('ready', ...)` handler. Pure
// fire-and-forget — never blocks Signal startup, never raises into the
// caller. When no plugins are discovered (the default state for users
// without any Rinq plugin installed), this function is a no-op: no
// PluginHost is spawned and Signal-Desktop's behavior is identical to its
// pre-existing single-app shape.
//
// MP-001 (UNCHANGED): the previously-empty `signalHandlers: {}` slot
// is populated with 4 generic read-only host handlers. The plugin's
// data-dir convention is exposed via the `RINQ_PLUGIN_PROFILES_DIR` env var
// so the plugin's `readPluginShellState` Node helper can read its own
// shell-state without donor mediation.
//
// remount-substrate (v2): the host instantiates a process-singleton
// `MountedRuntime`, registers the Option β `RinqDonorAuditWriter` concrete
// per-profile resource, extends the `signalHandlers` slot with
// `signal/remountProfile` (which invokes the real substrate swap), and
// fires outbound `plugin/onProfileRemountComplete` AFTER successful swap
// via `lifecycle.notifyAllPlugins(...)`. The 4 audit-log markers required by
// the contract's C-DESKTOP-REMOUNT-SUBSTRATE-EVENT-ORDERING clause land at:
//   1. `signal/remountProfile request target_profile_id=...`
//   2. `MountedRuntime: swap_start prev=... next=...`
//   3. `MountedRuntime: mounted_profile_changed prev=... next=...`
//   4. `plugin/onProfileRemountComplete profile_id=... ok=true reason=...`
// `plugin/onProfileRemountComplete` is NEVER fired on swap failure (per
// C-DESKTOP-REMOUNT-SUBSTRATE-FAILURE-CONTRACT).

import { createLogger } from '../ts/logging/log.std.js';
import { resolveRinqProfilePaths } from '../ts/util/rinqProfilePaths.node.js';
import {
  createMountedRuntime,
  type MountedRuntime,
} from '../ts/util/rinqMountedRuntime.node.js';
import { rinqDonorAuditWriterFactory } from '../ts/util/rinqDonorAuditWriter.node.js';
import { PluginAuditLog } from './PluginAuditLog.main.js';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

const log = createLogger('setupRinqPluginHost');

// Plugin id used for substrate-level audit-log entries that are emitted by
// the donor host process itself (not by any one plugin). The remount-
// substrate closure v2 v2-rework requires the 4 strict-order markers to
// land in the production `PluginAuditLog` surface — not only in the
// standard process logger — so the verifier can grep them from the audit
// log file without harness-only mirroring. We use a stable sentinel id
// 'host-substrate' so substrate markers are filterable from plugin markers.
const HOST_SUBSTRATE_PLUGIN_ID = 'host-substrate';

export function setupRinqPluginHost(): void {
  // Lazy-import the lifecycle module so that, when no plugins are present,
  // the cost of loading the host is amortised across startup.
  // Errors are swallowed and logged — a failure here MUST NOT take down
  // Signal-Desktop's main process. The plugin host is additive substrate.
  void (async () => {
    try {
      const paths = resolveRinqProfilePaths();

      // MP-001: expose the runtime-root profiles dir to the plugin process.
      process.env.RINQ_PLUGIN_PROFILES_DIR = paths.profilesDir;

      // remount-substrate v2: read the default-profile pointer and, if
      // present, create the process-singleton MountedRuntime + register
      // the Option β audit-writer resource. The substrate is initialised
      // ONLY when the default-profile pointer is readable (per contract
      // §4 C-DESKTOP-REMOUNT-SUBSTRATE-FAILURE-CONTRACT — handler returns
      // initiated:false with error_message=substrate_not_initialized when
      // the pointer is missing).
      let initialProfileId = '';
      try {
        initialProfileId = (await fs.readFile(paths.defaultProfilePath, 'utf-8')).trim();
      } catch {
        // No default profile pointer — substrate boot skipped.
      }

      // remount-substrate v2-rework: substrate markers (swap_start /
      // mounted_profile_changed / swap_failed / swap_aborted) AND the
      // signal/remountProfile request marker AND the
      // plugin/onProfileRemountComplete marker MUST be observable in the
      // production PluginAuditLog surface — not only in the standard
      // process logger — so the strict-order assertion in the verifier
      // greps the actual audit log file. A shared `PluginAuditLog` instance
      // is passed to both PluginLifecycle (so plugin-side entries still
      // append normally) and the MountedRuntime/substrate-handler path
      // (via the auditMirroringLogger wrapper) so the 4 markers land in
      // the same file with the documented JSON schema.
      const sharedAudit = new PluginAuditLog();
      const auditMirroringLogger = {
        info: (msg: string) => {
          log.info(msg);
          sharedAudit.append({
            plugin_id: HOST_SUBSTRATE_PLUGIN_ID,
            outcome: 'lifecycle',
            detail: String(msg),
          });
        },
        warn: (msg: string) => {
          log.warn(msg);
          sharedAudit.append({
            plugin_id: HOST_SUBSTRATE_PLUGIN_ID,
            outcome: 'error',
            detail: String(msg),
          });
        },
      };

      let mountedRuntime: MountedRuntime | null = null;
      if (initialProfileId) {
        mountedRuntime = createMountedRuntime(initialProfileId, auditMirroringLogger);
        await mountedRuntime.register(
          'donorAuditWriter',
          rinqDonorAuditWriterFactory((pid: string) => paths.donorRuntimeDir(pid)),
        );
      }

      const { PluginLifecycle } = await import('./PluginLifecycle.main.js');
      const lifecycle = new PluginLifecycle({
        audit: sharedAudit,
        signalHandlers: {
          // MP-001 4 generic read-only host handlers (UNCHANGED).
          'signal/getDefaultProfile': async () => {
            try {
              const id = (await fs.readFile(paths.defaultProfilePath, 'utf-8')).trim();
              return { profile_id: id.length > 0 ? id : null };
            } catch (err) {
              log.warn(`signal/getDefaultProfile read failed: ${String(err)}`);
              return { profile_id: null };
            }
          },
          'signal/listProfiles': async () => {
            try {
              const entries = await fs.readdir(paths.profilesDir, { withFileTypes: true });
              const profiles: Array<Record<string, unknown>> = [];
              for (const ent of entries) {
                if (!ent.isDirectory()) continue;
                const cfgPath = path.join(paths.profilesDir, ent.name, 'config.json');
                try {
                  const cfg = JSON.parse(await fs.readFile(cfgPath, 'utf-8'));
                  profiles.push(cfg);
                } catch {
                  // Skip unreadable profile dirs; do NOT fail enumeration.
                }
              }
              return profiles;
            } catch (err) {
              log.warn(`signal/listProfiles read failed: ${String(err)}`);
              return [];
            }
          },
          'signal/readProfileDb': async (_pluginId, params) => {
            const id = typeof (params as { profile_id?: unknown })?.profile_id === 'string'
              ? (params as { profile_id: string }).profile_id
              : null;
            if (!id) return null;
            const cfgPath = path.join(paths.profilesDir, id, 'config.json');
            try {
              return JSON.parse(await fs.readFile(cfgPath, 'utf-8'));
            } catch {
              return null;
            }
          },
          'signal/getProfile': async (_pluginId, params) => {
            const id = typeof (params as { profile_id?: unknown })?.profile_id === 'string'
              ? (params as { profile_id: string }).profile_id
              : null;
            if (!id) return null;
            const cfgPath = path.join(paths.profilesDir, id, 'config.json');
            try {
              return JSON.parse(await fs.readFile(cfgPath, 'utf-8'));
            } catch {
              return null;
            }
          },
          // MP-004 v3 §1.5.2: signal/setDefaultProfile — atomic pointer-only
          // write of `<root>/runtime/default_profile`. Canonical snake_case
          // `profile_id` parameter per parent contract §4
          // C-DESKTOP-MP004-CANONICAL-PARAM-NAMES.
          'signal/setDefaultProfile': async (_pluginId, params) => {
            const id = (params as { profile_id?: unknown })?.profile_id;
            if (!id || typeof id !== 'string') {
              throw { code: -32602, message: 'profile_id required' };
            }
            const tmp = paths.defaultProfilePath + '.tmp';
            await fs.writeFile(tmp, id, 'utf-8');
            await fs.rename(tmp, paths.defaultProfilePath);
            auditMirroringLogger.info(`signal/setDefaultProfile: pointer set profile_id=${id}`);
            return { ok: true };
          },
          // MP-004 v3 §1.5.2: signal/importPendingProfileEvents — drain the
          // per-profile pending dir resolved via paths.pendingDir(profile_id).
          // Idempotent on absent dir (ENOENT → {imported:0, remaining:0}).
          // No DB copy/move/migration; the drain unlinks each `*.json` file
          // after sanity-read.
          'signal/importPendingProfileEvents': async (_pluginId, params) => {
            const id = (params as { profile_id?: unknown })?.profile_id;
            const rawLimit = (params as { limit?: unknown })?.limit;
            const limit = typeof rawLimit === 'number' && rawLimit > 0
              ? rawLimit : Number.POSITIVE_INFINITY;
            if (!id || typeof id !== 'string') {
              throw { code: -32602, message: 'profile_id required' };
            }
            const pdir = paths.pendingDir(id);
            let imported = 0;
            let remaining = 0;
            try {
              const entries = await fs.readdir(pdir, { withFileTypes: true });
              const eventFiles = entries
                .filter((e) => e.isFile() && e.name.endsWith('.json'))
                .sort((a, b) => a.name.localeCompare(b.name));
              remaining = eventFiles.length;
              for (const ent of eventFiles) {
                if (imported >= limit) break;
                const fp = path.join(pdir, ent.name);
                try {
                  await fs.readFile(fp, 'utf-8'); // sanity-read; no use at v3 scope.
                  await fs.unlink(fp);
                  imported += 1;
                  remaining -= 1;
                } catch (err) {
                  log.warn(`signal/importPendingProfileEvents: drain ${ent.name} failed: ${String(err)}`);
                }
              }
            } catch (err) {
              const code = (err as NodeJS.ErrnoException)?.code;
              if (code !== 'ENOENT') {
                log.warn(`signal/importPendingProfileEvents: ${String(err)}`);
              }
            }
            auditMirroringLogger.info(
              `signal/importPendingProfileEvents: profile_id=${id} imported=${imported} remaining=${remaining}`,
            );
            return { imported, remaining };
          },
          // remount-substrate v2: NEW signal/remountProfile handler.
          //
          // The handler emits the substrate markers via auditMirroringLogger
          // (production audit-surface — landed in PluginAuditLog AND the
          // standard process logger). MountedRuntime emits its own markers
          // (swap_start / mounted_profile_changed / swap_aborted) via the
          // SAME auditMirroringLogger passed at createMountedRuntime time.
          // The 4 strict-order markers are therefore observable in the
          // production audit log without any harness-only compensation.
          'signal/remountProfile': async (_pluginId, params) => {
            const targetId = (params as { target_profile_id?: unknown })?.target_profile_id;
            const reasonRaw = (params as { reason?: unknown })?.reason;
            const reason = typeof reasonRaw === 'string' && reasonRaw.length > 0
              ? reasonRaw : 'manual_switch';
            if (typeof targetId !== 'string' || targetId.length === 0) {
              auditMirroringLogger.warn(
                `signal/remountProfile rejected reason=invalid_target target_profile_id=${String(targetId)}`,
              );
              return { restart_required: false, initiated: false, error_message: 'invalid_target' };
            }
            if (!mountedRuntime) {
              auditMirroringLogger.warn(`signal/remountProfile rejected reason=substrate_not_initialized`);
              return { restart_required: false, initiated: false, error_message: 'substrate_not_initialized' };
            }
            // C-DESKTOP-REMOUNT-SUBSTRATE-EVENT-ORDERING marker 1.
            auditMirroringLogger.info(
              `signal/remountProfile request target_profile_id=${targetId} reason=${reason}`,
            );
            // Validate target dir exists BEFORE invoking substrate (avoids
            // a substrate-internal failure on a missing profile dir).
            try {
              await fs.access(path.join(paths.profilesDir, targetId), fs.constants.R_OK);
            } catch {
              auditMirroringLogger.warn(
                `signal/remountProfile rejected reason=invalid_target target_profile_id=${targetId}`,
              );
              return { restart_required: false, initiated: false, error_message: 'invalid_target' };
            }
            // MountedRuntime.swap emits markers 2 (swap_start) + 3
            // (mounted_profile_changed) via the SAME auditMirroringLogger.
            const swapped = await mountedRuntime.swap(targetId, reason);
            if (swapped) {
              // Marker 4 — outbound plugin/onProfileRemountComplete AFTER
              // successful swap (after `mounted_profile_changed`).
              fireOnProfileRemountComplete(targetId, true, reason);
              return { restart_required: false, initiated: true };
            }
            // C-DESKTOP-REMOUNT-SUBSTRATE-FAILURE-CONTRACT — NEVER fire
            // plugin/onProfileRemountComplete on swap failure.
            return { restart_required: false, initiated: false, error_message: 'swap_failed' };
          },
        },
      });

      // Helper: outbound plugin/onProfileRemountComplete fanout via the v2
      // additive PluginLifecycle.notifyAllPlugins generic broadcast helper
      // (plan §1.5.0). The auditMirroringLogger.info line BEFORE
      // notifyAllPlugins is marker #4 of the strict-order chain — the
      // production audit-log surface gets it via PluginAuditLog.append in
      // the wrapper (v2-rework fix; no harness compensation).
      function fireOnProfileRemountComplete(
        profileId: string,
        ok: boolean,
        reason: string,
      ): void {
        auditMirroringLogger.info(
          `plugin/onProfileRemountComplete profile_id=${profileId} ok=${String(ok)} reason=${reason}`,
        );
        lifecycle.notifyAllPlugins('plugin/onProfileRemountComplete', {
          profile_id: profileId,
          ok,
          reason,
        });
      }

      await lifecycle.startAll();
    } catch (err) {
      log.warn(`rinq plugin host setup failed: ${String(err)}`);
    }
  })();
}
