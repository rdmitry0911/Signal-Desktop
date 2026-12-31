// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { assert } from 'chai';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import SQL from '@signalapp/sqlcipher';

import {
  MAX_SCHEMA_VERSION,
  OUR_SCHEMA_VERSION,
  prepareHistoryDatabase,
} from '../../../app/historyDatabase.main.js';
import {
  createHistoryDatabase,
  HISTORY_ACI,
  HISTORY_KEY,
  HISTORY_POOL,
  historyIdentity,
} from '../../test-helpers/desktopHistory.node.js';

const DAY = 24 * 60 * 60;

const CREDENTIALS = {
  password: 'the password',
  number_id: '+15550100.2',
  registrationIdMap: { [HISTORY_ACI]: 1 },
  senderCertificate: { serialized: 'c' },
  senderCertificateNoE164: { serialized: 'c' },
  subscriberId: 'a subscriber',
  masterKey: 'm',
  storageKey: 's',
  groupCredentials: ['g'],
  backupCombinedCredentials: ['b'],
  callLinkAuthCredentials: ['l'],
  directoryAuth: 'd',
  storageCredentials: { username: 'u', password: 'p' },
};

describe('historyDatabase', () => {
  let root: string;
  let path: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'history-database-'));
    path = join(root, 'db.sqlite');
  });
  afterEach(() => rmSync(root, { recursive: true }));

  const create = (
    options?: Parameters<typeof createHistoryDatabase>[1],
    change?: (db: InstanceType<typeof SQL>) => void
  ) => {
    const db = createHistoryDatabase(path, options);
    change?.(db);
    db.close();
  };

  function read<T>(run: (db: InstanceType<typeof SQL>) => T): T {
    const db = new SQL(path);
    try {
      db.pragma(`key = "x'${HISTORY_KEY}'"`);
      return run(db);
    } finally {
      db.close();
    }
  }
  const getItems = () =>
    read(db =>
      Object.fromEntries(
        db
          .prepare('SELECT id, json FROM items')
          .all<{ id: string; json: string }>()
          .map(({ id, json }) => [id, JSON.parse(json).value])
      )
    );

  it('knows the version of this app', () => {
    // The list itself cannot be loaded here.
    const source = readFileSync(
      join(__dirname, '..', '..', 'sql', 'migrations', 'index.node.ts'),
      'utf8'
    );
    const versions = [...source.matchAll(/^ {2}\{ version: (\d+),/gm)];
    assert.isAbove(versions.length, 100);
    assert.strictEqual(Number(versions.at(-1)?.[1]), OUR_SCHEMA_VERSION);
  });

  it('removes what the account needs to log in', () => {
    create({ items: CREDENTIALS });
    const { aci, accountEntropyPool, identityKey } = prepareHistoryDatabase(
      path,
      HISTORY_KEY
    );
    assert.strictEqual(aci, HISTORY_ACI);
    assert.strictEqual(accountEntropyPool, HISTORY_POOL);
    assert.isTrue(
      identityKey.privateKey.equals(Buffer.from(historyIdentity.serialize()))
    );
    assert.sameMembers(Object.keys(getItems()), [
      'uuid_id',
      'number_id',
      'accountEntropyPool',
      'identityKeyMap',
      'subscriberId',
    ]);
    assert.isEmpty(read(db => db.prepare('SELECT * FROM sessions').all()));
    assert.lengthOf(
      read(db => db.prepare('SELECT * FROM messages').all()),
      1
    );
    assert.deepEqual(readdirSync(root), ['db.sqlite'], 'no log beside it');
  });

  it('counts what no backup takes', () => {
    const now = Date.now();
    create({}, db => {
      const insert = db.prepare(
        'INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?)'
      );
      insert.run(['story', 'a story', DAY, null, 0, 0]);
      insert.run(['incoming', 'for an hour', 3600, null, null, null]);
      insert.run(['incoming', 'for a week', 7 * DAY, now, 0, 0]);
      insert.run([
        'incoming',
        'last hours',
        7 * DAY,
        now - 6.5 * DAY * 1000,
        0,
        0,
      ]);
      insert.run(['incoming', null, null, null, 1, 0]);
      insert.run(['incoming', null, null, null, 1, 1]);
    });
    const { messages, stories, shortLived, viewOnce } = prepareHistoryDatabase(
      path,
      HISTORY_KEY
    );
    assert.deepEqual([messages, stories, shortLived, viewOnce], [7, 1, 2, 1]);
  });

  it('reads the newest version it knows, and says so for a newer one', () => {
    create(
      {
        version: MAX_SCHEMA_VERSION,
        items: {
          blocked: [{ e164: '+1', blockedAt: 1 }],
          'blocked-uuids': [{ serviceId: HISTORY_ACI, blockedAt: 1 }],
          'blocked-groups': [{ groupId: 'group', blockedAt: 1 }],
          avatarUrl: 'https://cdn.example.com/profiles/one',
        },
      },
      db =>
        db.exec(`
          ALTER TABLE conversations ADD COLUMN bubbleColorPreset TEXT;
          INSERT INTO conversations VALUES
            ('a', '{"notifyForMentionsIfMuted":false}', 'teal'),
            ('b', '{"notifyForMentionsIfMuted":true}', NULL);
        `)
    );
    prepareHistoryDatabase(path, HISTORY_KEY);
    const items = getItems();
    assert.deepEqual(items.blocked, ['+1']);
    assert.deepEqual(items['blocked-uuids'], [HISTORY_ACI]);
    assert.deepEqual(items['blocked-groups'], ['group']);
    assert.strictEqual(items.avatarUrl, 'profiles/one');
    const [a, b] = read(db =>
      db
        .prepare('SELECT json FROM conversations ORDER BY id', { pluck: true })
        .all<string>()
    ).map(json => JSON.parse(json));
    assert.isTrue(a.dontNotifyForMentionsIfMuted);
    assert.strictEqual(a.conversationColor, 'teal');
    assert.notProperty(b, 'dontNotifyForMentionsIfMuted');
    assert.notProperty(b, 'conversationColor');
    const version = () =>
      read(db => db.pragma('user_version', { simple: true }));
    assert.strictEqual(version(), OUR_SCHEMA_VERSION);

    read(db => db.pragma(`user_version = ${MAX_SCHEMA_VERSION + 1}`));
    assert.throws(
      () => prepareHistoryDatabase(path, HISTORY_KEY),
      /newer than this version of Rinq knows/
    );
    assert.strictEqual(version(), MAX_SCHEMA_VERSION + 1);
  });

  it('says what is wrong when the account is not complete', () => {
    create({ items: { accountEntropyPool: undefined } });
    assert.throws(
      () => prepareHistoryDatabase(path, HISTORY_KEY),
      /does not have the backup key/
    );
    assert.throws(
      () => prepareHistoryDatabase(path, 'cd'.repeat(32)),
      /do not open/
    );
  });
});
