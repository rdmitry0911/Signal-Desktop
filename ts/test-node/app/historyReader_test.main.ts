// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { assert } from 'chai';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { HistoryReader } from '../../../app/historyReader.main.js';
import type { readIsolatedBackup } from '../../../app/IsolatedBackup.main.js';
import type { BackupAccount } from '../../types/IsolatedBackup.std.js';

const ACCOUNT = {} as BackupAccount;

describe('HistoryReader', () => {
  let root: string;
  let userData: string;
  let snapshot: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'history-reader-')));
    userData = join(root, 'data');
    snapshot = join(root, 'SignalBackups', 'snapshot');
    mkdirSync(userData);
    mkdirSync(snapshot, { recursive: true });
    writeFileSync(join(snapshot, 'main'), 'backup');
  });
  afterEach(() => rmSync(root, { recursive: true }));

  const read = (readBackup: typeof readIsolatedBackup) =>
    new HistoryReader(userData, readBackup).read(
      snapshot,
      ACCOUNT,
      () => undefined
    );

  it('starts with an empty directory and a new key each time', async () => {
    const work = join(userData, 'added-history');
    const readOnce = () =>
      read(async options => {
        assert.strictEqual(options.directory, work);
        assert.strictEqual(options.snapshotDir, snapshot);
        assert.deepEqual(readdirSync(join(work, 'profile')), []);
        writeFileSync(join(work, 'profile', 'file'), 'left over');
      });
    const first = await readOnce();
    const second = await readOnce();
    assert.strictEqual(first.profileDir, join(work, 'profile'));
    assert.match(first.key, /^[0-9a-f]{64}$/);
    assert.notStrictEqual(first.key, second.key);
  });

  it('leaves nothing after a failure, and nothing of an interrupted run', async () => {
    let error;
    try {
      await read(async ({ directory }) => {
        writeFileSync(join(directory, 'file'), 'half');
        throw new Error('broken');
      });
    } catch (e) {
      error = e;
    }
    assert.include(String(error), 'broken');
    assert.isFalse(existsSync(join(userData, 'added-history')));

    mkdirSync(join(userData, 'added-history', 'profile'), { recursive: true });
    await new HistoryReader(userData, async () => undefined as never).clean();
    assert.deepEqual(readdirSync(userData), []);
    assert.isTrue(existsSync(join(snapshot, 'main')));
  });
});
