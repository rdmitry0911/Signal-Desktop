// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Module test for MP-005 (delete profile). Needs a plugin build with a
// developer key and a running license server, see SPP_* in the caller: deletes
// are unlocked by a real lease. See rinq-desktop-harness-lib.cjs.

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const {
  finish,
  run,
  runWithoutPlugin,
  startHost,
} = require('./rinq-desktop-harness-lib.cjs');

run(async args => {
  const { scenario, runtimeRoot: root } = args;
  if (scenario === 'plugin-absence') {
    finish(args, { scenario, ...(await runWithoutPlugin(root)) });
  }
  const bundle = process.env.RINQ_DESKTOP_MP005_PLUGIN_BUNDLE;
  const exists = id => fs.existsSync(path.join(root, 'profiles', id));
  const labels = ({ view }, id) =>
    view.items
      .find(item => item.id === id)
      ?.controls.map(control => control.label) ?? null;

  let host = await startHost({
    root,
    bundle,
    wrapHandlers: handlers => ({
      ...handlers,
      ...(scenario === 'current-setdefault-fail' && {
        'signal/setDefaultProfile': async () => {
          throw new Error('forced failure');
        },
      }),
      ...(scenario === 'current-remount-not-initiated' && {
        'signal/remountProfile': async () => ({ initiated: false }),
      }),
    }),
  });
  const calls = [...host.calls];

  // The lease arrives in the background.
  let before = await host.render();
  for (
    let i = 0;
    i < 100 && !before.view.actions.includes('delete_account');
    i += 1
  ) {
    await sleep(100);
    before = await host.render();
  }
  assert(before.view.actions.includes('delete_account'), 'no license');
  host.calls.length = 0;

  const pointerBefore = host.readPointer();
  const ask = id => host.act('delete_account', id ? { account_id: id } : {});
  const confirm = id => host.act('confirm_delete_yes', { account_id: id });
  const changesProfile = () =>
    host.calls.some(({ method }) => /setDefault|remount/.test(method));
  const isUntouched = () => {
    assert(exists('A') && exists('B') && !changesProfile());
  };

  if (scenario === 'inactive-confirm') {
    assert.strictEqual((await ask('B')).pending, true);
    assert(exists('B'), 'nothing is deleted before the confirmation');
    assert.strictEqual((await confirm('B')).removed, true);
    assert(!exists('B') && exists('A') && !changesProfile());
  } else if (scenario === 'inactive-cancel') {
    await ask('B');
    assert.deepStrictEqual(labels(await host.render(), 'B'), [
      'Switch',
      'Cancel',
      'Confirm',
    ]);
    await host.act('confirm_delete_no');
    assert.deepStrictEqual(labels(await host.render(), 'B'), [
      'Switch',
      'Delete',
    ]);
    isUntouched();
  } else if (scenario === 'no-pending-noop') {
    await host.act('confirm_delete_no');
    assert.strictEqual((await confirm('B')).guard, 'no_pending_candidate');
    isUntouched();
  } else if (scenario === 'delete-missing-account') {
    assert.strictEqual((await ask()).guard, 'missing_account_id');
    assert.strictEqual((await ask('../A')).guard, 'missing_account_id');
    isUntouched();
  } else if (scenario === 'delete-unknown-account') {
    assert.strictEqual((await ask('unknown')).guard, 'unknown_account_id');
    isUntouched();
  } else if (scenario === 'confirm-mismatch') {
    await ask('B');
    assert.strictEqual(
      (await confirm('A')).guard,
      'pending_candidate_mismatch'
    );
    isUntouched();
  } else if (scenario === 'primary-guard') {
    assert.strictEqual((await ask('default')).guard, 'primary_profile');
    assert.deepStrictEqual(labels(before, 'default'), ['Switch']);
    isUntouched();
  } else if (scenario === 'last-guard') {
    assert.strictEqual((await ask('default')).guard, 'sole_profile');
    assert.deepStrictEqual(labels(before, 'default'), []);
    assert(!changesProfile());
  } else if (scenario === 'current-success') {
    await ask('A');
    assert.strictEqual((await confirm('A')).restart_required, true);
    assert.strictEqual(host.getRelaunches(), 1);
    assert(exists('A'), 'the open profile is deleted only after the restart');
    calls.push(...host.calls);
    host.stop();
    host = await startHost({ root, bundle });
    await host.finishMount();
    assert.notStrictEqual(host.mounted, 'A');
    assert(!exists('A') && exists('B'));
  } else if (
    scenario === 'current-setdefault-fail' ||
    scenario === 'current-remount-not-initiated'
  ) {
    await ask('A');
    await assert.rejects(confirm('A'));
    assert.strictEqual(host.readPointer(), 'A');
    assert.strictEqual(host.getRelaunches(), 0);
    await host.finishMount();
    assert(exists('A'), 'a failed delete leaves no mark behind');
  } else {
    throw new Error(`unknown scenario ${scenario}`);
  }

  const after = await host.render();
  host.stop();
  finish(args, {
    scenario,
    pointer_before: pointerBefore,
    pointer_after: host.readPointer(),
    labels_after: { A: labels(after, 'A'), B: labels(after, 'B') },
    signal_calls: [...calls, ...host.calls],
    audit_log: host.auditPath,
  });
});
