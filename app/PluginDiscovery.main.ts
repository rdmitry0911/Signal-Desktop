// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Generic Rinq plugin discovery for the Signal-Desktop host runtime.
//
// Closure: rinq-desktop-plugin-runtime-contract (D1 / C-DESK-DISCOVERY).
// Reference doc: Signal-plugin/docs/rinq-desktop-plugin-runtime-contract.md.
//
// Scans EXACTLY two roots, in fixed order:
//   1. Bundled       — <app.getAppPath()>/plugins/<plugin_id>/
//   2. User-install  — <app.getPath('userData')>/plugins/<plugin_id>/
//                       (Linux: ~/.config/<productName>/plugins/
//                        macOS: ~/Library/Application Support/<productName>/plugins/)
// For each subdirectory containing `signal_plugin.json`, parse + schema-
// validate, then return the list sorted deterministically by `plugin.id`.
//
// NO PATH scans, NO arbitrary $XDG_* lookups (C-DESK-DISCOVERY).
//
// Pure I/O + JSON parse; no policy. Multi-profile and other product policy
// stays in the plugin (C-POLICY).

import { app } from 'electron';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

import { createLogger } from '../ts/logging/log.std.js';
import { getBaseUserDataPath } from '../ts/util/rinqProfileSelection.node.js';

const log = createLogger('PluginDiscovery');

// Schema mirrors the protocol-v2 `PluginManifest` shape + the new
// `transport.desktop.{linux,macos}` block enumerated by
// Signal-plugin/scripts/verify-manifest-api-consistency.py (Slice 6).
const PluginMetaSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  version: z.string().min(1),
  spp_version: z.string().optional(),
  type: z.string().optional(),
  description: z.string().optional(),
  author: z.string().optional(),
  icon: z.string().optional(),
});

const RequestSchema = z
  .object({
    description: z.string().optional(),
    reason: z.string().optional(),
    required: z.boolean().optional(),
  })
  .passthrough();

const ProvideSchema = z
  .object({
    method: z.string().min(1),
    description: z.string().optional(),
    slot: z.string().optional(),
    title: z.string().optional(),
    priority: z.number().optional(),
  })
  .passthrough();

const LifecycleSchema = z
  .object({
    start_on: z.array(z.string()).optional(),
    keep_alive: z.boolean().optional(),
    restart_on_crash: z.boolean().optional(),
    max_restart_attempts: z.number().int().nonnegative().optional(),
  })
  .passthrough();

const DesktopPlatformSchema = z
  .object({
    in_process_module: z.string().endsWith('.mjs').optional(),
    socket: z.string().optional(),
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
  })
  .refine(
    v => v.in_process_module != null || v.socket != null || v.command != null,
    {
      message:
        'must declare at least one of in_process_module / socket / command',
    }
  );

const TransportSchema = z
  .object({
    desktop: z
      .object({
        linux: DesktopPlatformSchema.optional(),
        macos: DesktopPlatformSchema.optional(),
      })
      .optional(),
  })
  .optional();

const PluginManifestSchema = z.object({
  plugin: PluginMetaSchema,
  requests: z.record(z.string(), RequestSchema).optional().default({}),
  provides: z.record(z.string(), ProvideSchema).optional().default({}),
  lifecycle: LifecycleSchema.optional().default({}),
  transport: TransportSchema,
});

export type PluginManifest = z.infer<typeof PluginManifestSchema>;

export type DiscoveredPlugin = Readonly<{
  manifest: PluginManifest;
  pluginDir: string; // absolute path to the plugin's directory
  manifestPath: string; // absolute path to signal_plugin.json
  origin: 'bundled' | 'user-install';
}>;

async function readManifestFromDir(
  pluginDir: string,
  origin: DiscoveredPlugin['origin']
): Promise<DiscoveredPlugin | null> {
  const manifestPath = join(pluginDir, 'signal_plugin.json');
  let raw: string;
  try {
    raw = await readFile(manifestPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    log.warn(`unreadable manifest ${manifestPath}: ${String(err)}`);
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    log.warn(`invalid JSON in ${manifestPath}: ${String(err)}`);
    return null;
  }
  const result = PluginManifestSchema.safeParse(parsed);
  if (!result.success) {
    log.warn(
      `manifest schema violation in ${manifestPath}: ${result.error.issues
        .map(i => `${i.path.join('.')}: ${i.message}`)
        .join('; ')}`
    );
    return null;
  }
  return {
    manifest: result.data,
    pluginDir,
    manifestPath,
    origin,
  };
}

async function scanRoot(
  root: string,
  origin: DiscoveredPlugin['origin']
): Promise<Array<DiscoveredPlugin>> {
  let entries: Array<string>;
  try {
    entries = await readdir(root);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    log.warn(`cannot enumerate plugin root ${root}: ${String(err)}`);
    return [];
  }
  const out: Array<DiscoveredPlugin> = [];
  for (const name of entries) {
    const dir = join(root, name);
    let st;
    try {
      // eslint-disable-next-line no-await-in-loop
      st = await stat(dir);
    } catch {
      continue;
    }
    if (!st.isDirectory()) {
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    const found = await readManifestFromDir(dir, origin);
    if (found) {
      out.push(found);
    }
  }
  return out;
}

/**
 * Discovers all plugins reachable from the two contract-approved roots
 * (D1). User-install wins over bundled-asar when both supply the same
 * plugin id (U3 / C-ESM-PRECEDENCE per closure
 * rinq-desktop-plugin-user-install-esm): users may upgrade out-of-band
 * by dropping a newer release into
 * `<userData>/plugins/<plugin_id>/` without rebuilding the host. The
 * bundled-asar lane remains valid as the fallback when no user-install
 * copy of a plugin id exists (parent closure
 * rinq-desktop-plugin-runtime-contract already validated it).
 *
 * Sorted deterministically by `plugin.id` so the resulting plugin order is
 * reproducible across runs (matters for the release-packaging verifier's
 * evidence anchor).
 */
export async function discoverPlugins(): Promise<Array<DiscoveredPlugin>> {
  const bundledRoot = join(app.getAppPath(), 'plugins');
  const userInstallRoot = join(
    getBaseUserDataPath() ?? app.getPath('userData'),
    'plugins'
  );

  const [bundled, userInstall] = await Promise.all([
    scanRoot(bundledRoot, 'bundled'),
    scanRoot(userInstallRoot, 'user-install'),
  ]);

  // U3 dedupe: when both roots provide the same plugin.id, user-install
  // replaces bundled. Build a map keyed by plugin.id, populate bundled
  // first, then overwrite with user-install (which therefore wins).
  const byId = new Map<string, DiscoveredPlugin>();
  for (const p of bundled) {
    byId.set(p.manifest.plugin.id, p);
  }
  let overridden = 0;
  for (const p of userInstall) {
    if (byId.has(p.manifest.plugin.id)) {
      overridden += 1;
    }
    byId.set(p.manifest.plugin.id, p);
  }
  const merged = Array.from(byId.values()).sort((a, b) =>
    a.manifest.plugin.id.localeCompare(b.manifest.plugin.id)
  );

  log.info(
    `discovered ${merged.length} plugin(s): bundled=${bundled.length} userInstall=${userInstall.length} userInstall_override_of_bundled=${overridden}`
  );
  return merged;
}
