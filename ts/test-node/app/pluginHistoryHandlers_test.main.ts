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
import type SQL from '@signalapp/sqlcipher';

import { PluginAccount } from '../../../app/PluginAccount.main.js';
import { PluginDialogs } from '../../../app/PluginDialogs.main.js';
import { PluginExports } from '../../../app/pluginExports.main.js';
import { hashContents } from '../../../app/pluginBackupStatement.node.js';
import {
  createHistoryHandlers,
  findSignalDesktop,
  type DecryptKey,
} from '../../../app/pluginHistoryHandlers.main.js';
import { RpcError } from '../../../app/SPPDispatcher.main.js';
import {
  createHistoryDatabase,
  HISTORY_ACI,
  HISTORY_KEY as KEY,
  HISTORY_POOL,
  historyIdentity,
} from '../../test-helpers/desktopHistory.node.js';
import {
  LinkState,
  STATEMENT_PREFIX,
  type PluginHostProgress,
  type PluginWindowRequest,
} from '../../types/PluginSurface.std.js';

const ID = 'dev.example.plugin';
const METHOD = 'signal/openDesktopHistory';
const SNAPSHOT = 'signal-backup-2027-01-01-00-00-00';
const ACCOUNT = {
  aci: HISTORY_ACI,
  identity_key: Buffer.from(
    historyIdentity.getPublicKey().serialize()
  ).toString('base64url'),
};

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
  let wanted: string;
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
  let handlers: ReturnType<typeof createHistoryHandlers>;
  let exports: PluginExports;
  let onWrite: (directory: string, signal: AbortSignal) => Promise<void>;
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
    writer = createHistoryDatabase(join(source, 'sql', 'db.sqlite'));
    writer.exec(`
      INSERT INTO messages (type) VALUES ('story'), ('incoming'), ('incoming');
    `);
    wanted = join(root, 'state', 'raw');
    mkdirSync(wanted, { recursive: true });

    account = new PluginAccount({ startLinking: () => undefined });
    asked = [];
    copied = [];
    isAllowed = true;
    isStopped = false;
    onAsk = () => undefined;
    progress = [];
    onProgress = () => undefined;
    dialogs = new PluginDialogs();
    onWrite = async () => undefined;
    onDecrypt = undefined;
    exports = new PluginExports(getDirectories);
    handlers = createHandlers();
  });
  afterEach(() => {
    writer?.close();
    rmSync(root, { recursive: true });
  });

  const getDirectories = () => {
    if (isStopped) {
      throw new Error('the plugin is not running');
    }
    return { stateDir: join(root, 'state'), exchangeDir };
  };

  const createHandlers = () =>
    createHistoryHandlers({
      account,
      dialogs,
      exports,
      decryptKey: async (...args) => {
        assert(onDecrypt, 'not needed');
        return onDecrypt(...args);
      },
      askWindow: async request => {
        asked.push(request);
        onAsk();
        return isAllowed
          ? { ok: true, value: { agreedToReplace: 7 } }
          : { ok: false, error: 'you did not allow it' };
      },
      findProfile: async () => (existsSync(source) ? source : null),
      getDirectories,
      getName: () => 'Example',
      onCopied: (...all) => copied.push(all.join(' ')),
      sendProgress: (pluginId, method, value) => {
        assert.deepEqual([pluginId, method], [ID, METHOD]);
        progress.push(value);
        onProgress();
      },
      // Plays the other process.
      writeBackup: async ({ key, directory, onProgress: report, signal }) => {
        assert.strictEqual(key, KEY);
        await onWrite(join(directory, 'profile'), signal);
        report(1, 2);
        report(2, 2);
        const snapshotDir = join(directory, 'backup', SNAPSHOT);
        mkdirSync(snapshotDir, { recursive: true });
        writeFileSync(join(snapshotDir, 'main'), 'backup');
        return { snapshotDir, messages: 2 };
      },
    });

  async function call(
    params: Record<string, string | boolean> = {},
    decryptKey?: DecryptKey
  ): Promise<Record<string, unknown>> {
    onDecrypt = decryptKey ?? onDecrypt;
    if (params.cancel !== true) {
      dialogs.noteClick(ID);
    }
    const answer = await handlers[METHOD]?.(ID, {
      directory: wanted,
      ...params,
    });
    return answer as Record<string, unknown>;
  }

  /** Neither for the plugin nor beside its files. */
  const isNothingLeft = () => {
    assert.isEmpty(readdirSync(exchangeDir));
    assert.isEmpty(readdirSync(wanted));
  };

  it('gives a backup of a copy, and leaves the source alone', async () => {
    const before = list(source);
    onWrite = async profile => {
      assert.deepEqual(readdirSync(profile).sort(), [
        'attachments.noindex',
        'sql',
      ]);
      // One file, without the log, and no link.
      assert.deepEqual(readdirSync(join(profile, 'sql')), ['db.sqlite']);
      const files = join(profile, 'attachments.noindex');
      assert.deepEqual(readdirSync(files), ['ab']);
      assert.strictEqual(
        readFileSync(join(files, 'ab', 'cd'), 'utf8'),
        'photo'
      );
    };
    const answer = await call();
    assert.deepEqual(list(source), before);
    assert.deepEqual(answer, {
      snapshot_directory: join(wanted, SNAPSHOT),
      backup_key: HISTORY_POOL,
      account: ACCOUNT,
      // Four messages, of which the other process wrote two.
      not_included: {
        stories: 1,
        disappearing: 0,
        view_once_pictures: 0,
        other: 1,
      },
    });
    assert.deepEqual(asked, [
      { type: 'history', pluginName: 'Example', isForImport: false },
    ]);
    assert.lengthOf(copied, 1);
    assert.match(copied[0] ?? '', new RegExp(`^${ID} ${METHOD} \\d+$`));
    assert.strictEqual(
      readFileSync(join(wanted, SNAPSHOT, 'main'), 'utf8'),
      'backup'
    );
    assert.isEmpty(readdirSync(exchangeDir));
  });

  it('signs with the key of the account in the copy', async () => {
    await call();
    const statement = JSON.stringify({
      type: 'rinq-backup-statement',
      version: 1,
      account: ACCOUNT,
      snapshot: SNAPSHOT,
      contents_sha256: await hashContents(wanted, () => undefined),
    });
    const { signature } = (await exports.sign(ID, { statement })) as {
      signature: string;
    };
    assert.isTrue(
      historyIdentity
        .getPublicKey()
        .verify(
          Buffer.from(STATEMENT_PREFIX + statement),
          Buffer.from(signature, 'base64url')
        )
    );
    assert.match(
      await fails(exports.sign(ID, { statement })),
      /right after it was made/
    );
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
    assert.lengthOf(new Set(copying.map(it => it.total)), 1);
    // Not one for each file.
    assert.isBelow(copying.length, 20);
  });

  it('stops while it copies, and while the backup is written', async () => {
    let canceling: Promise<unknown> | undefined;
    onProgress = () => {
      if (progress.at(-1)?.done != null) {
        canceling ??= call({ cancel: true });
      }
    };
    assert.match(await fails(call()), /canceled/);
    assert.deepEqual(await canceling, {});
    isNothingLeft();
    assert.isEmpty(copied);

    onProgress = () => undefined;
    onWrite = async (_profile, signal) => {
      await call({ cancel: true });
      if (signal.aborted) {
        throw new RpcError(-32603, 'canceled');
      }
    };
    assert.match(await fails(call()), /canceled/);
    isNothingLeft();
    onWrite = async () => undefined;
    assert.property(await call(), 'backup_key');
  });

  it('keeps the answer about the messages for this operation only', async () => {
    await call({ for_import: true });
    assert.deepEqual(asked, [
      { type: 'history', pluginName: 'Example', isForImport: true },
    ]);
    assert.strictEqual(dialogs.takeAgreedToReplace(ID), 7);
    assert.strictEqual(dialogs.takeAgreedToReplace(ID), 0);
    rmSync(join(wanted, SNAPSHOT), { recursive: true });
    await call({ for_import: true });
    dialogs.noteClick(ID);
    assert.strictEqual(dialogs.takeAgreedToReplace(ID), 0);
  });

  it('gets an encrypted key from the system after the user has agreed', async () => {
    writeFileSync(
      join(source, 'config.json'),
      JSON.stringify({ encryptedKey: 'c0de', safeStorageBackend: 'kwallet6' })
    );
    await call({}, async (encrypted, backend) => {
      assert.lengthOf(asked, 1);
      assert.deepEqual([encrypted, backend], ['c0de', 'kwallet6']);
      return KEY;
    });
    rmSync(join(wanted, SNAPSHOT), { recursive: true });
    const refused = call({}, async () => {
      throw new Error('denied');
    });
    assert.match(await fails(refused), /did not give the key/);
    isNothingLeft();
  });

  it('copies nothing when the user says no', async () => {
    isAllowed = false;
    assert.match(await fails(call()), /did not allow/);
    isNothingLeft();
  });

  it('does not ask when there is nothing to import, or no use for it', async () => {
    account.update({
      state: LinkState.Linked,
      number: '+1',
      deviceId: 2,
      profileName: null,
    });
    assert.match(await fails(call({ for_import: true })), /while it links/);
    symlinkSync(`host-${process.pid}`, join(source, 'SingletonLock'));
    assert.match(await fails(call()), /is running/);
    writer?.close();
    writer = undefined;
    rmSync(source, { recursive: true });
    assert.match(await fails(call()), /no Signal Desktop/);
    assert.isEmpty(asked);
  });

  it('gives a file also when this app is linked to another account', async () => {
    account.update({
      state: LinkState.Linked,
      number: '+1',
      deviceId: 2,
      profileName: null,
    });
    assert.deepEqual((await call()).account, ACCOUNT);
  });

  it('is not stopped by the lock of an app that has crashed', async () => {
    symlinkSync('host-4194304', join(source, 'SingletonLock'));
    assert.property(await call(), 'backup_key');
  });

  it('leaves nothing behind when it fails', async () => {
    const wrongKey = JSON.stringify({ key: 'cd'.repeat(32) });
    writeFileSync(join(source, 'config.json'), wrongKey);
    assert.match(await fails(call()), /do not open/);
    isNothingLeft();

    writeFileSync(join(source, 'config.json'), JSON.stringify({ key: KEY }));
    onAsk = () =>
      symlinkSync(`host-${process.pid}`, join(source, 'SingletonLock'));
    assert.match(await fails(call()), /is running/);
    isNothingLeft();
    rmSync(join(source, 'SingletonLock'));

    onAsk = () => {
      isStopped = true;
    };
    await fails(call());
    isNothingLeft();
    assert.lengthOf(copied, 1, 'only the one that did not open');
    isStopped = false;
    onAsk = () => undefined;
    onWrite = () => Promise.reject(new Error('no sandbox'));
    await fails(call());
    isNothingLeft();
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
