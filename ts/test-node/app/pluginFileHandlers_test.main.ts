// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { assert } from 'chai';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PluginDialogs } from '../../../app/PluginDialogs.main.ts';
import { PluginNetworkScope } from '../../types/PluginSurface.std.ts';
import { createFileHandlers } from '../../../app/pluginFileHandlers.main.ts';
import { createNetworkHandlers } from '../../../app/pluginNetworkHandlers.main.ts';
import { toCapability } from '../../../app/PluginNetwork.node.ts';
import { ERR_CLICK_REQUIRED } from '../../../app/SPPDispatcher.main.ts';

const ID = 'dev.example.plugin';

async function fails(promise: unknown): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error.message;
  }
  throw new Error('did not fail');
}

describe('PluginDialogs', () => {
  it('needs a recent click in this plugin, one for each dialog', async () => {
    let now = 0;
    const dialogs = new PluginDialogs(() => now);
    const open = () => dialogs.open(ID, async () => 'shown');
    assert.match(await fails(open()), /click/);
    dialogs.noteClick('dev.example.other');
    assert.match(await fails(open()), /click/);
    dialogs.noteClick(ID);
    now = 9000;
    assert.strictEqual(await open(), 'shown');
    assert.match(await fails(open()), /click/);
    dialogs.noteClick(ID);
    now += 30_001;
    assert.match(await fails(open()), /click/);
  });

  it('shows one at a time', async () => {
    const dialogs = new PluginDialogs();
    let close: () => void = () => undefined;
    dialogs.noteClick(ID);
    const first = dialogs.open(
      ID,
      () =>
        new Promise<void>(done => {
          close = done;
        })
    );
    dialogs.noteClick(ID);
    const second = () => dialogs.open(ID, async () => 'shown');
    assert.match(await fails(second()), /another dialog/);
    close();
    await first;
    assert.strictEqual(await second(), 'shown');
  });
});

describe('pluginNetworkHandlers', () => {
  function setup(resolved: Array<string>, isOk = true) {
    const approved: Array<string> = [];
    const asked: Array<unknown> = [];
    const dialogs = new PluginDialogs();
    dialogs.noteClick(ID);
    const handlers = createNetworkHandlers({
      dialogs,
      resolveHost: async () => resolved,
      registry: {
        getName: () => 'Example',
        getApprovedNetwork: () => approved,
        allowNetwork: (_id, address, scope) => {
          approved.push(toCapability(address, scope));
        },
      },
      askWindow: async request => {
        asked.push(request);
        return isOk ? { ok: true, value: {} } : { ok: false, error: 'no' };
      },
    });
    const ask = (host: string, port: unknown = 443) =>
      handlers['signal/requestNetworkAccess']?.(ID, {
        host,
        port: port as number,
        reason: 'why\nnot',
      });
    return { approved, asked, ask };
  }

  it('asks once and says when the address is in the local network', async () => {
    const { approved, asked, ask } = setup(['192.168.77.1']);
    assert.deepEqual(await ask('Gateway.example.com'), { allowed: true });
    assert.deepEqual(asked, [
      {
        type: 'network',
        address: 'gateway.example.com:443',
        scope: PluginNetworkScope.Local,
        reason: 'why not',
        pluginName: 'Example',
      },
    ]);
    assert.deepEqual(approved, ['network/local/gateway.example.com:443']);
    // No click is needed for what is allowed.
    assert.deepEqual(await ask('gateway.example.com'), { allowed: true });
    assert.lengthOf(asked, 1);
  });

  it('gives an error and no dialog when nobody has clicked', async () => {
    const { asked, ask } = setup(['198.51.100.1']);
    await ask('example.com');
    let code;
    try {
      await ask('other.example.com'); // The click is used up.
    } catch (error) {
      code = error.code;
    }
    assert.strictEqual(code, ERR_CLICK_REQUIRED);
    assert.lengthOf(asked, 1);
  });

  it('keeps nothing when the user says no', async () => {
    const { approved, ask } = setup(['198.51.100.1'], false);
    assert.deepEqual(await ask('example.com'), { allowed: false });
    assert.isEmpty(approved);
  });

  it('refuses a name that leads to this computer, without a dialog', async () => {
    const { asked, ask } = setup(['127.0.0.1']);
    assert.match(await fails(ask('example.com')), /own computer/);
    assert.match(await fails(ask('a/b')), /not an address/);
    assert.isEmpty(asked);
  });
});

