// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import SQL from '@signalapp/sqlcipher';
import { PrivateKey } from '@signalapp/libsignal-client';

export const HISTORY_KEY = 'ab'.repeat(32);
export const HISTORY_ACI = '5c1f0c1a-5a5e-4c52-9a3f-0b8f0d2f6c11';
export const HISTORY_POOL = 'dtjs858a'.repeat(8);
export const historyIdentity = PrivateKey.deserialize(Buffer.alloc(32, 0x41));

const toBase64 = (data: Uint8Array<ArrayBuffer>) =>
  Buffer.from(data).toString('base64');

/**
 * The part of a database of Signal Desktop that is read before the export. Stays open,
 * and so its last changes are only in the log, as after a crash.
 */
export function createHistoryDatabase(
  path: string,
  {
    version = 1670,
    items = {},
  }: { version?: number; items?: Record<string, unknown> } = {}
): InstanceType<typeof SQL> {
  const db = new SQL(path);
  db.pragma(`key = "x'${HISTORY_KEY}'"`);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE items (id TEXT PRIMARY KEY, json TEXT);
    CREATE TABLE conversations (id TEXT PRIMARY KEY, json TEXT);
    CREATE TABLE messages (
      type TEXT, body TEXT, expireTimer INTEGER, expirationStartTimestamp INTEGER,
      isViewOnce INTEGER, isErased INTEGER
    );
    CREATE TABLE sessions (id TEXT PRIMARY KEY, record BLOB);
    INSERT INTO messages (type, body) VALUES ('incoming', 'hi');
    INSERT INTO sessions VALUES ('one', x'01');
  `);
  db.pragma(`user_version = ${version}`);
  const insert = db.prepare('INSERT INTO items VALUES (?, ?)');
  const all: Record<string, unknown> = {
    uuid_id: `${HISTORY_ACI}.2`,
    accountEntropyPool: HISTORY_POOL,
    identityKeyMap: {
      [HISTORY_ACI]: {
        pubKey: toBase64(historyIdentity.getPublicKey().serialize()),
        privKey: toBase64(historyIdentity.serialize()),
      },
    },
    ...items,
  };
  for (const [id, value] of Object.entries(all)) {
    insert.run([id, JSON.stringify({ id, value })]);
  }
  return db;
}
