// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { assert } from 'chai';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  checkSandbox,
  getMacProfile,
  getSandboxCommand,
} from '../../../app/PluginSandbox.node.js';
import { preparePluginDirectories } from '../../../app/PluginState.node.js';

describe('PluginSandbox', () => {
  let root: string;
  let directories: Record<
    'pluginDir' | 'stateDir' | 'exchangeDir' | 'socketDir',
    string
  >;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'plugin-sandbox-')));
    const make = (name: string) => {
      mkdirSync(join(root, name));
      return join(root, name);
    };
    directories = {
      pluginDir: make('package'),
      stateDir: make('state'),
      exchangeDir: make('exchange'),
      socketDir: make('socket'),
    };
    writeFileSync(join(root, 'secret'), 'secret');
    writeFileSync(join(root, 'package', 'file'), 'packaged');
    writeFileSync(join(root, 'exchange', 'file'), 'given');
  });
  afterEach(() => rmSync(root, { recursive: true }));

  it('puts every path into the profile of macOS as a quoted string', () => {
    const profile = getMacProfile({
      ...directories,
      stateDir: '/a "b") (allow default',
      appPaths: [],
    });
    assert.include(profile, '(deny default)');
    assert.notInclude(
      profile.replace(/"(\\.|[^"\\])*"/g, '""'),
      '(allow default'
    );
    assert.include(profile, JSON.stringify('/a "b") (allow default'));
  });

  it('gives a program only what it needs (Linux)', async function (this: Mocha.Context) {
    if (process.platform !== 'linux' || (await checkSandbox()) != null) {
      this.skip();
    }
    process.env.PLUGIN_TEST_TOKEN = 'secret';
    const { file, args, env, cwd } = getSandboxCommand({
      ...directories,
      appPaths: [],
      program: '/bin/sh',
      args: [
        '-c',
        `cat file ${root}/exchange/file; echo
         echo ok > ${root}/state/out
         for f in ${root}/secret ${homedir()} /etc/passwd /run/user /var/log; do
           test -e $f && echo "sees $f"
         done
         for f in ${root}/package/file ${root}/exchange/new; do
           (echo x > $f) 2>/dev/null && echo "writes $f"
         done
         ls -l /proc/self/fd | sed 's/.*->/open/';
         env | sort; cat /proc/[0-9]*/environ | tr '\\0' '\\n'; ls /proc | grep -c '^[0-9]'; cat /proc/net/dev | grep -c :`,
      ],
      env: { ONLY: 'this' },
    });
    // Chromium leaves files open like this.
    const leave = 'exec 3</etc/hostname 47</etc/hostname; exec "$@"';
    const output = execFileSync('bash', ['-c', leave, 'x', file, ...args], {
      env,
      cwd,
    }).toString();
    delete process.env.PLUGIN_TEST_TOKEN;
    assert.match(output, /^packagedgiven\n/);
    assert.notMatch(output, /sees|writes|secret|TOKEN|hostname/);
    assert.include(output, 'ONLY=this');
    assert.strictEqual(
      readFileSync(join(root, 'state', 'out'), 'utf8'),
      'ok\n'
    );
    // Only the loopback of its own network.
    assert.match(output, /\n1\n$/);
  });

  describe('preparePluginDirectories', () => {
    const profile = '0123456789abcdef';
    const prepare = (developerKey: string, servesProfiles = true) =>
      preparePluginDirectories({
        base: root,
        pluginId: 'dev.example.plugin',
        developerKey,
        servesProfiles,
      });
    const old = () => join(root, 'multi-profile', 'profiles', profile);

    beforeEach(() => {
      for (const [name, data] of Object.entries({
        'plugin-state.json': '{"unread":1}',
        'pending/1.json': '1',
        'config.json': '{"key":"secret"}',
      })) {
        mkdirSync(dirname(join(old(), name)), { recursive: true });
        writeFileSync(join(old(), name), data);
      }
    });

    it('moves the old files once, and only for the first key', async () => {
      const first = await prepare('AAAA');
      const moved = join(first.stateDir, 'profiles', profile);
      assert.strictEqual(
        readFileSync(join(moved, 'plugin-state.json'), 'utf8'),
        '{"unread":1}'
      );
      assert.isTrue(existsSync(join(moved, 'pending', '1.json')));
      assert.isFalse(existsSync(join(old(), 'pending')));
      assert.isTrue(existsSync(join(old(), 'config.json')));
      assert.isFalse(existsSync(join(moved, 'config.json')));

      const second = await prepare('BBBB');
      assert.notStrictEqual(second.stateDir, first.stateDir);
      assert.isFalse(existsSync(join(second.stateDir, 'profiles')));
      assert.strictEqual((await prepare('AAAA')).stateDir, first.stateDir);
      assert.isTrue(existsSync(join(moved, 'pending', '1.json')));
    });

    it('does not follow links and leaves other plugins alone', async () => {
      rmSync(join(old(), 'plugin-state.json'));
      symlinkSync(join(root, 'secret'), join(old(), 'plugin-state.json'));
      const { stateDir } = await prepare('AAAA');
      assert.isFalse(
        existsSync(join(stateDir, 'profiles', profile, 'plugin-state.json'))
      );
      const other = await prepare('CCCC', false);
      assert.isFalse(existsSync(join(other.stateDir, 'profiles')));
    });

    it('empties the files that the user brought in earlier', async () => {
      const { exchangeDir } = await prepare('AAAA');
      writeFileSync(join(exchangeDir, 'left'), '');
      await prepare('AAAA');
      assert.isFalse(existsSync(join(exchangeDir, 'left')));
    });
  });
});
