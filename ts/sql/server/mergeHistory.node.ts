// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

/* eslint-disable max-classes-per-file */

// Adds the messages of a backup to an account that has messages already. Signal's own
// importer has put the backup into a database of its own before; see
// app/IsolatedBackup.main.ts. What is here stays as it is. In the backup, these are the
// same as here:
//
// - messages of the same author with the same time in the same chat, by any of the
//   versions of an edited message
// - calls with the same id in the same chat
// - new timers of a direct chat with the same time, whoever has set them
// - changes of a group and notices that say the same, at most one hour apart. They are
//   paired one to one, the closest first. In doubt the one of the backup is added.
//
// All of it is one transaction. Who writes to the database meanwhile waits for its end.
// The rules are the same on Android.

import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';

import {
  HISTORY_EVENTS_FILE,
  type Blocked,
  type HistoryEvent,
  type HistoryEvents,
  type MergedHistory,
  type MergeHistoryOptions,
  type MergeHistoryResult,
} from '../../types/HistoryMerge.std.ts';
import { ReadStatus } from '../../messages/MessageReadStatus.std.ts';
import { SeenStatus } from '../../MessageSeenStatus.std.ts';
import type { WritableDB } from '../Interface.std.ts';

const MAX_EVENT_DISTANCE = 60 * 60 * 1000;

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** What the window has to look at. Others are never events. */
const MAY_BE_EVENT = `(
  type NOT IN ('incoming', 'outgoing', 'story', 'call-history') OR
  (type IN ('incoming', 'outgoing') AND (
    json ->> '$.flags' IS NOT NULL OR
    json ->> '$.group_update' IS NOT NULL OR
    json ->> '$.supportedVersionAtReceive' IS NOT NULL
  ))
)`;

/** Settings of a chat stay with the device, also trust. */
const NOT_ADDED = [
  'autoBubbleColor',
  'conversationColor',
  'customColor',
  'customColorId',
  'dimWallpaperInDarkMode',
  'expireTimer',
  'isPinned',
  'markedUnread',
  'muteExpiresAt',
  'needsStorageServiceSync',
  'notifyForCallsIfMuted',
  'notifyForMentionsIfMuted',
  'notifyForRepliesIfMuted',
  'storageID',
  'storageUnknownFields',
  'storageVersion',
  'unreadCount',
  'unreadMentionsCount',
  'verified',
  'wallpaperPhotoPointerBase64',
  'wallpaperPreset',
];

/** Names our claim on the files. */
const REUSE_TOKEN = 'mergeHistory';

const FILE_COLUMNS = [
  'path',
  'thumbnailPath',
  'screenshotPath',
  'backupThumbnailPath',
] as const;

type Schema = 'main' | 'backup';

type Conversation = Readonly<{
  id: string;
  type: 'private' | 'group';
  serviceId?: string;
  pni?: string;
  e164?: string;
  groupId?: string;
  active_at?: number | null;
  isArchived?: boolean;
  messagesDeleted?: boolean;
}>;

type Row = Readonly<{
  id: string;
  type: string;
  sent_at: number;
  received_at: number;
  source: string | null;
  sourceServiceId: string | null;
  expireTimer: number | null;
  expirationStartTimestamp: number | null;
  callId: string | null;
  isTimerChange: 0 | 1;
  newTimer: number | null;
  /** JSON: the times of all versions of an edited message. */
  versions: string;
}>;

type Added = Readonly<{ row: Row; sentAt: number; receivedAt: number }>;

const isAci = (it: string | undefined): it is string =>
  it != null && !it.startsWith('PNI:');

class Side {
  readonly byId = new Map<string, Conversation>();
  readonly #byIdentifier = new Map<string, Conversation>();

  constructor(
    private readonly db: WritableDB,
    private readonly schema: Schema
  ) {
    const rows = db
      .prepare(`SELECT json FROM ${schema}.conversations`, { pluck: true })
      .all<string>();
    for (const json of rows) {
      const conversation: Conversation = JSON.parse(json);
      this.byId.set(conversation.id, conversation);
      const { serviceId, pni, e164, groupId } = conversation;
      for (const identifier of [serviceId, pni, e164, groupId]) {
        if (identifier) {
          this.#byIdentifier.set(identifier, conversation);
        }
      }
    }
  }

