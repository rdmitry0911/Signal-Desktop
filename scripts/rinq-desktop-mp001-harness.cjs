// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Module test for MP-001 (profile list) and for the grants that every call
// needs. See rinq-desktop-harness-lib.cjs for what is real.

const assert = require('node:assert');
const { setTimeout: sleep } = require('node:timers/promises');
const {
  finish,
  run,
  runWithoutPlugin,
  startHost,
} = require('./rinq-desktop-harness-lib.cjs');

const GRANT_TTL_MS = 600;

run(async args => {
  const root = args.runtimeRoot;
  if (args.phase === 'plugin-absent') {
    finish(args, { phase: args.phase, ...(await runWithoutPlugin(root)) });
  }
  const bundle = process.env.RINQ_DESKTOP_MP001_PLUGIN_BUNDLE;
  const host = await startHost({ root, bundle, grantTtlMs: GRANT_TTL_MS });
  const descriptor = await host.render();
  const { items } = descriptor.view;
  assert(items.length >= 2);

  // Renewed tokens keep working after the first ones have expired...
  await sleep(GRANT_TTL_MS * 1.5);
  assert.strictEqual((await host.render()).view.items.length, items.length);
  // ...and without renewal the same call is denied.
  host.stop();
  await sleep(GRANT_TTL_MS * 1.5);
  assert.strictEqual((await host.render()).view.state, 'error');
  assert.match(host.readAudit(), /"outcome":"denied".*"detail":"expired"/);

  finish(args, { phase: args.phase, grants_renewed: true, ...descriptor });
});
