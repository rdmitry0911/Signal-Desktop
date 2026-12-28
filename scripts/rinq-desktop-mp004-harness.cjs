// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Module test for MP-004 (switch profile). The restart is simulated by a second
// host and a new plugin instance. See rinq-desktop-harness-lib.cjs.

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const {
  finish,
  run,
  runWithoutPlugin,
  startHost,
} = require('./rinq-desktop-harness-lib.cjs');

run(async args => {
  const root = args.runtimeRoot;
  if (args.phase === 'plugin-absent') {
    finish(args, { phase: args.phase, ...(await runWithoutPlugin(root)) });
  }
  const bundle = process.env.RINQ_DESKTOP_MP004_PLUGIN_BUNDLE;
  const first = await startHost({ root, bundle });
  const before = await first.render();

  // Ids that could leave the profiles directory never reach a file.
  for (const id of ['../../evil', '..', '/etc', 'A/../B', 'missing', '']) {
    await assert.rejects(first.act('switch', { profile_id: id }));
  }
  assert.strictEqual(first.readPointer(), 'A');
  assert.strictEqual(first.getRelaunches(), 0);

  const result = await first.act('switch', { profile_id: 'B' });
  assert.strictEqual(first.getRelaunches(), 1);
  first.stop();

  const second = await startHost({ root, bundle });
  await second.finishMount();
  const after = await second.render();
  second.stop();

  finish(args, {
    phase: args.phase,
    descriptor_before: before,
    descriptor_after: after,
    switch_result: result,
    pointer_after_switch: second.readPointer(),
    mounted_after_switch: second.mounted,
    b_pending_files: fs.readdirSync(path.join(root, 'profiles/B/pending')),
  });
});
