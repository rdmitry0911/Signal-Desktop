// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { assert } from 'chai';
import { spawn } from 'node:child_process';

import { ProfileWindows } from '../../../app/ProfileWindows.node.ts';

// Stands for the app with one more account.
const PROGRAM = `
  let seq = 0;
  process.on('message', ({ seq: id, method, params }) => {
    if (method === 'echo') process.send({ seq: id, result: params });
    if (method === 'fail') process.send({ seq: id, error: 'no' });
    if (method === 'crash') process.exit(3);
    if (method === 'restart') { process.send({ seq: 1000, method: 'restart' }, () => process.exit()); }
    if (method === 'quit') process.exit();
    if (method === 'show') { process.send({ seq: ++seq, method: 'visible', params: true }); process.send({ seq: id, result: null }); }
  });
  process.on('disconnect', () => process.exit());
`;

describe('ProfileWindows', () => {
  let windows: ProfileWindows;
  let events: Array<string>;
  let pids: Array<number | undefined>;

  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise(resolve => {
        setTimeout(resolve, 20);
      });
    }
    assert.isTrue(check());
  };

  const getError = (promise: Promise<unknown>) =>
    promise.then(
      () => 'no error',
      (error: Error) => error.message
    );

  beforeEach(() => {
    events = [];
    pids = [];
    windows = new ProfileWindows({
      handlers: {
        visible: (id, isVisible) => events.push(`visible ${id} ${isVisible}`),
      },
      beforeOpen: async id => {
        events.push(`before ${id}`);
      },
      onClosed: id => events.push(`closed ${id}`),
      spawnProfile: () => {
        const child = spawn(process.execPath, ['-e', PROGRAM], {
          stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        });
        pids.push(child.pid);
        return child;
      },
    });
  });

  afterEach(() => windows.closeAll());

  it('opens each profile once and shows it the next time', async () => {
    await Promise.all([windows.open('B'), windows.open('B')]);
    await windows.open('B');
    assert.lengthOf(pids, 1);
    assert.isTrue(windows.isOpen('B'));
    await until(() => events.includes('visible B true'));
    await windows.open('C');
    assert.lengthOf(pids, 2);
  });

  it('answers calls and passes errors on', async () => {
    await windows.open('B');
    assert.deepEqual(await windows.call('B', 'echo', { a: [1] }), { a: [1] });
    assert.strictEqual(await getError(windows.call('B', 'fail')), 'no');
    assert.match(await getError(windows.call('C', 'echo')), /not open/);
  });

  it('notices a crash, and a call that is waiting fails', async () => {
    await windows.open('B');
    assert.match(await getError(windows.call('B', 'crash')), /has ended/);
    await until(() => events.includes('closed B'));
    assert.isFalse(windows.isOpen('B'));
  });

  it('starts a profile again when it asks for it', async () => {
    await windows.open('B');
    windows.call('B', 'restart').catch(() => undefined);
    await until(() => pids.length === 2 && windows.isOpen('B'));
    assert.notInclude(events, 'closed B');
    assert.strictEqual(await windows.call('B', 'echo', 1), 1);
  });

  it('closes one or all, and nothing opens after that', async () => {
    await Promise.all([windows.open('B'), windows.open('C')]);
    await windows.close('B');
    assert.isFalse(windows.isOpen('B'));
    assert.isTrue(windows.isOpen('C'));
    await windows.closeAll();
    assert.isFalse(windows.isOpen('C'));
    assert.match(await getError(windows.open('B')), /closing/);
  });
});
