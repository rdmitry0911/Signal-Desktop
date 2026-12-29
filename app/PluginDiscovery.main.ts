// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Finds plugin packages in exactly two places and nowhere else:
//   1. Bundled       — <app.getAppPath()>/plugins/<directory>/
//   2. User-install  — <base userData>/plugins/<directory>/
// Reference doc: Signal-plugin/docs/rinq-desktop-plugin-runtime-contract.md.
//
// Nothing here is trusted yet; see PluginPackage and PluginRegistry.

import { app } from 'electron';
import { access, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { createLogger } from '../ts/logging/log.std.js';
import { getBaseUserDataPath } from '../ts/util/rinqProfileSelection.node.js';
import { MANIFEST_FILE, SIGNATURE_FILE } from './PluginPackage.node.js';

const log = createLogger('PluginDiscovery');

export type PluginOrigin = 'bundled' | 'user-install';

export type PluginDirectory = Readonly<{
  path: string;
  name: string;
  origin: PluginOrigin;
}>;

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function scanRoot(
  root: string,
  origin: PluginOrigin
): Promise<Array<PluginDirectory>> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn(`cannot read the ${origin} plugins: ${String(error)}`);
    }
    return [];
  }
  const found: Array<PluginDirectory> = [];
  for (const entry of entries) {
    const { name } = entry;
    const path = join(root, name);
    // A link is kept, so that the user sees why it is refused.
    if (
      !entry.isFile() &&
      // eslint-disable-next-line no-await-in-loop
      ((await exists(join(path, MANIFEST_FILE))) ||
        // eslint-disable-next-line no-await-in-loop
        (await exists(join(path, SIGNATURE_FILE))))
    ) {
      found.push({ path, name, origin });
    }
  }
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

/** All directories that look like a plugin, the bundled ones first. */
export async function findPluginDirectories(): Promise<Array<PluginDirectory>> {
  const userData = getBaseUserDataPath() ?? app.getPath('userData');
  const roots = await Promise.all([
    scanRoot(join(app.getAppPath(), 'plugins'), 'bundled'),
    scanRoot(join(userData, 'plugins'), 'user-install'),
  ]);
  return roots.flat();
}
