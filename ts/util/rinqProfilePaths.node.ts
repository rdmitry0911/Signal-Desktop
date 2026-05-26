// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Rinq Desktop runtime-root path resolver.
//
// Closure: rinq-desktop-mp-001-profile-list-navigation-tab-l3-proof v3.
// Reference doc: Signal-plugin/commit-approval/contracts/CONTRACT_CLOSURE_rinq-desktop-mp-001-profile-list-navigation-tab-l3-proof.md
// (C-DESKTOP-MP001-RUNTIME-ROOT).
//
// Pure substrate primitive — NO multi-profile product policy lives here.
// The donor handlers in `app/setupRinqPluginHost.main.ts` consume this
// resolver to locate the runtime-root layout
//   <root>/runtime/default_profile   (pointer file containing the active id)
//   <root>/profiles/<id>/config.json (per-profile metadata; display_name optional)
// for the 4 generic signal/* host handlers wired into the plugin host.
//
// Test override: `RINQ_DESKTOP_RUNTIME_ROOT` env var (the Shape B harness
// sets this to a mktemp'd dir per run; production unsets it).
//
// Production fallback: `<userData>/multi-profile/` — the donor remains
// generic; whether to USE multi-profile at all is plugin-owned policy
// (C-POLICY). The default fallback simply gives the resolver a stable
// shape so unit-tests don't crash when the env var is absent.

import * as path from 'node:path';

export interface RinqProfilePaths {
  runtimeRoot: string;
  defaultProfilePath: string;
  profilesDir: string;
  /** Per-profile donor runtime resource dir under `<profilesDir>/<id>/donor-runtime/`.
   *  Added by closure rinq-desktop-remount-substrate-extension-required v2 §1.5.3
   *  for the Option β `RinqDonorAuditWriter` concrete resource. Pure path
   *  resolution — no multi-profile product policy. */
  donorRuntimeDir(profileId: string): string;
  /** Per-profile pending-event dir under `<profilesDir>/<id>/pending/`.
   *  Added by closure rinq-desktop-mp-004-switch-remount-navigation-tab-l3-proof
   *  v3 §1.5.1 — `signal/importPendingProfileEvents` drains `*.json` files
   *  from this dir after a successful remount. Pure path resolution. */
  pendingDir(profileId: string): string;
}

export function resolveRinqProfilePaths(): RinqProfilePaths {
  const root = process.env.RINQ_DESKTOP_RUNTIME_ROOT
    ?? path.join(getUserDataDir(), 'multi-profile');
  const profilesDir = path.join(root, 'profiles');
  return {
    runtimeRoot: root,
    defaultProfilePath: path.join(root, 'runtime', 'default_profile'),
    profilesDir,
    donorRuntimeDir(profileId: string): string {
      return path.join(profilesDir, profileId, 'donor-runtime');
    },
    pendingDir(profileId: string): string {
      return path.join(profilesDir, profileId, 'pending');
    },
  };
}

function getUserDataDir(): string {
  // Lazy require to avoid a hard Electron dependency in Node-only test
  // contexts (e.g. the rinq-desktop-mp001-harness Shape B harness, which
  // stubs Electron's `app` module entirely). Falls back to
  // ~/.config/Signal-Desktop when not in an Electron process.
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const electron = require('electron') as { app?: { getPath?: (k: string) => string } };
    if (electron.app?.getPath) return electron.app.getPath('userData');
  } catch {
    // not in Electron context — fall through.
  }
  return path.join(process.env.HOME ?? '/tmp', '.config', 'Signal-Desktop');
}
