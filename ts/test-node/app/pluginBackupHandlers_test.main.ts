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

import { PluginAccount } from '../../../app/PluginAccount.main.js';
import { PluginDialogs } from '../../../app/PluginDialogs.main.js';
import { createBackupHandlers } from '../../../app/pluginBackupHandlers.main.js';
import {
  LinkState,
  type PluginAccountStatus,
  type PluginHostProgress,
  type PluginWindowRequest,
  type PluginWindowResult,
  type ReportProgress,
} from '../../types/PluginSurface.std.js';

describe('pluginBackupHandlers', () => {
  let root: string;
  let wanted: string;
  let state: LinkState;
  let onAsk: () => Promise<void>;
  let dialogs: PluginDialogs;
  let progress: Array<[string, string, PluginHostProgress]>;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'plugin-backup-'));
    wanted = join(root, 'state', 'raw');
    await mkdir(wanted, { recursive: true });
    await mkdir(join(root, 'exchange'));
    await mkdir(join(root, 'elsewhere'));
    state = LinkState.Linked;
    onAsk = async () => undefined;
    dialogs = new PluginDialogs();
    progress = [];
  });
  afterEach(() => rm(root, { recursive: true }));

  const call = async (type: 'export' | 'import', directory: string) => {
    const account = new PluginAccount({ startLinking: () => undefined });
    account.update({ state } as PluginAccountStatus);
    const handlers = createBackupHandlers({
      account,
      dialogs,
      sendProgress: (...all) => progress.push(all),
      getDirectories: () => ({
        stateDir: join(root, 'state'),
        exchangeDir: join(root, 'exchange'),
      }),
      getPluginName: () => 'Test',
      // Plays the window.
      askWindow: async (
        request: PluginWindowRequest,
        report: ReportProgress
      ): Promise<PluginWindowResult> => {
        await onAsk();
        if (request.type === 'import') {
          return {
            ok: true,
            value: { from: request.directory, agreed: request.agreedToReplace },
          };
        }
        assert(request.type === 'export');
        report({ done: 1, total: 2 });
        const snapshot = join(request.directory, 'snapshot-1');
        await mkdir(snapshot);
        await writeFile(join(snapshot, 'main'), 'backup');
        return {
          ok: true,
          value: { snapshot_directory: snapshot, backup_key: 'key' },
        };
      },
    });
    const handler = handlers[`signal/${type}LocalBackup`];
    assert(handler);
    return handler('test', { directory });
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
    });
    assert.strictEqual(
      await readFile(join(wanted, 'snapshot-1', 'main'), 'utf8'),
      'backup'
    );
    assert.isEmpty(await readdir(join(root, 'exchange')));
    assert.deepEqual(progress, [
      ['test', 'signal/exportLocalBackup', { done: 1, total: 2 }],
    ]);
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
    dialogs.noteAgreedToReplace('test', 7);
    for (const agreed of [7, 0]) {
      // eslint-disable-next-line no-await-in-loop
      assert.deepEqual(await call('import', wanted), { from: wanted, agreed });
    }
  });

  it('imports only before the device is linked', async () => {
    assert.include(await getError(call('import', wanted)), 'while it links');
    state = LinkState.InProgress;
    assert.include(await getError(call('import', wanted)), 'only before that');
    state = LinkState.Failed;
    assert.deepEqual(await call('import', wanted), { from: wanted, agreed: 0 });
  });
});
