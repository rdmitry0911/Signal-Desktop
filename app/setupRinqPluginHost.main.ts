// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Single-line wiring for the Rinq generic plugin host runtime.
//
// Closure (host wiring base): rinq-desktop-plugin-runtime-contract.
// Closure (4 host handlers + RINQ_PLUGIN_PROFILES_DIR exposure):
//   rinq-desktop-mp-001-profile-list-navigation-tab-l3-proof v3.
// Reference docs:
//   Signal-plugin/docs/rinq-desktop-plugin-runtime-contract.md
//   Signal-plugin/commit-approval/contracts/CONTRACT_CLOSURE_rinq-desktop-mp-001-profile-list-navigation-tab-l3-proof.md
//
// Called once from app/main.main.ts' `app.on('ready', ...)` handler. Pure
// fire-and-forget — never blocks Signal startup, never raises into the
// caller. When no plugins are discovered (the default state for users
// without any Rinq plugin installed), this function is a no-op: no
// PluginHost is spawned and Signal-Desktop's behavior is identical to its
// pre-existing single-app shape (per the rollback / falsification clause
// in the closure plan §8). This preserves C-NO-PLUGIN at the donor layer.
//
// MP-001 (closure rinq-desktop-mp-001-profile-list-navigation-tab-l3-proof
// plan v3 §1.5.3): the previously-empty `signalHandlers: {}` slot is now
// populated with 4 generic read-only host handlers
// (signal/getDefaultProfile, signal/listProfiles, signal/readProfileDb,
// signal/getProfile) sourced from the runtime-root layout resolved via
// `resolveRinqProfilePaths()`. The 4 handlers are pure-read of
// `<root>/runtime/default_profile` + `<root>/profiles/<id>/config.json`;
// they never read or interpret `plugin-state.json` (plugin-owned policy
// per binding #3). The plugin's data-dir convention is exposed via the
// `RINQ_PLUGIN_PROFILES_DIR` env var (plan v3 §1.5.3 v2 addition) so the
// plugin's `readPluginShellState` Node helper can read its own shell-state
// without donor mediation.

import { createLogger } from '../ts/logging/log.std.js';
import { resolveRinqProfilePaths } from '../ts/util/rinqProfilePaths.node.js';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

const log = createLogger('setupRinqPluginHost');

export function setupRinqPluginHost(): void {
  // Lazy-import the lifecycle module so that, when no plugins are present,
  // the cost of loading the host is amortised across startup.
  // Errors are swallowed and logged — a failure here MUST NOT take down
  // Signal-Desktop's main process. The plugin host is additive substrate.
  void (async () => {
    try {
      const paths = resolveRinqProfilePaths();

      // MP-001 plan v3 §1.5.3 v2 addition: expose the runtime-root profiles
      // dir to the plugin process via env var so the plugin's
      // `readPluginShellState` helper can read
      // `<profiles_dir>/<id>/plugin-state.json` directly. Plain path-exposure
      // primitive — no shell-state policy in the donor (binding #3).
      process.env.RINQ_PLUGIN_PROFILES_DIR = paths.profilesDir;

      const { PluginLifecycle } = await import('./PluginLifecycle.main.js');
      const lifecycle = new PluginLifecycle({
        // MP-001 plan v3 §1.5.3: 4 generic read-only host handlers.
        // All return raw `config.json` content; missing fields (e.g.
        // display_name) are preserved so the plugin's fallback-LABEL
        // policy (binding #3) decides what to render.
        signalHandlers: {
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
                  // Raw config — missing display_name preserved (NOT filled
                  // donor-side per binding #3).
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
        },
      });
      await lifecycle.startAll();
    } catch (err) {
      log.warn(`rinq plugin host setup failed: ${String(err)}`);
    }
  })();
}
