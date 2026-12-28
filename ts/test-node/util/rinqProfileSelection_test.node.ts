// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { assert } from 'chai';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  beginRemount,
  getProfileDir,
  getProfilesRoot,
  isValidProfileId,
  readPointer,
  readRemount,
  selectProfile,
  usesProfiles,
  writePointer,
  writeRemount,
} from '../../util/rinqProfileSelection.node.js';

describe('rinqProfileSelection', () => {
  let base: string;
  let root: string;
  let plugins: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'rinq-profiles-'));
    root = getProfilesRoot(base);
    plugins = join(base, 'plugins');
    mkdirSync(join(root, 'profiles', 'B'), { recursive: true });
    mkdirSync(join(root, 'runtime'));
  });

  afterEach(() => {
    rmSync(base, { recursive: true });
  });

  function setPointer(content: string): void {
    writeFileSync(join(root, 'runtime', 'default_profile'), content);
  }

  function installPlugin(requests: object): void {
    mkdirSync(join(plugins, 'example'), { recursive: true });
    writeFileSync(
      join(plugins, 'example', 'signal_plugin.json'),
      JSON.stringify({ requests })
    );
  }

  it('accepts only ids that are one plain path segment', () => {
    for (const id of ['default', 'B', 'a-b_1', 'x'.repeat(64)]) {
      assert.isTrue(isValidProfileId(id), id);
    }
    for (const id of [
      '',
      '.',
      '..',
      '../B',
      'a/b',
      'a\\b',
      'a.b',
      '-a',
      'B\n',
      'B\0',
      'x'.repeat(65),
      null,
      1,
    ]) {
      assert.isFalse(isValidProfileId(id), String(id));
      // eslint-disable-next-line no-loop-func
      assert.throws(() => getProfileDir(root, id as string));
    }
  });

  it('ignores the pointer unless a plugin may switch profiles', () => {
    setPointer('B');
    assert.isFalse(usesProfiles(base, [plugins]));
    installPlugin({ 'signal/listProfiles': {} });
    assert.isFalse(usesProfiles(base, [plugins]));
    installPlugin({ 'signal/setDefaultProfile': {} });
    assert.isTrue(usesProfiles(base, [plugins]));
  });

  it('selects the data directory of the profile in the pointer', () => {
    assert.deepEqual(selectProfile(base), {
      id: 'default',
      userDataPath: base,
    });
    setPointer('B\n');
    assert.deepEqual(selectProfile(base), {
      id: 'B',
      userDataPath: join(root, 'profiles', 'B', 'data'),
    });
  });

  it('falls back to the primary profile on a bad pointer', () => {
    symlinkSync(tmpdir(), join(root, 'profiles', 'link'));
    symlinkSync(tmpdir(), join(root, 'profiles', 'B', 'data'));
    for (const id of ['', '../..', 'missing', 'link', 'B', 'default']) {
      setPointer(id);
      assert.strictEqual(selectProfile(base).userDataPath, base, id);
    }
  });

  it('replaces the pointer atomically and only with a known profile', () => {
    writePointer(root, 'B');
    assert.strictEqual(readPointer(root), 'B');
    assert.throws(() => writePointer(root, 'missing'));
    assert.throws(() => writePointer(root, '../B'));
    assert.strictEqual(readPointer(root), 'B');
    assert.deepEqual(readdirSync(join(root, 'runtime')), ['default_profile']);
  });

  it('returns to the previous profile when the first start failed', () => {
    writePointer(root, 'B');
    const remount = { target: 'B', from: 'default', reason: 'manual_switch' };
    writeRemount(root, remount);

    beginRemount(root);
    assert.strictEqual(readPointer(root), 'B');
    assert.strictEqual(readRemount(root)?.state, 'started');

    beginRemount(root);
    assert.strictEqual(readPointer(root), 'default');
    assert.strictEqual(readRemount(root)?.state, 'failed');

    beginRemount(root);
    assert.strictEqual(readPointer(root), 'default');
    assert.isTrue(existsSync(join(root, 'profiles', 'B')));
  });
});
