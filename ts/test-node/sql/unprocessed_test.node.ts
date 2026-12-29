// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { assert } from 'chai';

import type { UnprocessedType, WritableDB } from '../../sql/Interface.std.js';
import { DataReader, DataWriter, setupTests } from '../../sql/Server.node.js';
import { generateAci } from '../../types/ServiceId.std.js';
import { DAY } from '../../util/durations/index.std.js';
import { createDB } from './helpers.node.js';

describe('SQL/unprocessed', () => {
  let db: WritableDB;

  beforeEach(() => {
    db = createDB();
    setupTests(db);
  });

  afterEach(() => {
    db.close();
  });

  function save(id: string, changes: Partial<UnprocessedType> = {}): void {
    DataWriter.commitDecryptResult(db, {
      kyberPreKeysToRemove: [],
      preKeysToRemove: [],
      senderKeys: [],
      sessions: [],
      kyberTriples: [],
      unprocessed: [
        {
          id,
          timestamp: 1000,
          receivedAtDate: Date.now(),
          receivedAtCounter: 1,
          attempts: 0,
          type: 1,
          isEncrypted: true,
          content: new Uint8Array([1, 2, 3]),
          messageAgeSec: 0,
          source: undefined,
          sourceServiceId: undefined,
          sourceDevice: undefined,
          destinationServiceId: generateAci(),
          updatedPni: undefined,
          serverGuid: id,
          serverTimestamp: 1000,
          urgent: true,
          story: false,
          reportingToken: undefined,
          groupId: undefined,
          ...changes,
        },
      ],
    });
  }

  it('can be read in order without counting an attempt', () => {
    save('second', { receivedAtCounter: 8 });
    save('first', { receivedAtCounter: 7 });
    for (let i = 0; i < 20; i += 1) {
      assert.deepEqual(
        DataReader.peekUnprocessed(db).map(({ id, attempts, isEncrypted }) => ({
          id,
          attempts,
          isEncrypted,
        })),
        [
          { id: 'first', attempts: 0, isEncrypted: true },
          { id: 'second', attempts: 0, isEncrypted: true },
        ]
      );
    }
  });

  it('keeps an old envelope until it was tried once', () => {
    save('old', { receivedAtDate: Date.now() - 100 * DAY });
    assert.deepEqual(DataWriter.getAllUnprocessedIds(db), ['old']);
    DataWriter.getUnprocessedByIdsAndIncrementAttempts(db, ['old']);
    assert.deepEqual(DataWriter.getAllUnprocessedIds(db), []);
  });

  it('counts after the last stored envelope, even if a clock was wrong', () => {
    save('a', { receivedAtCounter: 5000, timestamp: 10 });
    assert.strictEqual(DataReader.getMaxMessageCounter(db), 5000);
  });
});
