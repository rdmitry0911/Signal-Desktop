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
  getProfileArgument,
  getRequestedProfile,
  beginRemount,
  createProfile,
  deleteProfile,
  getProfileDir,
  getProfilesRoot,
  isValidProfileId,
  profileExists,
  readPointer,
  readProfileConfig,
  readRemount,
  selectProfile,
  usesProfiles,
  writePointer,
  writeRemount,
} from '../../util/rinqProfileSelection.node.ts';

describe('rinqProfileSelection', () => {
  let base: string;
  let root: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'rinq-profiles-'));
    root = getProfilesRoot(base);
    mkdirSync(join(root, 'profiles', 'B'), { recursive: true });
    mkdirSync(join(root, 'runtime'));
  });

  afterEach(() => {
    rmSync(base, { recursive: true });
  });

  function setPointer(content: string): void {
    writeFileSync(join(root, 'runtime', 'default_profile'), content);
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

  it('is not used until there is a pointer', () => {
    assert.isFalse(usesProfiles(base));
    setPointer('B');
    assert.isTrue(usesProfiles(base));
  });

  it('adds a complete profile and refuses unsafe or used ids', () => {
    const profiles = join(root, 'profiles');
    symlinkSync(tmpdir(), join(profiles, 'link'));
    mkdirSync(join(profiles, '.new-crashed'));
    createProfile(root, 'C', { display_name: 'New', linked: false });
    assert.isTrue(profileExists(root, 'C'));
    assert.deepEqual(readProfileConfig(root, 'C'), {
      display_name: 'New',
      linked: false,
    });
    assert.deepEqual(readdirSync(join(profiles, 'C')), ['config.json']);
    for (const id of ['default', 'B', 'C', 'link', '../x', '.new-x', '']) {
      // eslint-disable-next-line no-loop-func
      assert.throws(() => createProfile(root, id, {}));
    }
    assert.deepEqual(readdirSync(profiles).sort(), ['B', 'C', 'link']);
  });

  it('deletes a profile, but never the primary one or outside the root', () => {
    symlinkSync(tmpdir(), join(root, 'profiles', 'link'));
    const remove = (id: string) => () => deleteProfile(root, id);
    for (const id of ['default', 'link', '../runtime', 'gone']) {
      assert.throws(remove(id));
    }
    writeFileSync(join(getProfileDir(root, 'B'), 'config.json'), '{}');
    deleteProfile(root, 'B');
    assert.deepEqual(readdirSync(join(root, 'profiles')), ['link']);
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

  it('opens one more profile only if it is there and not open already', () => {
    const get = (id: string) =>
      getRequestedProfile(base, ['rinq', getProfileArgument(id)]);
    assert.strictEqual(get('B'), 'B');
    assert.isUndefined(getRequestedProfile(base, ['rinq', 'B']));
    for (const id of ['', 'default', 'missing', '../B', '..']) {
      assert.isUndefined(get(id), id);
    }
    writePointer(root, 'B');
    assert.isUndefined(get('B'), 'the first process has it');
    writePointer(root, 'default');
    symlinkSync(tmpdir(), join(root, 'profiles', 'B', 'data'));
    assert.isUndefined(get('B'), 'a link');
  });
});
