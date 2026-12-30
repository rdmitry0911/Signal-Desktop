// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { assert } from 'chai';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import SQL from '@signalapp/sqlcipher';

import { PluginAccount } from '../../../app/PluginAccount.main.js';
import { PluginDialogs } from '../../../app/PluginDialogs.main.js';
import {
  createHistoryHandlers,
  findSignalDesktop,
  type DecryptKey,
} from '../../../app/pluginHistoryHandlers.main.js';
import type { SignalHandlerMap } from '../../../app/SPPDispatcher.main.js';
import {
  LinkState,
  type PluginHostProgress,
  type PluginWindowRequest,
} from '../../types/PluginSurface.std.js';

const ID = 'dev.example.plugin';
const KEY = 'ab'.repeat(32);
const METHOD = 'signal/openDesktopHistory';

async function fails(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error.message;
  }
  throw new Error('did not fail');
}

/** Every path below `directory` with its content. */
function list(directory: string): Array<string> {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .map(entry => {
      const path = join(entry.parentPath, entry.name);
      return entry.isFile()
        ? `${path} ${createHash('sha256').update(readFileSync(path)).digest('hex')}`
        : path;
    })
    .sort();
}

describe('pluginHistoryHandlers', () => {
  let root: string;
  let source: string;
  let exchangeDir: string;
  let writer: InstanceType<typeof SQL> | undefined;
  let account: PluginAccount;
  let asked: Array<PluginWindowRequest>;
  let copied: Array<string>;
  let isAllowed: boolean;
  let isStopped: boolean;
  let onAsk: () => void;
  let progress: Array<PluginHostProgress>;
  let onProgress: () => void;
  let dialogs: PluginDialogs;
  let handlers: SignalHandlerMap | undefined;
  let onDecrypt: DecryptKey | undefined;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'plugin-history-')));
    source = join(root, 'Signal');
    exchangeDir = join(root, 'exchange');
    mkdirSync(join(source, 'sql'), { recursive: true });
    mkdirSync(join(source, 'attachments.noindex', 'ab'), { recursive: true });
    mkdirSync(exchangeDir);
    writeFileSync(join(source, 'attachments.noindex', 'ab', 'cd'), 'photo');
    writeFileSync(join(root, 'secret'), 'secret');
    symlinkSync(
      join(root, 'secret'),
      join(source, 'attachments.noindex', 'link')
    );
    writeFileSync(join(source, 'config.json'), JSON.stringify({ key: KEY }));
    // Not closed: the last message is only in the log, as after a crash.
    writer = new SQL(join(source, 'sql', 'db.sqlite'));
    writer.pragma(`key = "x'${KEY}'"`);
    writer.pragma('journal_mode = WAL');
    writer.exec(
      "CREATE TABLE messages (body); INSERT INTO messages VALUES ('hi')"
    );

    account = new PluginAccount({ startLinking: () => undefined });
    asked = [];
    copied = [];
    isAllowed = true;
    isStopped = false;
    onAsk = () => undefined;
    progress = [];
    onProgress = () => undefined;
    dialogs = new PluginDialogs();
    handlers = undefined;
    onDecrypt = undefined;
  });
  afterEach(() => {
    writer?.close();
    rmSync(root, { recursive: true });
  });

  function call(
    params: Record<string, string | boolean> = {},
    decryptKey?: DecryptKey
  ): Promise<Record<string, unknown>> {
    onDecrypt = decryptKey ?? onDecrypt;
    if (params.cancel !== true) {
      dialogs.noteClick(ID);
    }
    handlers ??= createHistoryHandlers({
      account,
      dialogs,
      decryptKey: async (...args) => {
        assert(onDecrypt, 'not needed');
        return onDecrypt(...args);
      },
      askWindow: async request => {
        asked.push(request);
        onAsk();
        return {
          ok: true,
          value: { allowed: isAllowed, agreedToReplace: 7 },
        };
      },
      findProfile: async () => (existsSync(source) ? source : null),
      getDirectories: () => {
        if (isStopped) {
          throw new Error('the plugin is not running');
        }
        return { stateDir: join(root, 'state'), exchangeDir };
      },
      getName: () => 'Example',
      onCopied: (...all) => copied.push(all.join(' ')),
      sendProgress: (pluginId, method, value) => {
        assert.deepEqual([pluginId, method], [ID, METHOD]);
        progress.push(value);
        onProgress();
      },
    });
    return handlers[METHOD]?.(ID, params) as Promise<Record<string, unknown>>;
  }

  it('gives a copy that opens read-only, and leaves the source alone', async () => {
    const before = list(source);
    const { directory, key, size } = await call();
    assert.deepEqual(list(source), before);
    assert.match(String(directory), /^[0-9a-f]{32}$/);
    assert.strictEqual(key, KEY);
    assert.deepEqual(asked, [{ type: 'history', pluginName: 'Example' }]);
    assert.deepEqual(copied, [`${ID} ${METHOD} ${size}`]);

    const copy = join(exchangeDir, String(directory));
    assert.deepEqual(readdirSync(copy).sort(), ['attachments.noindex', 'sql']);
    // One file, without the log, and no link.
    assert.deepEqual(readdirSync(join(copy, 'sql')), ['db.sqlite']);
    const files = join(copy, 'attachments.noindex');
    assert.deepEqual(readdirSync(files), ['ab']);
    assert.strictEqual(readFileSync(join(files, 'ab', 'cd'), 'utf8'), 'photo');
    const db = new SQL(join(copy, 'sql', 'db.sqlite'));
    db.pragma(`key = "x'${KEY}'"`);
    const [row] = db.prepare('SELECT body FROM messages').all();
    assert.strictEqual(row?.body, 'hi');
    assert.strictEqual(db.pragma('journal_mode', { simple: true }), 'delete');
    db.close();

    for (const bad of ['../Signal', '', '.', `${directory}/sql`]) {
      // eslint-disable-next-line no-await-in-loop
      assert.match(await fails(call({ done: bad })), /done/);
    }
    assert.deepEqual(await call({ done: String(directory) }), {
      directory: null,
    });
    assert.isEmpty(readdirSync(exchangeDir));
    assert.lengthOf(asked, 1);
  });

  it('says who has to answer, and then how much is copied', async () => {
    for (let i = 0; i < 50; i += 1) {
      writeFileSync(join(source, 'attachments.noindex', 'ab', `${i}`), 'photo');
    }
    writeFileSync(
      join(source, 'config.json'),
      JSON.stringify({ encryptedKey: 'c0de' })
    );
    onAsk = () => assert.deepEqual(progress, [{ waiting_for: 'user' }]);
    await call({}, async () => {
      assert.deepEqual(progress.at(-1), { waiting_for: 'system' });
      return KEY;
    });
    const [, , working, ...copying] = progress;
    assert.deepEqual(working, {});
    const { done, total } = copying.at(-1) ?? {};
    assert.isAbove(total ?? 0, 51 * 'photo'.length);
    assert.strictEqual(done, total);
    const all = copying.map(it => it.done ?? -1);
    assert.deepEqual(
      all,
      all.toSorted((a, b) => a - b)
    );
    // Not one for each file.
    assert.isBelow(copying.length, 20);
  });

  it('stops the copying and leaves nothing behind', async () => {
    let canceling: Promise<unknown> | undefined;
    onProgress = () => {
      if (progress.at(-1)?.done != null) {
        canceling ??= call({ cancel: true });
      }
    };
    assert.match(await fails(call()), /canceled/);
    assert.deepEqual(await canceling, { directory: null });
    assert.isEmpty(readdirSync(exchangeDir));
    assert.isEmpty(copied);
    assert.isString((await call()).directory);
  });

  it('keeps the answer about the messages for this operation only', async () => {
    await call();
    assert.strictEqual(dialogs.takeAgreedToReplace(ID), 7);
    assert.strictEqual(dialogs.takeAgreedToReplace(ID), 0);
    await call();
    dialogs.noteClick(ID);
    assert.strictEqual(dialogs.takeAgreedToReplace(ID), 0);
  });

  it('gets an encrypted key from the system after the user has agreed', async () => {
    writeFileSync(
      join(source, 'config.json'),
      JSON.stringify({ encryptedKey: 'c0de', safeStorageBackend: 'kwallet6' })
    );
    const { key } = await call({}, async (encrypted, backend) => {
      assert.lengthOf(asked, 1);
      assert.deepEqual([encrypted, backend], ['c0de', 'kwallet6']);
      return KEY;
    });
    assert.strictEqual(key, KEY);
    const refused = call({}, async () => {
      throw new Error('denied');
    });
    assert.match(await fails(refused), /did not give the key/);
    assert.lengthOf(readdirSync(exchangeDir), 1);
  });

  it('copies nothing when the user says no', async () => {
    isAllowed = false;
    assert.deepEqual(await call(), { directory: null });
    assert.isEmpty(readdirSync(exchangeDir));
  });

  it('does not ask when there is nothing to import, or no use for it', async () => {
    account.update({
      state: LinkState.Linked,
      number: '+1',
      deviceId: 2,
      profileName: null,
    });
    assert.match(await fails(call()), /while it links/);
    account.update({ state: LinkState.Ready, url: 'sgnl://linkdevice' });
    symlinkSync(`host-${process.pid}`, join(source, 'SingletonLock'));
    assert.match(await fails(call()), /is running/);
    writer?.close();
    writer = undefined;
    rmSync(source, { recursive: true });
    assert.match(await fails(call()), /no Signal Desktop/);
    assert.isEmpty(asked);
  });

  it('is not stopped by the lock of an app that has crashed', async () => {
    symlinkSync('host-4194304', join(source, 'SingletonLock'));
    assert.isString((await call()).directory);
  });

  it('leaves nothing behind when it fails', async () => {
    const wrongKey = JSON.stringify({ key: 'cd'.repeat(32) });
    writeFileSync(join(source, 'config.json'), wrongKey);
    assert.match(await fails(call()), /do not open/);
    assert.isEmpty(readdirSync(exchangeDir));

    writeFileSync(join(source, 'config.json'), JSON.stringify({ key: KEY }));
    onAsk = () =>
      symlinkSync(`host-${process.pid}`, join(source, 'SingletonLock'));
    assert.match(await fails(call()), /is running/);
    assert.isEmpty(readdirSync(exchangeDir));
    rmSync(join(source, 'SingletonLock'));

    onAsk = () => {
      isStopped = true;
    };
    await fails(call());
    assert.isEmpty(readdirSync(exchangeDir));
    assert.isEmpty(copied);
  });

  it('finds the directory of Signal Desktop, not an empty one', async () => {
    if (process.platform === 'win32') {
      return;
    }
    assert.strictEqual(await findSignalDesktop(root), source);
    writer?.close();
    writer = undefined;
    rmSync(join(source, 'sql'), { recursive: true });
    assert.isNull(await findSignalDesktop(root));
  });
});
