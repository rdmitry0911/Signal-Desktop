// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { assert } from 'chai';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createTransportHandlers } from '../../../app/rinqTransportHandlers.main.ts';

describe('rinqTransportHandlers', () => {
  it('stops receiving only for the plugin that is stopped', async () => {
    const root = mkdtempSync(join(tmpdir(), 'transports-'));
    try {
      for (const id of ['A', 'B']) {
        mkdirSync(join(root, 'profiles', id), { recursive: true });
      }
      const closed: Array<string> = [];
      const { handlers, closePlugin } = createTransportHandlers({
        base: root,
        root,
        mountedProfileId: 'default',
        serverUrl: 'https://localhost:1',
        transportHost: {
          getAccount: async () => assert.fail(),
          drain: async () => ({
            events: [],
            timedOut: false,
            error: undefined,
          }),
          close: async id => {
            closed.push(id);
          },
          closeAll: async () => undefined,
        },
        getMountedSql: () => undefined,
        isOpenElsewhere: () => false,
        getWaitingElsewhere: async () => assert.fail(),
        onShellStateChanged: () => undefined,
        onNotificationClick: () => undefined,
        audit: () => undefined,
      });
      const receive = (pluginId: string, id: string) =>
        handlers['signal/drainProfileTransport']?.(pluginId, {
          profile_id: id,
          keep_open: true,
        });
      await receive('one', 'A');
      await receive('one', 'B');
      await receive('two', 'B');

      await closePlugin('other');
      assert.deepEqual(closed, []);
      await closePlugin('one');
      assert.deepEqual(closed, ['A']);
      await closePlugin('two');
      assert.deepEqual(closed, ['A', 'B']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('tells which events the app has imported', async () => {
    const root = mkdtempSync(join(tmpdir(), 'transports-'));
    try {
      const { handlers } = createTransportHandlers({
        base: root,
        root,
        mountedProfileId: 'default',
        serverUrl: 'https://localhost:1',
        transportHost: {
          getAccount: async () => assert.fail(),
          drain: async () => assert.fail(),
          close: async () => undefined,
          closeAll: async () => undefined,
        },
        getMountedSql: () =>
          ({ sqlRead: async () => [{ id: 'b' }, { id: 'x' }] }) as never,
        isOpenElsewhere: () => false,
        getWaitingElsewhere: async () => assert.fail(),
        onShellStateChanged: () => undefined,
        onNotificationClick: () => undefined,
        audit: () => undefined,
      });
      const ask = (eventIds: unknown) =>
        handlers['signal/importPendingProfileEvents']?.('one', {
          profile_id: 'default',
          event_ids: eventIds as never,
        });
      assert.deepEqual(await ask(['a', 'b', 'c']), {
        imported: ['a', 'c'],
        remaining: 1,
      });
      assert.deepEqual(await ask([]), { imported: [], remaining: 0 });
      for (const bad of [undefined, 'a', [1]]) {
        let failed = false;
        try {
          // eslint-disable-next-line no-await-in-loop
          await ask(bad);
        } catch {
          failed = true;
        }
        assert.isTrue(failed);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('leaves an account alone that is open in a window of its own', async () => {
    const root = mkdtempSync(join(tmpdir(), 'transports-'));
    try {
      mkdirSync(join(root, 'profiles', 'A'), { recursive: true });
      const { handlers } = createTransportHandlers({
        base: root,
        root,
        mountedProfileId: 'default',
        serverUrl: 'https://localhost:1',
        transportHost: {
          getAccount: async () => assert.fail(),
          drain: async () => assert.fail(),
          close: async () => undefined,
          closeAll: async () => undefined,
        },
        getMountedSql: () => undefined,
        isOpenElsewhere: id => id === 'A',
        getWaitingElsewhere: async () => ['b'],
        onShellStateChanged: () => undefined,
        onNotificationClick: () => undefined,
        audit: () => undefined,
      });
      const failure = await handlers['signal/drainProfileTransport']?.('one', {
        profile_id: 'A',
      }).then(
        () => 'no error',
        (error: Error) => error.message
      );
      assert.match(String(failure), /is mounted/);
      assert.deepEqual(
        await handlers['signal/importPendingProfileEvents']?.('one', {
          profile_id: 'A',
          event_ids: ['a', 'b'],
        }),
        { imported: ['a'], remaining: 1 }
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