  find(identifier: string | null | undefined): Conversation | undefined {
    return identifier ? this.#byIdentifier.get(identifier) : undefined;
  }

  getMessages(conversationId: string): Array<Row> {
    return this.db
      .prepare(
        `SELECT id, type, sent_at, received_at, source, sourceServiceId,
          expireTimer, expirationStartTimestamp,
          json ->> '$.callId' AS callId,
          json -> '$.expirationTimerUpdate' IS NOT NULL AS isTimerChange,
          json ->> '$.expirationTimerUpdate.expireTimer' AS newTimer,
          (
            SELECT json_group_array(value ->> '$.timestamp')
            FROM json_each(messages.json, '$.editHistory')
          ) AS versions
        FROM ${this.schema}.messages
        WHERE conversationId = $conversationId AND type IS NOT 'story'
        ORDER BY received_at, sent_at, rowid`
      )
      .all<Row>({ conversationId });
  }
}

function getColumns(db: WritableDB, table: string): Array<string> {
  return db
    .prepare(
      `SELECT name FROM main.pragma_table_xinfo('${table}') WHERE hidden = 0`,
      { pluck: true }
    )
    .all<string>();
}

/** Copies one row or more, with other values in some columns. */
function prepareCopy(
  db: WritableDB,
  table: string,
  changes: Readonly<Record<string, string>>,
  where: string
) {
  const columns = getColumns(db, table).filter(it => it !== 'rowid');
  return db.prepare(
    `INSERT INTO main.${table} (${columns.join()})
    SELECT ${columns.map(it => changes[it] ?? it).join()}
    FROM backup.${table} WHERE ${where}`
  );
}

/** Another device does not always know who it was. */
function sayTheSame(a: HistoryEvent, b: HistoryEvent): boolean {
  return (
    a.content === b.content &&
    Object.entries(a.editors).every(([change, editor]) => {
      const other = b.editors[change];
      return editor == null || other == null || editor === other;
    })
  );
}

/** The ones of the backup that are here. Each one here stands only for one. */
function pairEvents(
  ofBackup: ReadonlyArray<[Row, HistoryEvent]>,
  here: ReadonlyArray<[Row, HistoryEvent]>
): Set<Row> {
  const pairs = ofBackup.flatMap(([row, event]) =>
    here
      .filter(([, other]) => sayTheSame(event, other))
      .map(([other]) => ({
        row,
        other,
        distance: Math.abs(row.sent_at - other.sent_at),
      }))
      .filter(({ distance }) => distance <= MAX_EVENT_DISTANCE)
  );
  const known = new Set<Row>();
  const used = new Set<Row>();
  for (const { row, other } of pairs.toSorted(
    (a, b) => a.distance - b.distance
  )) {
    if (!known.has(row) && !used.has(other)) {
      known.add(row);
      used.add(other);
    }
  }
  return known;
}

function groupByContent(
  events: ReadonlyArray<[Row, HistoryEvent]>
): Map<string, Array<[Row, HistoryEvent]>> {
  const groups = new Map<string, Array<[Row, HistoryEvent]>>();
  for (const entry of events) {
    const { content } = entry[1];
    const group = groups.get(content);
    if (group) {
      group.push(entry);
    } else {
      groups.set(content, [entry]);
    }
  }
  return groups;
}

class HistoryMerge {
  readonly #here: Side;
  readonly #backup: Side;
  readonly #backupEvents: HistoryEvents;
  /** By id in the backup. The new ones keep it. */
  readonly #ids = new Map<string, string>();
  readonly #neededIds = new Set<string>();
  readonly #calls: Set<string>;
  readonly #changed: Array<MergedHistory['changedConversations'][number]> = [];
  readonly #files = new Set<string>();
  readonly #statements: Record<
    'message' | 'attachments' | 'edits' | 'call',
    ReturnType<WritableDB['prepare']>
  >;
  #added = 0;
  #existing = 0;
  #skipped = 0;

