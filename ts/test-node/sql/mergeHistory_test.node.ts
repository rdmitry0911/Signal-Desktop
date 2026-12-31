// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Adds backups to a database with messages, and compares every row that was there
// before. The cases, their names and their numbers are those of HistoryMergeTest on
// Android.

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import SQL from '@signalapp/sqlcipher';
import { assert } from 'chai';
import { v4 as generateUuid } from 'uuid';

import { mergeHistory } from '../../sql/server/mergeHistory.node.ts';
import { SCHEMA_VERSIONS } from '../../sql/migrations/index.node.ts';
import type { WritableDB } from '../../sql/Interface.std.ts';
import type {
  HistoryEvent,
  MergedHistory,
} from '../../types/HistoryMerge.std.ts';
import { insertData, updateToVersion } from './helpers.node.ts';

const KEY = 'ab'.repeat(32);
const DAY = 86_400_000;
const MINUTE = 60_000;
const NOW = Date.now();
const OLD = NOW - 100 * DAY;

const SELF = generateUuid();
const FRIEND = generateUuid();
const STRANGER = generateUuid();
const GROUP = 'Z3JvdXA=';

type Side = Readonly<{
  db: WritableDB;
  self: string;
  friend: string;
  stranger: string;
  group: string;
}>;

type Options = Readonly<{
  chat?: 'friend' | 'stranger' | 'group';
  from?: 'self' | 'friend' | 'stranger';
  type?: string;
  json?: Record<string, unknown>;
  event?: HistoryEvent;
  edits?: ReadonlyArray<number>;
  file?: string;
  read?: boolean;
  expireTimer?: number;
  expireStart?: number;
  receivedAt?: number;
}>;

