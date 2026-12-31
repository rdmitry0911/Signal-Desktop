// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A change of a group, or a notice that every device writes down with its own time. So
 * only what it says tells whether two are the same.
 */
export type HistoryEvent = Readonly<{
  /** In the form of a backup, without who made a change of a group. */
  content: string;
  /** Service id or phone number. */
  author: string;
  /** By change of a group: who made it, or null if the device does not know. */
  editors: Readonly<Record<string, string | null>>;
  /** Twice at the same time is not a mistake. */
  canRepeat: boolean;
}>;

/** By id of the message. Null: it is known by its time, as other messages. */
export type HistoryEvents = Readonly<Record<string, HistoryEvent | null>>;

export type MergeHistoryOptions = Readonly<{
  /** A profile with nothing but the backup; see app/IsolatedBackup.main.ts. */
  profileDir: string;
  /** Opens its database. */
  key: string;
  attachmentsDir: string;
  ourAci: string;
  now: number;
  /** Of the messages that are here. */
  events: HistoryEvents;
}>;

/** As in the items of the database. */
export type Blocked<Field extends string> = Readonly<
  Record<Field, string> & { blockedAt?: number }
>;

export type MergedHistory = Readonly<{
  type: 'merged';
  /** Messages. One with edits is one message. */
  added: number;
  existing: number;
  /** Expired, or twice in the backup. */
  skipped: number;
  newConversationIds: ReadonlyArray<string>;
  /** They exist here and have got messages. */
  changedConversations: ReadonlyArray<
    Readonly<{
      id: string;
      /** For a chat that was not in the list. */
      shown?: Readonly<{ active_at: number; isArchived?: boolean }>;
    }>
  >;
  blocked: Readonly<{
    numbers: ReadonlyArray<Blocked<'e164'>>;
    serviceIds: ReadonlyArray<Blocked<'serviceId'>>;
    groupIds: ReadonlyArray<Blocked<'groupId'>>;
  }>;
}>;

export type MergeHistoryResult =
  | MergedHistory
  /** Nothing was done. These have to be in `events`. */
  | Readonly<{ type: 'unknown-events'; messageIds: ReadonlyArray<string> }>;

/** Written into the profile by the process that reads the backup. */
export const HISTORY_EVENTS_FILE = 'events.json';