  constructor(
    private readonly db: WritableDB,
    private readonly options: MergeHistoryOptions
  ) {
    this.#here = new Side(db, 'main');
    this.#backup = new Side(db, 'backup');
    this.#backupEvents = JSON.parse(
      readFileSync(join(options.profileDir, HISTORY_EVENTS_FILE), 'utf8')
    );
    for (const conversation of this.#backup.byId.values()) {
      const same = this.#findHere(conversation);
      if (same) {
        this.#ids.set(conversation.id, same.id);
      }
    }
    this.#calls = new Set(
      db
        .prepare('SELECT callId FROM main.callsHistory', { pluck: true })
        .all<string>()
    );
    this.#statements = {
      message: prepareCopy(
        db,
        'messages',
        {
          conversationId: '$conversationId',
          expirationStartTimestamp: '$expirationStartTimestamp',
          hasUnreadPollVotes: '0',
          json: '$json',
          readStatus: `CASE WHEN readStatus = ${ReadStatus.Unread} THEN ${ReadStatus.Read} ELSE readStatus END`,
          received_at: '$receivedAt',
          seenStatus: `CASE WHEN seenStatus = ${SeenStatus.Unseen} THEN ${SeenStatus.Seen} ELSE seenStatus END`,
          sent_at: '$sentAt',
          timestamp:
            'CASE WHEN timestamp = sent_at THEN $sentAt ELSE timestamp END',
        },
        'id = $id'
      ),
      attachments: prepareCopy(
        db,
        'message_attachments',
        { conversationId: '$conversationId', localBackupPath: 'NULL' },
        'messageId = $id'
      ),
      edits: prepareCopy(
        db,
        'edited_messages',
        {
          conversationId: '$conversationId',
          readStatus: `${ReadStatus.Read}`,
        },
        'messageId = $id'
      ),
      call: prepareCopy(db, 'callsHistory', {}, 'callId = $callId'),
    };
  }

  /** A number can go to another person: it counts only if nothing speaks against it. */
  #findHere({
    type,
    groupId,
    serviceId,
    pni,
    e164,
  }: Conversation): Conversation | undefined {
    if (type === 'group') {
      return this.#here.find(groupId);
    }
    if (isAci(serviceId)) {
      const same = this.#here.find(serviceId);
      if (same) {
        return same;
      }
    }
    for (const identifier of [pni ?? serviceId, e164]) {
      const other = this.#here.find(identifier);
      if (other && !(isAci(serviceId) && isAci(other.serviceId))) {
        return other;
      }
    }
    return undefined;
  }

  // -- Before anything is written --

  /** In chats of which the backup has events, too. */
  findUnknownEvents(): Array<string> {
    const chats = this.db
      .prepare('SELECT DISTINCT conversationId FROM backup.messages', {
        pluck: true,
      })
      .all<string>();
    const statement = this.db.prepare(
      `SELECT id FROM main.messages
      WHERE conversationId = $id AND ${MAY_BE_EVENT}`,
      { pluck: true }
    );
    return chats
      .flatMap(it => {
        const id = this.#ids.get(it);
        return id ? statement.all<string>({ id }) : [];
      })
      .filter(it => !(it in this.options.events));
  }

  /** From the search for files that no message has, if it runs at the moment. */
  protectFiles(): void {
    for (const column of FILE_COLUMNS) {
      this.db.exec(
        `INSERT OR REPLACE INTO main.attachments_protected_from_deletion
          (path, reuseToken)
        SELECT ${column}, '${REUSE_TOKEN}' FROM backup.message_attachments
        WHERE ${column} IS NOT NULL`
      );
    }
  }

  unprotectFiles(): void {
    this.db.exec(
      `DELETE FROM main.attachments_protected_from_deletion
      WHERE reuseToken = '${REUSE_TOKEN}'`
    );
  }

  // -- The transaction --

  run(): MergedHistory {
    const chats = this.db
      .prepare(
        `SELECT DISTINCT conversationId FROM backup.messages
        ORDER BY conversationId`,
        { pluck: true }
      )
      .all<string>();
    const newChats = new Set<string>();
    for (const chat of chats) {
      this.#addChat(chat, newChats);
    }
    const newLinks = this.#addCallLinks();
    this.#addCallsOfLinks(newLinks);
    const { newConversationIds, blocked } = this.#addConversations();
    this.#addPins(newChats);
    this.#moveFiles();
    return {
      type: 'merged',
      added: this.#added,
      existing: this.#existing,
      skipped: this.#skipped,
      newConversationIds,
      changedConversations: this.#changed,
      blocked,
    };
  }

  #addChat(backupChatId: string, newChats: Set<string>): void {
    const ofBackup = this.#backup.byId.get(backupChatId);
    if (!ofBackup) {
      return;
    }
    const chatId = this.#ids.get(backupChatId) ?? backupChatId;
    const here = this.#here.byId.get(chatId);
    const messages = this.#chooseMessages(
      ofBackup,
      this.#backup.getMessages(backupChatId),
      here ? this.#here.getMessages(chatId) : []
    );
    if (messages.length === 0) {
      return;
    }
    for (const message of messages) {
      this.#addMessage(chatId, message);
    }
    this.#added += messages.length;

    const isInList = here?.active_at != null;
    if (!here || (!isInList && !here.messagesDeleted)) {
      newChats.add(backupChatId);
    }
    if (!here) {
      this.#neededIds.add(backupChatId);
      return;
    }
    if (isInList || ofBackup.active_at == null) {
      this.#changed.push({ id: chatId });
      return;
    }
    const shown = {
      active_at: ofBackup.active_at,
      ...(!here.messagesDeleted && {
        isArchived: ofBackup.isArchived ?? false,
      }),
    };
    this.db
      .prepare(
        `UPDATE main.conversations
        SET active_at = $activeAt, json = json_patch(json, $shown)
        WHERE id = $id`
      )
      .run({
        id: chatId,
        activeAt: shown.active_at,
        shown: JSON.stringify(shown),
      });
    this.#changed.push({ id: chatId, shown });
  }

  /** The id here, or what the backup or this database calls somebody unknown. */
  #resolve(side: Side, identifier: string | null): string {
    const id = side.find(identifier)?.id;
    return (id && (this.#ids.get(id) ?? id)) ?? identifier ?? '';
  }

  #getAuthor(side: Side, chat: Conversation, row: Row): string {
    const source = row.sourceServiceId ?? row.source;
    if (row.type === 'incoming' && chat.type === 'private') {
      return this.#ids.get(chat.id) ?? chat.id;
    }
    return this.#resolve(
      side,
      row.type === 'outgoing' || source == null ? this.options.ourAci : source
    );
  }

  #chooseMessages(
    chat: Conversation,
    ofBackup: ReadonlyArray<Row>,
    here: ReadonlyArray<Row>
  ): Array<Added> {
    const { now, events: hereEvents } = this.options;
    const getVersions = (row: Row): Set<number> =>
      new Set([row.sent_at, ...(JSON.parse(row.versions) as Array<number>)]);
    const isTimer = (row: Row) =>
      chat.type === 'private' && row.isTimerChange === 1;
    // A text and a call of the same time are not the same.
    const getKeys = (side: Side, row: Row): Array<string> =>
      isTimer(row)
        ? [`timer ${row.newTimer ?? 0} ${row.sent_at}`]
        : [...getVersions(row)].map(
            it =>
              `${row.type === 'call-history'} ${this.#getAuthor(side, chat, row)} ${it}`
          );

    const known = new Set<string>();
    const taken = new Set<string>();
    const calls = new Set<string>();
    const eventsHere: Array<[Row, HistoryEvent]> = [];
    for (const row of here) {
      const event = hereEvents[row.id];
      if (event) {
        eventsHere.push([row, event]);
        taken.add(`${this.#resolve(this.#here, event.author)} ${row.sent_at}`);
      } else {
        getKeys(this.#here, row).forEach(it => known.add(it));
        taken.add(`${this.#getAuthor(this.#here, chat, row)} ${row.sent_at}`);
      }
      if (row.callId) {
        calls.add(row.callId);
      }
    }

    const added = new Array<Added>();
    const getReceivedAt = createPlaces(here);
    /** `place` is what can be there only once at a time. */
    const add = (row: Row, place: string, canMove: boolean) => {
      let sentAt = row.sent_at;
      while (canMove && taken.has(`${place} ${sentAt}`)) {
        sentAt -= 1;
      }
      taken.add(`${place} ${sentAt}`);
      added.push({ row, sentAt, receivedAt: getReceivedAt(sentAt) });
    };

    const seen = new Set<string>();
    const events: Array<[Row, HistoryEvent]> = [];
    for (const row of ofBackup) {
      const event = this.#backupEvents[row.id];
      if (event) {
        const { content, author, editors, canRepeat } = event;
        const key = JSON.stringify([content, author, editors, row.sent_at]);
        if (!canRepeat && seen.has(key)) {
          this.#skipped += 1;
        } else {
          seen.add(key);
          events.push([row, event]);
        }
        continue;
      }
      // The others have an id that the importer made up.
      const callId =
        row.callId && /^\d+$/.test(row.callId) ? row.callId : undefined;
      const keys = callId ? [`call ${callId}`] : getKeys(this.#backup, row);
      const isKnown = callId
        ? calls.has(callId) || this.#calls.has(callId)
        : keys.some(it => known.has(it));
      const { expireTimer, expirationStartTimestamp: start } = row;
      if (isKnown) {
        this.#existing += 1;
      } else if (
        (expireTimer && start && start + expireTimer * 1000 <= now) ||
        (!isTimer(row) && keys.some(it => seen.has(it)))
      ) {
        this.#skipped += 1;
      } else {
        keys.forEach(it => seen.add(it));
        add(
          row,
          isTimer(row)
            ? `timer ${row.newTimer ?? 0}`
            : this.#getAuthor(this.#backup, chat, row),
          isTimer(row)
        );
      }
    }

    const contentsHere = groupByContent(eventsHere);
    for (const [content, group] of groupByContent(events)) {
      const pairs = pairEvents(group, contentsHere.get(content) ?? []);
      for (const [row, { author }] of group) {
        if (pairs.has(row)) {
          this.#existing += 1;
        } else {
          add(row, this.#resolve(this.#backup, author), true);
        }
      }
    }
    return added;
  }

  #addMessage(
    conversationId: string,
    { row, sentAt, receivedAt }: Added
  ): void {
    const { id, type, callId, expireTimer } = row;
    const original = this.db
      .prepare('SELECT json FROM backup.messages WHERE id = $id', {
        pluck: true,
      })
      .get<string>({ id });
    let json = this.#adoptIds(original ?? '{}');
    if (json.includes('"editHistory"')) {
      const message = JSON.parse(json);
      message.editHistory = message.editHistory?.map((it: object) => ({
        ...it,
        readStatus: ReadStatus.Read,
        received_at: receivedAt,
      }));
      if (message.editMessageReceivedAt) {
        message.editMessageReceivedAt = receivedAt;
      }
      json = JSON.stringify(message);
    }
    this.#needPeople(json);
    this.#needPerson(row.sourceServiceId ?? row.source);

    const isDirected = type === 'incoming' || type === 'outgoing';
    this.#statements.message.run({
      id,
      json,
      conversationId,
      sentAt,
      receivedAt,
      expirationStartTimestamp:
        row.expirationStartTimestamp ??
        (isDirected && expireTimer ? this.options.now : null),
    });
    this.#statements.attachments.run({ id, conversationId });
    this.#statements.edits.run({ id, conversationId });
    if (callId && !this.#calls.has(callId)) {
      this.#statements.call.run({ callId });
      this.#calls.add(callId);
    }
    const files = this.db
      .prepare(
        `SELECT ${FILE_COLUMNS.join()} FROM backup.message_attachments
        WHERE messageId = $id`
      )
      .all<Record<string, string | null>>({ id });
    for (const path of files.flatMap(it => Object.values(it))) {
      if (path) {
        this.#files.add(path);
      }
    }
  }

  // -- People, groups and calls --

  #adoptIds(json: string): string {
    return json.replace(UUID, it => this.#ids.get(it) ?? it);
  }

  #needPerson(identifier: string | null): void {
    const conversation =
      this.#backup.find(identifier) ??
      (identifier ? this.#backup.byId.get(identifier) : undefined);
    if (conversation && !this.#ids.has(conversation.id)) {
      this.#neededIds.add(conversation.id);
    }
  }

  #needPeople(json: string): void {
    for (const [uuid] of json.matchAll(UUID)) {
      this.#needPerson(uuid);
    }
  }

  #addConversations(): Pick<MergedHistory, 'newConversationIds' | 'blocked'> {
    const { db } = this;
    const getConversation = db.prepare(
      'SELECT json FROM backup.conversations WHERE id = $id',
      { pluck: true }
    );
    const addConversation = prepareCopy(
      db,
      'conversations',
      {
        json: '$json',
        e164: '$e164',
        expireTimerVersion: '1',
        // Settings again; the second one is a row of the other database.
        bubbleColorPreset: 'NULL',
        customChatColorId: 'NULL',
      },
      'id = $id'
    );
    const addIdentityKey = db.prepare(
      `INSERT OR IGNORE INTO main.identityKeys (id, json)
      SELECT id, json_set(json, '$.verified', 0) FROM backup.identityKeys
      WHERE id = $serviceId`
    );
    const added = new Array<Conversation>();
    // The set grows: a group needs its members.
    for (const id of this.#neededIds) {
      const conversation = JSON.parse(
        this.#adoptIds(getConversation.get<string>({ id }) ?? '{}')
      );
      if (conversation.type === 'group') {
        this.#needPeople(JSON.stringify(conversation));
      }
      for (const name of NOT_ADDED) {
        delete conversation[name];
      }
      conversation.expireTimerVersion = 1;
      conversation.unreadCount = 0;
      if (this.#here.find(conversation.e164)) {
        delete conversation.e164;
      }
      if (this.#here.find(conversation.pni)) {
        delete conversation.pni;
      }
      addConversation.run({
        id,
        json: JSON.stringify(conversation),
        e164: conversation.e164 ?? null,
      });
      if (conversation.serviceId) {
        addIdentityKey.run({ serviceId: conversation.serviceId });
      }
      added.push(conversation);
    }
    const block = <Field extends string>(
      item: string,
      field: Field,
      identifiers: ReadonlyArray<string | undefined>
    ) => this.#addBlocked(item, field, new Set(identifiers));
    return {
      newConversationIds: added.map(it => it.id),
      blocked: {
        numbers: block(
          'blocked',
          'e164',
          added.map(it => it.e164)
        ),
        serviceIds: block(
          'blocked-uuids',
          'serviceId',
          added.map(it => it.serviceId)
        ),
        groupIds: block(
          'blocked-groups',
          'groupId',
          added.map(it => it.groupId)
        ),
      },
    };
  }

  /** Of the new ones. Otherwise a blocked person could write again. */
  #addBlocked<Field extends string>(
    id: string,
    field: Field,
    added: ReadonlySet<unknown>
  ): Array<Blocked<Field>> {
    const [here = [], ofBackup = []] = (['main', 'backup'] as const).map(
      schema => {
        const json = this.db
          .prepare(`SELECT json FROM ${schema}.items WHERE id = $id`, {
            pluck: true,
          })
          .get<string>({ id });
        const value = json == null ? [] : JSON.parse(json).value;
        return (Array.isArray(value) ? value : []) as Array<Blocked<Field>>;
      }
    );
    const known = new Set(here.map(it => it[field]));
    const blocked = ofBackup.filter(
      it => added.has(it[field]) && !known.has(it[field])
    );
    if (blocked.length > 0) {
      this.db
        .prepare(
          'INSERT OR REPLACE INTO main.items (id, json) VALUES ($id, $json)'
        )
        .run({
          id,
          json: JSON.stringify({ id, value: [...here, ...blocked] }),
        });
    }
    return blocked;
  }

  #addCallLinks(): Set<string> {
    const { db } = this;
    const isNew = `deleted = 0 AND
      roomId NOT IN (SELECT roomId FROM main.callLinks) AND
      roomId NOT IN (SELECT roomId FROM main.defunctCallLinks)`;
    const roomIds = db
      .prepare(`SELECT roomId FROM backup.callLinks WHERE ${isNew}`, {
        pluck: true,
      })
      .all<string>();
    prepareCopy(
      db,
      'callLinks',
      {
        storageID: 'NULL',
        storageVersion: 'NULL',
        storageUnknownFields: 'NULL',
        storageNeedsSync: '0',
      },
      isNew
    ).run();
    return new Set(roomIds);
  }

  #addCallsOfLinks(newLinks: ReadonlySet<string>): void {
    const calls = this.db
      .prepare(
        `SELECT callId, peerId FROM backup.callsHistory
        WHERE mode = 'Adhoc' AND
          peerId IN (SELECT roomId FROM main.callLinks WHERE deleted = 0)`
      )
      .all<{ callId: string; peerId: string }>();
    for (const { callId, peerId } of calls) {
      // Any other id is of an entry for a link that nobody has used.
      const isCall = /^\d+$/.test(callId);
      if (!this.#calls.has(callId) && (isCall || newLinks.has(peerId))) {
        this.#statements.call.run({ callId });
        this.#calls.add(callId);
      }
    }
  }

  #addPins(newChats: ReadonlySet<string>): void {
    const pins = this.db
      .prepare(
        `SELECT conversationId, messageId, pinnedAt, expiresAt
        FROM backup.pinnedMessages
        WHERE messageId IN (SELECT id FROM main.messages)
        ORDER BY id`
      )
      .all<{
        conversationId: string;
        messageId: string;
        pinnedAt: number;
        expiresAt: number | null;
      }>();
    const add = this.db.prepare(
      `INSERT INTO main.pinnedMessages
        (conversationId, messageId, pinnedAt, expiresAt)
      VALUES ($conversationId, $messageId, $pinnedAt, $expiresAt)`
    );
    for (const pin of pins) {
      if (newChats.has(pin.conversationId)) {
        const id = pin.conversationId;
        add.run({ ...pin, conversationId: this.#ids.get(id) ?? id });
      }
    }
  }

  /**
   * Before the end of the transaction: files without messages do no harm, but messages
   * without their files would.
   */
  #moveFiles(): void {
    const from = join(this.options.profileDir, 'attachments.noindex');
    const to = this.options.attachmentsDir;
    const directories = new Set<string>();
    for (const path of this.#files) {
      const source = join(from, path);
      if (existsSync(source)) {
        const directory = dirname(join(to, path));
        if (!directories.has(directory)) {
          mkdirSync(directory, { recursive: true });
          directories.add(directory);
        }
        renameSync(source, join(to, path));
      }
    }
  }
}

/** Chats are sorted by the time of arrival. An added one follows the last older one. */
function createPlaces(here: ReadonlyArray<Row>): (sentAt: number) => number {
  const places = here.toSorted((a, b) => a.sent_at - b.sent_at);
  return sentAt => {
    let low = 0;
    let high = places.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if ((places[middle]?.sent_at ?? 0) <= sentAt) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    const older = places[low - 1];
    return older
      ? older.received_at
      : Math.min(sentAt, places[0]?.received_at ?? sentAt);
  };
}

export function mergeHistory(
  db: WritableDB,
  options: MergeHistoryOptions
): MergeHistoryResult {
  db.prepare('ATTACH DATABASE $path AS backup KEY $key').run({
    path: join(options.profileDir, 'sql', 'db.sqlite'),
    key: `x'${options.key}'`,
  });
  try {
    const merge = new HistoryMerge(db, options);
    const messageIds = merge.findUnknownEvents();
    if (messageIds.length > 0) {
      return { type: 'unknown-events', messageIds };
    }
    merge.protectFiles();
    try {
      return db.transaction(() => merge.run())();
    } finally {
      merge.unprotectFiles();
    }
  } finally {
    db.exec('DETACH DATABASE backup');
  }
}