describe('pluginFileHandlers', () => {
  let root: string;
  let stateDir: string;
  let exchangeDir: string;
  let outside: string;
  let answer: string | null;
  let onDialog: () => void;
  let copied: Array<string>;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'plugin-files-')));
    stateDir = join(root, 'state');
    exchangeDir = join(root, 'exchange');
    outside = join(root, 'user');
    for (const path of [stateDir, exchangeDir, outside]) {
      mkdirSync(path);
    }
    mkdirSync(join(stateDir, 'outgoing'));
    writeFileSync(join(outside, 'secret'), 'secret');
    onDialog = () => undefined;
    copied = [];
  });
  afterEach(() => rmSync(root, { recursive: true }));

  function call(
    method: 'signal/openFile' | 'signal/saveFile',
    params: Record<string, string | Array<string>>
  ): Promise<Record<string, unknown>> {
    const dialogs = new PluginDialogs();
    dialogs.noteClick(ID);
    const choose = async () => {
      onDialog();
      return answer;
    };
    const handlers = createFileHandlers({
      dialogs,
      fileDialogs: { chooseFile: choose, chooseTarget: choose },
      getName: () => 'Example',
      getDirectories: () => ({ stateDir, tmpDir: '', exchangeDir }),
      onCopied: (...all) => copied.push(all.join(' ')),
    });
    return handlers[method]?.(ID, params) as Promise<Record<string, unknown>>;
  }

  it('brings in a copy under a name of its own', async () => {
    answer = join(outside, 'My\u202Ebackup.tar.gz');
    writeFileSync(answer, 'x'.repeat(300_000));
    const result = await call('signal/openFile', {
      extensions: ['gz', 'tar.gz'],
    });
    assert.match(String(result.file), /^[0-9a-f]{32}\.tar\.gz$/);
    assert.strictEqual(result.name, 'My backup.tar.gz');
    assert.strictEqual(result.size, 300_000);
    assert.deepEqual(readdirSync(exchangeDir), [result.file]);
    assert.deepEqual(copied, [`${ID} signal/openFile 300000`]);
    for (const bad of ['../user/secret', '.', 'x']) {
      // eslint-disable-next-line no-await-in-loop
      assert.match(await fails(call('signal/openFile', { done: bad })), /done/);
    }
    await call('signal/openFile', { done: String(result.file) });
    assert.isEmpty(readdirSync(exchangeDir));
  });

  it('tells no path when it cannot read the file', async () => {
    answer = join(outside, 'absent');
    const text = await fails(call('signal/openFile', {}));
    assert.notInclude(text, 'absent');
    answer = outside;
    await fails(call('signal/openFile', {}));
    answer = null;
    assert.deepEqual(await call('signal/openFile', {}), { file: null });
    assert.isEmpty(readdirSync(exchangeDir));
  });

  it('saves a file from its outgoing directory, empty ones too', async () => {
    for (const data of ['archive', '']) {
      writeFileSync(join(stateDir, 'outgoing', 'a.zip'), data);
      answer = join(outside, `saved-${data}`);
      // eslint-disable-next-line no-await-in-loop
      assert.deepEqual(await call('signal/saveFile', { name: 'a.zip' }), {
        saved: true,
      });
      assert.strictEqual(readFileSync(answer, 'utf8'), data);
    }
    assert.deepEqual(copied, [
      `${ID} signal/saveFile 7`,
      `${ID} signal/saveFile 0`,
    ]);
  });

  it('never saves what is not its own file', async () => {
    const outgoing = join(stateDir, 'outgoing');
    symlinkSync(join(outside, 'secret'), join(outgoing, 'link'));
    linkSync(join(outside, 'secret'), join(outgoing, 'hard'));
    mkdirSync(join(outgoing, 'directory'));
    answer = join(outside, 'result');
    for (const name of [
      'link',
      'hard',
      'directory',
      'absent',
      '../secret',
      '.hidden',
      '/etc/passwd',
      '',
    ]) {
      // eslint-disable-next-line no-await-in-loop
      assert.match(await fails(call('signal/saveFile', { name })), /name/);
    }
    // The whole directory is a link.
    rmSync(outgoing, { recursive: true });
    symlinkSync(outside, outgoing);
    assert.match(
      await fails(call('signal/saveFile', { name: 'secret' })),
      /name/
    );
    assert.deepEqual(readdirSync(outside), ['secret']);
  });

  it('saves what was there before the dialog, or nothing', async () => {
    const file = join(stateDir, 'outgoing', 'a');
    answer = join(outside, 'result');
    writeFileSync(file, 'mine');
    onDialog = () => {
      renameSync(file, `${file}-old`);
      symlinkSync(join(outside, 'secret'), file);
    };
    await call('signal/saveFile', { name: 'a' });
    assert.strictEqual(readFileSync(answer, 'utf8'), 'mine');

    rmSync(file);
    rmSync(answer);
    writeFileSync(file, 'mine');
    onDialog = () => truncateSync(file, 1);
    assert.match(
      await fails(call('signal/saveFile', { name: 'a' })),
      /changed/
    );
    assert.deepEqual(readdirSync(outside), ['secret']);
  });

  it('checks the free space first', async () => {
    const file = join(stateDir, 'outgoing', 'huge');
    writeFileSync(file, '');
    truncateSync(file, 2 ** 43); // sparse
    answer = join(outside, 'result');
    assert.match(
      await fails(call('signal/saveFile', { name: 'huge' })),
      /free space/
    );
    assert.deepEqual(readdirSync(outside), ['secret']);
  });
});
