"use strict";

// Stage the Rinq multi-profile Desktop plugin into the packaged app tree.
//
// Closure: rinq-desktop-plugin-runtime-contract (D1/D2).
//
// Signal-Desktop's host scanner reads <app.getAppPath()>/plugins/<plugin_id>/
// at runtime. electron-builder only sees files that exist under this repo, so
// this script builds the sibling plugin's Desktop artifact and copies the flat
// dist into ./plugins/org.rinq.multi-profile/ before build:release packages
// the app. The result is a bundled plugin root visible to PluginDiscovery.

const {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
} = require("node:fs");
const { join, resolve } = require("node:path");
const { spawnSync } = require("node:child_process");

const DESKTOP_ROOT = resolve(__dirname, "..");
const WORKSPACE_ROOT = resolve(DESKTOP_ROOT, "..");
const PLUGIN_ID = "org.rinq.multi-profile";
const PLUGIN_DESKTOP_ROOT = join(
  WORKSPACE_ROOT,
  "rinq-multiprofile-plugin",
  "desktop"
);
const PLUGIN_DIST = join(PLUGIN_DESKTOP_ROOT, "dist");
const TARGET_DIR = join(DESKTOP_ROOT, "plugins", PLUGIN_ID);

function runPluginBuild() {
  const buildScript = join(PLUGIN_DESKTOP_ROOT, "build.mjs");
  if (!existsSync(buildScript)) {
    throw new Error(`missing desktop plugin build script: ${buildScript}`);
  }

  const result = spawnSync(process.execPath, [buildScript], {
    cwd: PLUGIN_DESKTOP_ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

  if (result.status !== 0) {
    throw new Error(
      [
        `desktop plugin build failed with exit ${result.status}`,
        result.stdout.trim(),
        result.stderr.trim(),
      ]
        .filter(Boolean)
        .join("\n")
    );
  }

  if (result.stdout.trim()) {
    process.stdout.write(result.stdout);
    if (!result.stdout.endsWith("\n")) {
      process.stdout.write("\n");
    }
  }
}

function copyDist() {
  const manifest = join(PLUGIN_DIST, "signal_plugin.json");
  const entrypoint = join(PLUGIN_DIST, "index.mjs");
  if (!existsSync(manifest) || !existsSync(entrypoint)) {
    throw new Error(
      `desktop plugin dist is incomplete: expected ${manifest} and ${entrypoint}`
    );
  }

  rmSync(TARGET_DIR, { recursive: true, force: true });
  mkdirSync(TARGET_DIR, { recursive: true });

  for (const name of readdirSync(PLUGIN_DIST)) {
    if (!name.endsWith(".mjs") && name !== "signal_plugin.json") {
      continue;
    }
    copyFileSync(join(PLUGIN_DIST, name), join(TARGET_DIR, name));
  }

  console.log(
    JSON.stringify(
      {
        plugin_id: PLUGIN_ID,
        source: PLUGIN_DIST,
        target: TARGET_DIR,
      },
      null,
      2
    )
  );
}

function main() {
  if (!existsSync(PLUGIN_DESKTOP_ROOT)) {
    throw new Error(`missing desktop plugin source: ${PLUGIN_DESKTOP_ROOT}`);
  }

  runPluginBuild();
  copyDist();
}

main();