describe('mergeHistory', () => {
  let templateDir: string;
  let root: string;
  let here: Side;
  let backup: Side;
  let isBackupOpen = false;
  let hereEvents: Record<string, HistoryEvent | null>;
  let backupEvents: Record<string, HistoryEvent | null>;

  const open = (path: string): WritableDB => {
    const db = new SQL(path) as WritableDB;
    db.pragma(`key = "x'${KEY}'"`);
    db.pragma('journal_mode = WAL'); // as the app
    db.initTokenizer();
    db.pragma('foreign_keys = ON');
    return db;
  };

  before(function (this: Mocha.Context) {
    this.timeout(60_000);
    templateDir = mkdtempSync(join(tmpdir(), 'merge-'));
    const db = open(join(templateDir, 'db'));
    updateToVersion(db, SCHEMA_VERSIONS.at(-1)?.version ?? 0);
    db.close();
  });
  after(() => rmSync(templateDir, { recursive: true }));

  const create = (path: string): Side => {
    mkdirSync(dirname(path), { recursive: true });
    copyFileSync(join(templateDir, 'db'), path);
    return {
      db: open(path),
      self: generateUuid(),
      friend: generateUuid(),
      stranger: generateUuid(),
      group: generateUuid(),
    };
  };
  const createBackup = () => {
    if (isBackupOpen) {
      backup.db.close();
    }
    isBackupOpen = true;
    rmSync(join(root, 'profile'), { recursive: true, force: true });
    backup = create(join(root, 'profile', 'sql', 'db.sqlite'));
    backupEvents = {};
    addConversation(backup, 'self', { serviceId: SELF });
    addConversation(backup, 'friend', {
      serviceId: FRIEND,
      e164: '+14155550101',
      profileName: 'Old',
      expireTimer: 5,
      expireTimerVersion: 9,
      isPinned: true,
      isArchived: true,
      muteExpiresAt: NOW * 2,
      active_at: OLD,
    });
    addConversation(backup, 'stranger', {
      serviceId: STRANGER,
      profileName: 'Stranger',
      expireTimer: 5,
      expireTimerVersion: 9,
      isArchived: true,
      isPinned: true,
      markedUnread: true,
      unreadCount: 3,
      verified: 1,
      active_at: OLD,
    });
    addConversation(backup, 'group', {
      groupId: GROUP,
      active_at: OLD,
      membersV2: [{ aci: SELF }, { aci: STRANGER }],
    });
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'merge-'));
    here = create(join(root, 'here.sqlite'));
    hereEvents = {};
    addConversation(here, 'self', { serviceId: SELF });
    addConversation(here, 'friend', {
      serviceId: FRIEND,
      e164: '+14155550101',
      profileName: 'Friend',
      expireTimer: 60,
      expireTimerVersion: 3,
      muteExpiresAt: NOW + DAY,
      draft: 'a draft',
      verified: 1,
      storageID: 'one',
      active_at: OLD,
    });
    createBackup();
  });
  afterEach(() => {
    here.db.close();
    backup.db.close();
    isBackupOpen = false;
    rmSync(root, { recursive: true });
  });

  function addConversation(
    side: Side,
    name: 'self' | 'friend' | 'stranger' | 'group',
    fields: Record<string, unknown>
  ) {
    const json = {
      id: side[name],
      type: name === 'group' ? 'group' : 'private',
      version: 2,
      expireTimerVersion: 1,
      ...fields,
    };
    insertData(side.db, 'conversations', [
      {
        id: json.id,
        json,
        type: json.type,
        active_at: (fields.active_at as number) ?? null,
        serviceId: (fields.serviceId as string) ?? null,
        e164: (fields.e164 as string) ?? null,
        groupId: (fields.groupId as string) ?? null,
        expireTimerVersion: json.expireTimerVersion,
      },
    ]);
  }

  const addTo = (
    side: Side,
    sent: number,
    body: string | null,
    {
      chat = 'friend',
      from = 'friend',
      type = from === 'self' ? 'outgoing' : 'incoming',
      json = {},
      event,
      edits,
      file,
      read = true,
      expireTimer,
      expireStart,
      receivedAt = sent,
    }: Options = {}
  ): string => {
    const id = generateUuid();
    insertData(side.db, 'messages', [
      {
        id,
        type,
        body,
        sent_at: sent,
        timestamp: sent,
        received_at: receivedAt,
        received_at_ms: receivedAt,
        conversationId: side[chat],
        sourceServiceId: { self: SELF, friend: FRIEND, stranger: STRANGER }[
          from
        ],
        readStatus: read ? 0 : 1,
        seenStatus: read ? 2 : 1,
        expireTimer: expireTimer ?? null,
        expirationStartTimestamp: expireStart ?? null,
        json: {
          ...json,
          ...(edits && {
            editHistory: edits.map(it => ({ timestamp: it, readStatus: 1 })),
          }),
        },
      },
    ]);
    insertData(
      side.db,
      'edited_messages',
      (edits ?? []).map(it => ({
        messageId: id,
        sentAt: it,
        readStatus: 1,
        conversationId: side[chat],
      }))
    );
    if (file) {
      insertData(side.db, 'message_attachments', [
        {
          messageId: id,
          conversationId: side[chat],
          editHistoryIndex: -1,
          attachmentType: 'attachment',
          orderInMessage: 0,
          sentAt: sent,
          size: 1,
          contentType: 'image/jpeg',
          path: file,
          localBackupPath: '/tmp/of-the-backup',
        },
      ]);
      const directory = side === here ? root : join(root, 'profile');
      const path = join(directory, 'attachments.noindex', file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `file ${file}`);
    }
    if (event || type.includes('notification') || type.includes('change')) {
      (side === here ? hereEvents : backupEvents)[id] = event ?? null;
    }
    return id;
  };

  const run = (): MergedHistory => {
    writeFileSync(
      join(root, 'profile', 'events.json'),
      JSON.stringify(backupEvents)
    );
    const result = mergeHistory(here.db, {
      profileDir: join(root, 'profile'),
      key: KEY,
      attachmentsDir: join(root, 'attachments.noindex'),
      ourAci: SELF,
      now: NOW,
      events: hereEvents,
    });
    assert(result.type === 'merged');
    return result;
  };
  type Message = [number, string | null, Options?];
  /** With new ids, as Signal's importer gives them each time. */
  const merge = (...messages: Array<Message>): Array<number> => {
    createBackup();
    const ids = messages.map(it => addTo(backup, ...it));
    const { added, existing, skipped } = run();
    // The window would find them out.
    for (const id of ids) {
      if (backupEvents[id] !== undefined) {
        hereEvents[id] = backupEvents[id];
      }
    }
    return [added, existing, skipped];
  };

  type Rows = Record<string, Record<string, unknown>>;
  const dump = (): Rows => {
    const tables = here.db
      .prepare(
        `SELECT name FROM sqlite_schema WHERE type = 'table' AND
          name NOT LIKE 'messages_fts%' AND name NOT LIKE 'sqlite_%'`,
        { pluck: true }
      )
      .all<string>();
    const rows: Rows = {};
    for (const table of tables) {
      for (const row of here.db
        .prepare(`SELECT * FROM ${table}`)
        .all<Record<string, string | number | null>>()) {
        const id = row.id ?? row.messageId ?? row.callId ?? row.roomId;
        rows[`${table} ${String(id)} ${String(row.sentAt)}`] = row;
      }
    }
    return rows;
  };
  const assertRowsStay = (before: Rows) => {
    const after = dump();
    for (const [name, row] of Object.entries(before)) {
      assert.deepEqual(after[name], row, name);
    }
  };
  const bodies = (id: string) =>
    here.db
      .prepare(
        `SELECT body FROM messages WHERE conversationId = $id
        ORDER BY received_at, sent_at`,
        { pluck: true }
      )
      .all<string>({ id });
  const get = <T>(query: string, ...args: Array<string>): T =>
    here.db.prepare(query, { pluck: true }).get<never>(args) as unknown as T;
  const column = (body: string, name: string) =>
    get<number | null>(`SELECT ${name} FROM messages WHERE body = ?`, body);
  const getConversation = (id: string) =>
    JSON.parse(get<string>('SELECT json FROM conversations WHERE id = ?', id));

  const event = (
    content: string,
    editor?: string | null,
    canRepeat = false
  ): HistoryEvent => ({
    content,
    author: FRIEND,
    editors: editor === undefined ? {} : { [content]: editor },
    canRepeat,
  });
  const timer = (
    sent: number,
    expireTimer: number,
    options: Options = {}
  ): Message => [
    sent,
    null,
    {
      type: 'timer-notification',
      json: { expirationTimerUpdate: { expireTimer } },
      ...options,
    },
  ];

  it('newMessagesGoBetweenTheExistingOnesWithTheirOwnParts', () => {
    addTo(here, OLD + 1000, 'first here', { file: 'aa/here' });
    addTo(here, OLD + 3000, 'mine here', { from: 'self' });
    const before = dump();

    const result = merge(
      [
        OLD + 500,
        'older',
        { json: { reactions: [{ fromId: 'x', emoji: '1' }] } },
      ],
      [OLD + 1000, 'first in the backup', { file: 'bb/known' }],
      [OLD + 2000, 'between', { file: 'cc/new' }],
      [OLD + 3000, 'mine in the backup', { from: 'self' }],
      [OLD + 4000, 'mine new', { from: 'self' }]
    );

    assert.deepEqual(result, [3, 2, 0]);
    assertRowsStay(before);
    assert.deepEqual(bodies(here.friend), [
      'older',
      'first here',
      'between',
      'mine here',
      'mine new',
    ]);
    const files = join(root, 'attachments.noindex');
    assert.strictEqual(
      readFileSync(join(files, 'cc/new'), 'utf8'),
      'file cc/new'
    );
    assert.strictEqual(
      readFileSync(join(files, 'aa/here'), 'utf8'),
      'file aa/here'
    );
    assert.isFalse(existsSync(join(files, 'bb/known')));
    assert.isNull(
      get(
        "SELECT localBackupPath FROM message_attachments WHERE path = 'cc/new'"
      )
    );
    assert.strictEqual(
      get<number>(
        "SELECT count(*) FROM messages_fts WHERE body MATCH 'between'"
      ),
      1
    );
    assert.strictEqual(
      get<number>('SELECT count(*) FROM attachments_protected_from_deletion'),
      0
    );
  });

  it('names people in messages by their ids here', () => {
    addTo(backup, OLD, 'reaction', {
      json: {
        reactions: [{ fromId: backup.friend }, { fromId: backup.stranger }],
      },
    });
    assert.deepEqual(run().newConversationIds, [backup.stranger]);
    const { reactions } = JSON.parse(
      get<string>("SELECT json FROM messages WHERE body = 'reaction'")
    );
    assert.deepEqual(reactions, [
      { fromId: here.friend },
      { fromId: backup.stranger },
    ]);
  });

  it('theSameBackupTwiceAddsNothing', () => {
    addTo(here, OLD + 1000, 'here');
    const messages: Array<Message> = [
      [OLD + 1000, 'here'],
      [OLD + 2000, 'new', { file: 'aa/new' }],
      [OLD + 2900, 'edited', { edits: [OLD + 3000, OLD + 2900] }],
      timer(OLD + 4000, 5),
      timer(OLD + 4000, 5),
      [OLD + 5000, 'to the group', { chat: 'group', from: 'stranger' }],
    ];
    assert.deepEqual(merge(...messages), [5, 1, 0]);
    const before = dump();
    assert.deepEqual(merge(...messages), [0, 6, 0]);
    assert.deepEqual(dump(), before);
  });

  it('aMessageWithEditsIsTheSameByAnyOfItsVersions', () => {
    addTo(here, OLD + 1000, 'not edited here');
    addTo(here, OLD + 2500, 'already edited here');
    const before = dump();
    assert.deepEqual(
      merge(
        [
          OLD + 1000,
          'edited in the backup',
          { edits: [OLD + 1500, OLD + 1000] },
        ],
        [
          OLD + 2000,
          'edited twice',
          { edits: [OLD + 2500, OLD + 2200, OLD + 2000] },
        ],
        [
          OLD + 3000,
          'new and edited',
          { edits: [OLD + 3500, OLD + 3200, OLD + 3000] },
        ]
      ),
      [1, 2, 0]
    );
    assertRowsStay(before);
    assert.deepEqual(bodies(here.friend), [
      'not edited here',
      'already edited here',
      'new and edited',
    ]);
    assert.strictEqual(
      get<number>('SELECT count(*) FROM edited_messages WHERE readStatus = 0'),
      3
    );
  });

  it('settingsOfChatsAndContactsStay', () => {
    addTo(here, OLD + 1000, 'here');
    const before = dump();
    createBackup();
    insertData(backup.db, 'identityKeys', [
      { id: FRIEND, json: { id: FRIEND, publicKey: 'other', verified: 1 } },
      { id: STRANGER, json: { id: STRANGER, publicKey: 'new', verified: 1 } },
    ]);
    insertData(backup.db, 'items', [
      {
        id: 'blocked-uuids',
        json: {
          id: 'blocked-uuids',
          value: [
            { serviceId: FRIEND, blockedAt: 5 },
            { serviceId: STRANGER, blockedAt: 6 },
          ],
        },
      },
    ]);
    addTo(backup, OLD + 2000, 'new');
    addTo(backup, OLD + 2000, 'from a stranger', {
      chat: 'stranger',
      from: 'stranger',
    });
    addTo(backup, OLD + 2000, 'new in the group', { chat: 'group' });

    const result = run();

    assert.strictEqual(result.added, 3);
    assertRowsStay(before);
    assert.deepEqual(result.changedConversations, [{ id: here.friend }]);
    assert.sameMembers(
      [...result.newConversationIds],
      [backup.stranger, backup.group]
    );
    const stranger = getConversation(backup.stranger);
    assert.include(stranger, {
      profileName: 'Stranger',
      isArchived: true,
      unreadCount: 0,
      expireTimerVersion: 1,
      active_at: OLD,
    });
    for (const name of [
      'expireTimer',
      'isPinned',
      'markedUnread',
      'storageID',
      'verified',
    ]) {
      assert.notProperty(stranger, name);
    }
    const keys = here.db
      .prepare('SELECT json FROM identityKeys', { pluck: true })
      .all<string>();
    assert.deepEqual(
      keys.map(it => JSON.parse(it)),
      [{ id: STRANGER, publicKey: 'new', verified: 0 }]
    );
    // Somebody who exists here is not blocked by a backup.
    assert.deepEqual(result.blocked.serviceIds, [
      { serviceId: STRANGER, blockedAt: 6 },
    ]);
    assert.include(
      get<string>("SELECT json FROM items WHERE id = 'blocked-uuids'"),
      STRANGER
    );
  });

  it('shows a contact without a chat, and does not change it otherwise', () => {
    addConversation(here, 'stranger', { serviceId: STRANGER, expireTimer: 7 });
    addConversation(here, 'group', { groupId: GROUP, messagesDeleted: true });
    createBackup();
    const pinned = {
      stranger: addTo(backup, OLD, 'one', { chat: 'stranger' }),
      group: addTo(backup, OLD, 'two', { chat: 'group' }),
    };
    insertData(
      backup.db,
      'pinnedMessages',
      Object.entries(pinned).map(([chat, messageId]) => ({
        conversationId: backup[chat as 'stranger' | 'group'],
        messageId,
        pinnedAt: OLD,
      }))
    );
    assert.sameDeepMembers(
      [...run().changedConversations],
      [
        { id: here.stranger, shown: { active_at: OLD, isArchived: true } },
        { id: here.group, shown: { active_at: OLD } },
      ]
    );
    const stranger = getConversation(here.stranger);
    assert.include(stranger, {
      active_at: OLD,
      isArchived: true,
      expireTimer: 7,
    });
    assert.notProperty(stranger, 'profileName');
    // A chat that was deleted here counts as one that exists.
    assert.deepEqual(
      here.db
        .prepare('SELECT conversationId FROM pinnedMessages', { pluck: true })
        .all<string>(),
      [here.stranger]
    );
  });

  it('addedMessagesAreReadAndDisappearInTime', () => {
    addTo(here, OLD + 1000, 'unread here', { read: false });
    const before = dump();
    assert.deepEqual(
      merge(
        [OLD + 2000, 'not read in the backup', { read: false }],
        [
          OLD + 3000,
          'expired',
          { expireTimer: 86400, expireStart: OLD + 3000 },
        ],
        [
          OLD + 4000,
          'disappears later',
          { expireTimer: 200 * 86400, expireStart: OLD + 4000 },
        ],
        [
          OLD + 5000,
          'not read, disappears',
          { read: false, expireTimer: 86400 },
        ]
      ),
      [3, 0, 1]
    );
    assertRowsStay(before);
    assert.strictEqual(column('not read in the backup', 'readStatus'), 0);
    assert.strictEqual(column('not read in the backup', 'seenStatus'), 2);
    assert.isUndefined(column('expired', 'id'));
    const start = 'expirationStartTimestamp';
    assert.strictEqual(column('disappears later', start), OLD + 4000);
    assert.strictEqual(column('not read, disappears', start), NOW);
  });

  it('aCallThatIsKnownStays', () => {
    const call = (callId: string, sent: number): Message => [
      sent,
      null,
      { type: 'call-history', json: { callId }, read: false },
    ];
    const addCalls = (...calls: Array<Message>) => {
      createBackup();
      for (const it of calls) {
        addTo(backup, ...it);
        insertData(backup.db, 'callsHistory', [
          {
            callId: it[2]?.json?.callId as string,
            peerId: FRIEND,
            mode: 'Direct',
            type: 'Audio',
            direction: 'Incoming',
            status: 'Missed',
            timestamp: it[0],
          },
        ]);
      }
      const { added, existing, skipped } = run();
      return [added, existing, skipped];
    };
    addCalls(call('1', OLD + 1000));
    const before = dump();
    // The importer makes up an id for a call without one, each time another.
    const withoutId = () => call(generateUuid(), OLD + 3000);
    assert.deepEqual(
      addCalls(call('1', OLD + 1500), call('2', OLD + 2000), withoutId()),
      [2, 1, 0]
    );
    assertRowsStay(before);
    assert.deepEqual(addCalls(withoutId()), [0, 1, 0]);
    assert.strictEqual(get<number>('SELECT count(*) FROM callsHistory'), 3);
    assert.strictEqual(
      get<number>('SELECT count(*) FROM messages WHERE seenStatus = 1'),
      0
    );
  });

  it('adds call links and their calls', () => {
    const link = (roomId: string, name: string) => ({
      roomId,
      name,
      rootKey: Buffer.from(roomId),
      restrictions: 0,
      revoked: 0,
      storageID: `storage of ${name}`,
    });
    const call = (callId: string, peerId: string) => ({
      callId,
      peerId,
      mode: 'Adhoc',
      type: 'Adhoc',
      direction: 'Incoming',
      status: 'Joined',
      timestamp: OLD,
    });
    insertData(here.db, 'callLinks', [link('known', 'Name here')]);
    insertData(here.db, 'callsHistory', [call('1', 'known')]);
    const before = dump();
    createBackup();
    insertData(backup.db, 'callLinks', [
      link('known', 'Old name'),
      link('new', 'New'),
    ]);
    insertData(backup.db, 'callsHistory', [
      call('1', 'known'),
      call('2', 'known'),
      call('3', 'new'),
      call('of a link that nobody used', 'known'),
    ]);
    run();
    run();
    assertRowsStay(before);
    assert.isNull(get("SELECT storageID FROM callLinks WHERE roomId = 'new'"));
    assert.deepEqual(
      here.db
        .prepare('SELECT callId FROM callsHistory ORDER BY callId', {
          pluck: true,
        })
        .all<string>(),
      ['1', '2', '3']
    );
  });

  it('aTimerIsKnownWhoeverSetIt', () => {
    addTo(here, ...timer(OLD, 5));
    const before = dump();
    const backupTimers = [
      timer(OLD, 5, { from: 'self' }),
      timer(OLD + 1, 5, { from: 'self' }),
      timer(OLD + 2, 0, { from: 'self', json: { expirationTimerUpdate: {} } }),
    ];
    assert.deepEqual(merge(...backupTimers), [2, 1, 0]);
    assert.deepEqual(merge(...backupTimers), [0, 3, 0]);
    assert.deepEqual(merge(timer(OLD + 2, 0)), [0, 1, 0]);
    assertRowsStay(before);
  });

  it('keeps a message and a timer of the same moment', () => {
    addTo(here, OLD, 'a text');
    assert.deepEqual(merge(timer(OLD, 5)), [1, 0, 0]);
    assert.deepEqual(merge([OLD, 'a text'], timer(OLD, 5)), [0, 2, 0]);
  });

  const inGroup = (
    sent: number,
    content: string,
    editor?: string | null
  ): Message => [
    sent,
    content,
    {
      chat: 'group',
      type: 'group-v2-change',
      event: event(content, editor),
    },
  ];
  const simple = (
    content: string,
    sent: number,
    canRepeat = false
  ): Message => [
    sent,
    content,
    { type: 'keychange', event: event(content, undefined, canRepeat) },
  ];

  it('anEventIsKnownByWhatItSays', () => {
    addConversation(here, 'group', { groupId: GROUP, active_at: OLD });
    addTo(here, ...inGroup(OLD + 20 * DAY, 'holidays', FRIEND));
    addTo(here, ...inGroup(OLD + 21 * DAY, 'work', FRIEND));
    merge(simple('identity', OLD + 20 * DAY));
    const before = dump();
    const messages = [
      inGroup(OLD, 'holidays', FRIEND), // the group had this name before, too
      inGroup(OLD + 20 * DAY - 2, 'holidays', FRIEND),
      inGroup(OLD + 21 * DAY + 59 * MINUTE, 'work', null), // does not know who it was
      inGroup(OLD + 21 * DAY + 1, 'work', STRANGER), // somebody else
      inGroup(OLD + 21 * DAY, 'another name', FRIEND), // when there is one here
      simple('identity', OLD + 20 * DAY + 5 * MINUTE),
      simple('identity', OLD + 20 * DAY + 61 * MINUTE), // too late to be sure
      simple('end', OLD + 20 * DAY),
    ];
    assert.deepEqual(merge(...messages), [5, 3, 0]);
    assertRowsStay(before);
    assert.strictEqual(column('another name', 'sent_at'), OLD + 21 * DAY - 1);
    const after = dump();
    assert.deepEqual(merge(...messages), [0, 8, 0]);
    assert.deepEqual(dump(), after);
  });

  it('whatHappenedTwiceStaysTwice', () => {
    const joined = (sent: number) => inGroup(sent, 'joined');
    const times = () =>
      here.db
        .prepare('SELECT sent_at FROM messages ORDER BY sent_at', {
          pluck: true,
        })
        .all<number>();
    merge(joined(OLD + 30 * MINUTE));

    // The first one of the backup is near enough, but the second one is nearer.
    const messages = [joined(OLD), joined(OLD + 30 * MINUTE + 2)];
    assert.deepEqual(merge(...messages), [1, 1, 0]);
    assert.deepEqual(times(), [OLD, OLD + 30 * MINUTE]);
    assert.deepEqual(merge(...messages), [0, 2, 0]);
    assert.deepEqual(times(), [OLD, OLD + 30 * MINUTE]);
  });

  it('counts an event once that is twice in the backup, if it cannot repeat', () => {
    assert.deepEqual(
      merge(simple('identity', OLD), simple('identity', OLD)),
      [1, 0, 1]
    );
    assert.deepEqual(
      merge(simple('refresh', OLD, true), simple('refresh', OLD, true)),
      [2, 0, 0]
    );
  });

  it('asks for the events that it does not know, and does nothing', () => {
    const [sent, body, options] = simple('identity', OLD);
    const id = addTo(here, sent, body, options);
    delete hereEvents[id];
    createBackup();
    addTo(backup, OLD + 1, 'new');
    writeFileSync(join(root, 'profile', 'events.json'), '{}');
    const before = dump();
    assert.deepEqual(
      mergeHistory(here.db, {
        profileDir: join(root, 'profile'),
        key: KEY,
        attachmentsDir: join(root, 'attachments.noindex'),
        ourAci: SELF,
        now: NOW,
        events: hereEvents,
      }),
      { type: 'unknown-events', messageIds: [id] }
    );
    assert.deepEqual(dump(), before);
  });

  it('aStopInTheMiddleLeavesEverythingAsItWas', () => {
    addTo(here, OLD + 1000, 'here');
    const before = dump();
    createBackup();
    for (let i = 0; i < 200; i += 1) {
      addTo(backup, OLD + 10_000 + i, `old ${i}`, {
        chat: 'stranger',
        from: 'stranger',
        file: `f${i % 10}/${i}`,
      });
    }
    // The files cannot be moved: the last step of the transaction.
    writeFileSync(join(root, 'attachments.noindex'), '');
    assert.throws(run, /ENOTDIR|EEXIST/);
    assert.deepEqual(dump(), before);
    rmSync(join(root, 'attachments.noindex'));
    assert.strictEqual(run().added, 200);
    assertRowsStay(before);
    assert.lengthOf(
      readdirSync(join(root, 'attachments.noindex'), {
        recursive: true,
        withFileTypes: true,
      }).filter(it => it.isFile()),
      200
    );
  });

  it('aLargeBackupIntoALargeAccount', function (this: Mocha.Context) {
    this.timeout(120_000);
    const add = (side: Side, step: number) =>
      side.db.transaction(() => {
        for (let i = 1; i <= 20_000; i += step) {
          addTo(side, OLD + i * 1000, `message ${i} with some words`);
        }
      })();
    add(here, 2);
    createBackup();
    add(backup, 1);
    const start = performance.now();
    const { added, existing, skipped } = run();
    // eslint-disable-next-line no-console
    console.log(
      `      20000 messages, half of them new: ${Math.round(performance.now() - start)} ms`
    );
    assert.deepEqual([added, existing, skipped], [10_000, 10_000, 0]);
  });
});
