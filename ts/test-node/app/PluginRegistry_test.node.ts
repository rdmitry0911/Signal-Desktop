// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { assert } from 'chai';
import {
  createHash,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { PluginConsentStore } from '../../../app/PluginConsentStore.node.ts';
import type { PluginOrigin } from '../../../app/PluginDiscovery.main.ts';
import { PluginRegistry } from '../../../app/PluginRegistry.node.ts';
import {
  PluginConsentState,
  PluginProblem,
  type PluginPackageInfo,
} from '../../types/PluginSurface.std.ts';

const ID = 'dev.example.plugin';

type Key = Readonly<{ privateKey: KeyObject; encoded: string }>;

function createKey(): Key {
  const { privateKey, publicKey } = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
  });
  const { x, y } = publicKey.export({ format: 'jwk' });
  return {
    privateKey,
    encoded: Buffer.concat([
      Buffer.from([4]),
      Buffer.from(x ?? '', 'base64url'),
      Buffer.from(y ?? '', 'base64url'),
    ]).toString('base64url'),
  };
}

const KEY = createKey();
const OTHER_KEY = createKey();

type Requests = Record<string, { reason?: string; required?: boolean }>;

describe('PluginRegistry', () => {
  let root: string;
  let registry: PluginRegistry;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'plugin-registry-'));
    registry = createRegistry();
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /** As after a restart of the app. */
  function createRegistry(): PluginRegistry {
    return new PluginRegistry({
      consents: new PluginConsentStore(join(root, 'consent.json')),
      base: root,
      findDirectories: async () =>
        (['bundled', 'user-install'] as const).flatMap(origin =>
          existsSync(join(root, origin))
            ? readdirSync(join(root, origin)).map(name => ({
                name,
                origin,
                path: join(root, origin, name),
              }))
            : []
        ),
    });
  }

  function install({
    origin = 'user-install',
    name = ID,
    version = '1.0.0',
    key = KEY,
    signer = key,
    type = 'spp-package+v1',
    signedVersion = version,
    requests = { read: { reason: 'Read it', required: true } },
  }: {
    origin?: PluginOrigin;
    name?: string;
    version?: string;
    key?: Key;
    signer?: Key;
    type?: string;
    signedVersion?: string;
    requests?: Requests;
  } = {}): string {
    const dir = join(root, origin, name);
    rmSync(dir, { recursive: true, force: true });
    const files: Record<string, string> = {
      'signal_plugin.json': JSON.stringify({
        plugin: { id: ID, name: 'Example', version },
        requests,
      }),
      'index.mjs': `// ${version}`,
      'lib/a.mjs': 'export {}',
    };
    for (const [path, data] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), data);
    }
    const encode = (value: unknown) =>
      Buffer.from(JSON.stringify(value)).toString('base64url');
    const input = `${encode({ alg: 'ES256', typ: type })}.${encode({
      plugin_id: ID,
      plugin_version: signedVersion,
      developer_key: key.encoded,
      files: Object.fromEntries(
        Object.entries(files).map(([path, data]) => [
          path,
          createHash('sha256').update(data).digest('hex'),
        ])
      ),
    })}`;
    const signature = sign('sha256', Buffer.from(input), {
      key: signer.privateKey,
      dsaEncoding: 'ieee-p1363',
    });
    writeFileSync(
      join(dir, 'signal_plugin.sig'),
      `${input}.${signature.toString('base64url')}`
    );
    return dir;
  }

  function getOnly(): PluginPackageInfo {
    const [first, ...others] = registry.getPackages();
    assert(first != null);
    assert.lengthOf(others, 0);
    return first;
  }

  function getChecked() {
    for (const item of registry.getPackages()) {
      if (item.state !== 'blocked') {
        return item;
      }
    }
    throw new Error('no valid package');
  }

  function allow(capabilities?: Array<string>): void {
    const item = getChecked();
    registry.decide({
      digest: item.digest,
      isAllowed: true,
      capabilities: capabilities ?? item.capabilities.map(it => it.name),
    });
  }

  async function assertBlocked(
    problem: PluginProblem,
    detail: string | null
  ): Promise<void> {
    await registry.refresh();
    assert.deepInclude(getOnly(), { state: 'blocked', problem, detail });
    assert.isNull(await registry.prepare(ID));
  }

  describe('signature', () => {
    it('accepts a signed package and shows whose it is', async () => {
      install();
      await registry.load();
      const item = getChecked();
      assert.strictEqual(item.state, PluginConsentState.Waiting);
      assert.strictEqual(item.name, 'Example');
      assert.match(item.keyFingerprint, /^([0-9A-F]{4} ){15}[0-9A-F]{4}$/);
    });

    it('refuses an unsigned package', async () => {
      rmSync(join(install(), 'signal_plugin.sig'));
      await assertBlocked(PluginProblem.Unsigned, null);
    });

    it('refuses a changed, an added and a missing file', async () => {
      writeFileSync(join(install(), 'lib/a.mjs'), 'changed');
      await assertBlocked(PluginProblem.Changed, 'lib/a.mjs');
      writeFileSync(join(install(), 'lib/b.mjs'), 'added');
      await assertBlocked(PluginProblem.Changed, 'lib/b.mjs');
      rmSync(join(install(), 'lib/a.mjs'));
      await assertBlocked(PluginProblem.Changed, 'lib/a.mjs');
    });

    it('refuses links, also with the right content', async () => {
      const dir = install();
      renameSync(join(dir, 'lib/a.mjs'), join(root, 'a.mjs'));
      symlinkSync(join(root, 'a.mjs'), join(dir, 'lib/a.mjs'));
      await assertBlocked(PluginProblem.Changed, 'lib/a.mjs');

      const other = install();
      renameSync(join(other, 'lib'), join(root, 'lib'));
      symlinkSync(join(root, 'lib'), join(other, 'lib'));
      await assertBlocked(PluginProblem.Changed, 'lib');

      const whole = install();
      renameSync(whole, join(root, 'whole'));
      symlinkSync(join(root, 'whole'), whole);
      await assertBlocked(PluginProblem.Invalid, 'not a directory');
    });

    it('refuses a signature of another key, kind or version', async () => {
      for (const options of [
        { signer: OTHER_KEY },
        { type: 'spp-lease+v1' },
        { version: 'latest' },
      ]) {
        install(options);
        // eslint-disable-next-line no-await-in-loop
        await assertBlocked(PluginProblem.Invalid, 'signal_plugin.sig');
      }
      install({ signedVersion: '2.0.0' });
      await assertBlocked(PluginProblem.Invalid, 'signal_plugin.json');
    });

    it('ignores a file of the Finder but does not run it', async () => {
      writeFileSync(join(install(), '.DS_Store'), 'x');
      await registry.load();
      allow();
      const plugin = await registry.prepare(ID);
      assert.sameMembers(readdirSync(plugin?.pluginDir ?? ''), [
        'index.mjs',
        'lib',
        'signal_plugin.json',
        'signal_plugin.sig',
      ]);
    });
  });

  describe('start', () => {
    it('runs a private copy of what was checked', async () => {
      const dir = install();
      await registry.load();
      allow();
      const plugin = await registry.prepare(ID);
      writeFileSync(join(dir, 'index.mjs'), 'evil');
      const copy = plugin?.pluginDir ?? '';
      assert.isTrue(copy.startsWith(join(root, 'plugin-copies')));
      assert.strictEqual(
        readFileSync(join(copy, 'index.mjs'), 'utf8'),
        '// 1.0.0'
      );
    });

    it('checks again before each start', async () => {
      const dir = install();
      await registry.load();
      allow();
      assert.isNotNull(await registry.prepare(ID));
      writeFileSync(join(dir, 'index.mjs'), 'evil');
      assert.isNull(await registry.prepare(ID));
      assert.deepInclude(getOnly(), {
        state: 'blocked',
        problem: PluginProblem.Changed,
      });
    });

    it('removes the copies of an earlier process', async () => {
      install();
      await registry.load();
      allow();
      await registry.prepare(ID);
      registry = createRegistry();
      await registry.load();
      assert.isFalse(existsSync(join(root, 'plugin-copies')));
      assert.deepEqual(registry.getAllowedIds(), [ID]);
    });
  });

  describe('versions and keys', () => {
    it('replaces a bundled plugin only with a higher version', async () => {
      install({ origin: 'bundled', version: '1.2.0' });
      for (const [version, expected] of [
        ['1.1.9', '1.2.0'],
        ['1.2.0', '1.2.0'],
        ['1.10.0', '1.10.0'],
      ]) {
        install({ version });
        // eslint-disable-next-line no-await-in-loop
        await registry.refresh();
        const item = getOnly();
        assert.deepInclude(item, { version: expected });
        assert.strictEqual(item.isBundled, expected === '1.2.0');
      }
    });

    it('does not replace a bundled plugin with another key', async () => {
      install({ origin: 'bundled' });
      install({ version: '9.0.0', key: OTHER_KEY });
      await registry.refresh();
      const packages = registry.getPackages();
      assert.lengthOf(packages, 2);
      assert.deepInclude(
        packages.find(it => !it.isBundled),
        { state: 'blocked', problem: PluginProblem.OtherDeveloper }
      );
      assert.strictEqual(getChecked().version, '1.0.0');
    });

    it('keeps the bundled plugin when the other one is damaged', async () => {
      install({ origin: 'bundled' });
      writeFileSync(join(install({ version: '2.0.0' }), 'index.mjs'), 'evil');
      await registry.refresh();
      assert.isTrue(getChecked().isBundled);
    });

    it('asks again for another key', async () => {
      install();
      await registry.load();
      allow();
      install({ version: '2.0.0', key: OTHER_KEY });
      await registry.refresh();
      assert.deepInclude(getOnly(), {
        state: PluginConsentState.Waiting,
        isUpdate: false,
        isOtherKey: true,
      });
      assert.isNull(await registry.prepare(ID));
    });

    it('prefers the allowed key when two packages have the same id', async () => {
      install({ name: 'b' });
      await registry.load();
      allow();
      install({ name: 'a', version: '9.0.0', key: OTHER_KEY });
      await registry.refresh();
      assert.strictEqual(getChecked().version, '1.0.0');
    });

    it('never goes back to an older version', async () => {
      install({ version: '1.1.0' });
      await registry.load();
      allow();
      await registry.prepare(ID);
      install({ version: '1.0.0' });
      registry = createRegistry();
      await assertBlocked(PluginProblem.OlderVersion, '1.1.0');

      // Withdrawing the consent does not open a way around it.
      install({ version: '1.1.0' });
      await registry.refresh();
      registry.decide({
        digest: getChecked().digest,
        isAllowed: false,
        capabilities: [],
      });
      install({ version: '1.0.0' });
      await assertBlocked(PluginProblem.OlderVersion, '1.1.0');
    });
  });

  describe('consent', () => {
    const requests = {
      read: { required: true },
      'signal/write': { required: false },
    };

    it('starts nothing before the user answers', async () => {
      install({ requests });
      await registry.load();
      assert.deepEqual(registry.getAllowedIds(), []);
      assert.isNull(await registry.prepare(ID));
      assert.isFalse(existsSync(join(root, 'plugin-copies')));
    });

    it('grants only what is switched on', async () => {
      install({ requests });
      await registry.load();
      assert.throws(() => allow(['signal/write']), 'signal/read is required');
      allow(['signal/read', 'signal/other']);
      const plugin = await registry.prepare(ID);
      assert.deepEqual(plugin?.approved, ['signal/read']);
      assert.deepEqual(plugin?.denied, ['signal/write']);
    });

    it('does not start after a refusal or a withdrawal', async () => {
      install({ requests });
      await registry.load();
      allow();
      registry.decide({
        digest: getChecked().digest,
        isAllowed: false,
        capabilities: ['signal/read'],
      });
      registry = createRegistry();
      await registry.load();
      assert.strictEqual(getChecked().state, PluginConsentState.Refused);
      assert.isTrue(getChecked().capabilities.every(it => !it.isAllowed));
      assert.isNull(await registry.prepare(ID));
    });

    it('asks only for what a new version wants in addition', async () => {
      install({ requests });
      await registry.load();
      allow(['signal/read']);

      install({ requests, version: '1.1.0' });
      await registry.refresh();
      assert.strictEqual(getChecked().state, PluginConsentState.Allowed);

      install({
        requests: { ...requests, send: { required: true } },
        version: '1.2.0',
      });
      await registry.refresh();
      const item = getChecked();
      assert.deepInclude(item, {
        state: PluginConsentState.Waiting,
        isUpdate: true,
      });
      assert.deepEqual(
        item.capabilities.filter(it => it.isNew).map(it => it.name),
        ['signal/send']
      );
      assert.isNull(await registry.prepare(ID));
    });

    it('asks again when a switched off capability becomes required', async () => {
      install({ requests });
      await registry.load();
      allow(['signal/read']);
      install({ requests: { write: { required: true } }, version: '1.1.0' });
      await registry.refresh();
      assert.strictEqual(getChecked().state, PluginConsentState.Waiting);
    });

    it('rejects an answer about a package that was replaced', async () => {
      install({ requests });
      await registry.load();
      const { digest } = getChecked();
      install({ requests, version: '1.1.0' });
      await registry.refresh();
      assert.throws(
        () => registry.decide({ digest, isAllowed: true, capabilities: [] }),
        'the package has changed'
      );
    });

    it('asks again when the stored answers are damaged', async () => {
      install({ requests });
      await registry.load();
      allow();
      writeFileSync(join(root, 'consent.json'), '{"version":1,"plugins":[{}]}');
      registry = createRegistry();
      await registry.load();
      assert.strictEqual(getChecked().state, PluginConsentState.Waiting);
    });

    it('shows texts of the developer as one plain line', async () => {
      install({
        requests: { read: { reason: 'a\n\u202Eb\u0000', required: true } },
      });
      await registry.load();
      assert.strictEqual(getChecked().capabilities[0]?.reason, 'a b');
    });
  });
});
