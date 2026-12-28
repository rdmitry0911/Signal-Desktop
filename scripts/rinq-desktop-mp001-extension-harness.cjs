// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Module test for the other states of the MP-001 account list. See
// rinq-desktop-harness-lib.cjs for what is real.

const fs = require('node:fs');
const path = require('node:path');
const {
  finish,
  run,
  runWithoutPlugin,
  startHost,
} = require('./rinq-desktop-harness-lib.cjs');

function seed(root) {
  const write = (file, content) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  };
  write('runtime/default_profile', 'A');
  write('profiles/A/config.json', '{"display_name":"Account Alpha"}');
  write('profiles/B/config.json', '{"display_name":"Account Beta"}');
  write('profiles/B/plugin-state.json', '{"unread_count":4}');
}

run(async args => {
  const { branch, phase, runtimeRoot: root } = args;
  if (phase === 'plugin-absent') {
    finish(args, { phase, ...(await runWithoutPlugin(root)) });
  }
  seed(root);
  process.env.RINQ_PLUGIN_AUDIT_DIR ??= path.join(root, 'audit');

  const host = await startHost({
    root,
    config: { ui_acceptance_mode: branch },
    withoutGrants:
      branch === 'denied_capability' ? ['signal/listProfiles'] : [],
    wrapHandlers: handlers => ({
      ...handlers,
      ...(branch === 'error_state' && {
        'signal/listProfiles': async () => {
          throw new Error('forced failure');
        },
      }),
      ...(branch === 'empty_state' && {
        'signal/listProfiles': async () => [],
      }),
    }),
  });
  const { view } = await host.render();
  finish(args, {
    phase,
    branch,
    state: view.state,
    profiles_visible: view.items.length,
    denied: host.readAudit().includes('"outcome":"denied"'),
  });
});
