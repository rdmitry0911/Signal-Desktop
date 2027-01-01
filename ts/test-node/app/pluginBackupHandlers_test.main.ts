// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { assert } from 'chai';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PluginAccount } from '../../../app/PluginAccount.main.ts';
import { PluginExports } from '../../../app/pluginExports.main.ts';
import { createBackupHandlers } from '../../../app/pluginBackupHandlers.main.ts';
import { hashContents } from '../../../app/pluginBackupStatement.node.ts';
import {
  LinkState,
  type PluginAccountStatus,
  type PluginHostProgress,
  type PluginWindowRequest,
  type PluginWindowResult,
  type ReportProgress,
} from '../../types/PluginSurface.std.ts';

const ACCOUNT = {
  aci: '5c1f0c1a-5a5e-4c52-9a3f-0b8f0d2f6c11',
  identity_key: 'the key',
};

describe('pluginBackupHandlers', () => {
  let root: string;
  let wanted: string;
  let state: LinkState;
  let onAsk: () => Promise<void>;
  let progress: Array<[string, string, PluginHostProgress]>;
  let handlers: ReturnType<typeof createBackupHandlers>;
  let account: PluginAccount;
  let signed: Array<string>;
  let importedAci: string | null | undefined;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'plugin-backup-'));
    wanted = join(root, 'state', 'raw');
    await mkdir(wanted, { recursive: true });
    await mkdir(join(root, 'exchange'));
    await mkdir(join(root, 'elsewhere'));
    state = LinkState.Linked;
    onAsk = async () => undefined;
    progress = [];
    signed = [];
    importedAci = undefined;
    handlers = createHandlers();
  });
  afterEach(() => rm(root, { recursive: true }));

  const createHandlers = () => {
    account = new PluginAccount({ startLinking: () => undefined });
    const getDirectories = () => ({
      stateDir: join(root, 'state'),
      tmpDir: '',
      exchangeDir: join(root, 'exchange'),
    });
    return createBackupHandlers({
      account,
      exports: new PluginExports(getDirectories),
      sendProgress: (...all) => progress.push(all),
      getDirectories,
      getPluginName: () => 'Test',
      // Plays the window.
      askWindow: async (
        request: PluginWindowRequest,
        report: ReportProgress
      ): Promise<PluginWindowResult> => {
        await onAsk();
        if (request.type === 'import') {
          importedAci = request.aci;
          return {
            ok: true,
            value: { from: request.directory },
          };
        }
        if (request.type === 'sign') {
          assert.strictEqual(request.aci, ACCOUNT.aci);
          signed.push(request.statement);
          return { ok: true, value: { signature: 'signature' } };
        }
        assert(request.type === 'export');
        report({ done: 1, total: 2 });
        const snapshot = join(request.directory, 'snapshot-1');
        await mkdir(snapshot);
        await writeFile(join(snapshot, 'main'), 'backup');
        return {
          ok: true,
          value: {
            snapshot_directory: snapshot,
            backup_key: 'key',
            ...ACCOUNT,
          },
        };
      },
    });
  };
  const call = async (
    type: 'export' | 'import',
    directory: string,
    more: object = {}
  ) => {
    account.update({ state } as PluginAccountStatus);
    const handler = handlers[`signal/${type}LocalBackup`];
    assert(handler);
    return handler('test', { directory, ...more });
  };
  const sign = async (statement: unknown, plugin = 'test') => {
    const handler = handlers['signal/signBackupStatement'];
    assert(handler);
    return handler(plugin, { statement } as never);
  };
  const getError = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      return String(error);
    }
    return 'no error';
  };

  it('puts a finished backup into the directory of the plugin', async () => {
    assert.deepEqual(await call('export', wanted), {
      snapshot_directory: join(wanted, 'snapshot-1'),
      backup_key: 'key',
      account: ACCOUNT,
    });
    assert.strictEqual(
      await readFile(join(wanted, 'snapshot-1', 'main'), 'utf8'),
      'backup'
    );
    assert.isEmpty(await readdir(join(root, 'exchange')));
    assert.deepEqual(progress, [
      // The second half is for reading the files again.
      ['test', 'signal/exportLocalBackup', { done: 1, total: 4 }],
      ['test', 'signal/exportLocalBackup', { done: 4, total: 4 }],
    ]);
  });

  it('makes the sum of the files as every other host and plugin does', async () => {
    const snapshot = 'signal-backup-2027-01-01-00-00-00';
    const files = {
      [`${snapshot}/metadata`]: 'metadata',
      [`${snapshot}/main`]: 'main',
      [`${snapshot}/files`]: 'files',
      [`files/aa/${'aa'.repeat(32)}`]: 'one',
      [`files/0b/${'0b'.repeat(32)}`]: '',
    };
    for (const [name, data] of Object.entries(files)) {
      // eslint-disable-next-line no-await-in-loop
      await mkdir(join(wanted, name, '..'), { recursive: true });
      // eslint-disable-next-line no-await-in-loop
      await writeFile(join(wanted, name), data);
    }
    assert.strictEqual(
      await hashContents(wanted, () => undefined),
      '3507ecf96d546b48181acb97a6e5b871b8986dbce532e9c07154f2c343106b77'
    );
  });

  const getStatement = async (changes: object = {}) => ({
    type: 'rinq-backup-statement',
    version: 1,
    account: ACCOUNT,
    snapshot: 'snapshot-1',
    contents_sha256: await hashContents(wanted, () => undefined),
    counts: { messages: 1 },
    ...changes,
  });

  it('signs one statement about the backup it has just made', async () => {
    assert.include(await getError(sign('{}')), 'right after it was made');
    await call('export', wanted);
    const statement = JSON.stringify(await getStatement());
    assert.include(
      await getError(sign(statement, 'other plugin')),
      'right after it was made'
    );
    assert.deepEqual(await sign(statement), { signature: 'signature' });
    assert.deepEqual(signed, [statement]);
    assert.include(await getError(sign(statement)), 'right after it was made');
    assert.lengthOf(signed, 1);
  });

  it('signs nothing else', async () => {
    await call('export', wanted);
    const refused: Array<[object, string]> = [
      [{ type: 'something else' }, 'not a statement'],
      [{ version: 2 }, 'not a statement'],
      [{ account: { ...ACCOUNT, aci: 'other' } }, 'another account'],
      [{ account: { ...ACCOUNT, identity_key: 'other' } }, 'another account'],
      [{ snapshot: 'snapshot-2' }, 'another backup'],
      [{ contents_sha256: '0'.repeat(64) }, 'other files'],
      [{ counts: 'x'.repeat(16 * 1024) }, 'too long'],
    ];
    for (const [changes, reason] of refused) {
      // eslint-disable-next-line no-await-in-loop
      const statement = JSON.stringify(await getStatement(changes));
      // eslint-disable-next-line no-await-in-loop
      assert.include(await getError(sign(statement)), reason);
    }
    assert.include(await getError(sign('text')), 'not JSON');
    assert.include(await getError(sign(1)), 'not a text');
    assert.isEmpty(signed);
  });

  it('forgets a backup when the next one fails', async () => {
    await call('export', wanted);
    const statement = JSON.stringify(await getStatement());
    onAsk = () => Promise.reject(new Error('no space'));
    const next = join(root, 'state', 'next');
    await mkdir(next);
    assert.include(await getError(call('export', next)), 'no space');
    assert.include(await getError(sign(statement)), 'right after it was made');
  });

  const swap = async (name: string, directory: string) => {
    await mkdir(directory, { recursive: true });
    await mkdir(join(root, 'elsewhere', 'raw'));
    onAsk = async () => {
      const place = join(root, 'state', name);
      await rm(place, { recursive: true });
      await symlink(join(root, 'elsewhere'), place);
    };
    const error = await getError(call('export', directory));
    assert.include(error, 'not in the state directory');
    assert.deepEqual(await readdir(join(root, 'elsewhere')), ['raw']);
    assert.isEmpty(await readdir(join(root, 'elsewhere', 'raw')));
    assert.isEmpty(await readdir(join(root, 'exchange')));
  };

  it('writes nowhere else when a link takes the place of the directory', () =>
    swap('raw', wanted));

  it('writes nowhere else when a link takes the place of its parent', () =>
    swap('above', join(root, 'state', 'above', 'raw')));

  it('keeps what is in the directory', async () => {
    onAsk = () => writeFile(join(wanted, 'older'), '');
    assert.include(await getError(call('export', wanted)), 'ENOTEMPTY');
    assert.deepEqual(await readdir(wanted), ['older']);
    assert.include(await getError(call('export', wanted)), 'not empty');
  });

  it('imports only from the state directory of the plugin', async () => {
    state = LinkState.Waiting;
    assert.include(
      await getError(call('import', join(root, 'elsewhere'))),
      'not in the state directory'
    );
    assert.deepEqual(await call('import', wanted), { from: wanted });
  });

  it('imports at any time, but not while the device is linked', async () => {
    for (state of [LinkState.Linked, LinkState.Failed, LinkState.Waiting]) {
      // eslint-disable-next-line no-await-in-loop
      assert.deepEqual(await call('import', wanted), { from: wanted });
    }
    state = LinkState.InProgress;
    assert.include(
      await getError(call('import', wanted)),
      'linking this device'
    );
  });

  it('says whether it adds to an account at once, and does nothing', async () => {
    const check = () =>
      handlers['signal/importLocalBackup']?.('test', { check: true });
    assert.deepEqual(await check(), { linked: false });
    account.update({
      state: LinkState.Linked,
      number: '+1',
      deviceId: 2,
      profileName: null,
    });
    assert.deepEqual(await check(), { linked: true });
    assert.isUndefined(importedAci);
  });

  it('tells the window whose backup it is, if the plugin knows', async () => {
    state = LinkState.Waiting;
    await call('import', wanted);
    assert.isNull(importedAci);
    await call('import', wanted, { account: { aci: ACCOUNT.aci } });
    assert.strictEqual(importedAci, ACCOUNT.aci);
    const error = await getError(
      call('import', wanted, { account: { aci: 'not one' } })
    );
    assert.include(error, 'account: not valid');
  });
});
