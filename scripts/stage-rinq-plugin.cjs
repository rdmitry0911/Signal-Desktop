'use strict';

// Stage the Rinq multi-profile Desktop plugin into the packaged app tree.
//
// Closure: rinq-desktop-plugin-runtime-contract (D1/D2).
//
// Signal-Desktop's host scanner reads <app.getAppPath()>/plugins/<plugin_id>/
// at runtime. electron-builder only sees files that exist under this repo, so
// this script builds the sibling plugin's Desktop artifact, signed with the key
// in SPP_PACKAGE_KEY, and copies the package into ./plugins/ before build:release
// packages the app. The result is a bundled plugin root visible to PluginDiscovery.

const { cpSync, existsSync, rmSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { spawnSync } = require('node:child_process');

const DESKTOP_ROOT = resolve(__dirname, '..');
const WORKSPACE_ROOT = resolve(DESKTOP_ROOT, '..');
const PLUGIN_ID = 'org.rinq.multi-profile';
const PLUGIN_DESKTOP_ROOT = join(
  WORKSPACE_ROOT,
  'rinq-multiprofile-plugin',
  'desktop'
);
const PLUGIN_PACKAGE = join(PLUGIN_DESKTOP_ROOT, 'dist', 'package');
const TARGET_DIR = join(DESKTOP_ROOT, 'plugins', PLUGIN_ID);

function runPluginBuild() {
  const buildScript = join(PLUGIN_DESKTOP_ROOT, 'build.mjs');
  if (!existsSync(buildScript)) {
    throw new Error(`missing desktop plugin build script: ${buildScript}`);
  }

  const result = spawnSync(process.execPath, [buildScript], {
    cwd: PLUGIN_DESKTOP_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  if (result.status !== 0) {
    throw new Error(
      [
        `desktop plugin build failed with exit ${result.status}`,
        result.stdout.trim(),
        result.stderr.trim(),
      ]
        .filter(Boolean)
        .join('\n')
    );
  }

  if (result.stdout.trim()) {
    process.stdout.write(result.stdout);
    if (!result.stdout.endsWith('\n')) {
      process.stdout.write('\n');
    }
  }
}

function main() {
  rmSync(TARGET_DIR, { recursive: true, force: true });
  // Without the key of the developer the app would refuse the plugin at every
  // start, so it is better not to ship it.
  if (!process.env.SPP_PACKAGE_KEY) {
    console.warn('SPP_PACKAGE_KEY is not set: no plugin is bundled');
    return;
  }
  runPluginBuild();
  // Exactly the signed files; the app refuses any other file next to them.
  if (!existsSync(join(PLUGIN_PACKAGE, 'signal_plugin.sig'))) {
    throw new Error(`${PLUGIN_PACKAGE} is not signed`);
  }
  cpSync(PLUGIN_PACKAGE, TARGET_DIR, { recursive: true });
  console.log(JSON.stringify({ plugin_id: PLUGIN_ID, target: TARGET_DIR }));
}

main();
