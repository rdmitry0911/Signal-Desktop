// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Makes the copied database of the official Signal Desktop ready for the export of a
// backup. What an account needs to log in is removed from it: even if the process that
// opens the copy could reach a server, it would be nobody there.

import SQL from '@signalapp/sqlcipher';

import { createLogger } from '../ts/logging/log.std.js';
import { ERR_INTERNAL, RpcError } from './SPPDispatcher.main.js';

const log = createLogger('historyDatabase');

/** Of this version. The migrations only load in the threads of the database. */
export const OUR_SCHEMA_VERSION = 1670;
/** The newest schema of Signal Desktop that was compared with ours: version 8.39.3. */
export const MAX_SCHEMA_VERSION = 1910;

/** Who the account is, and what opens and signs its backups. */
const IDENTITY_ITEMS = [
  'accountEntropyPool',
  'backupMediaRootKey',
  'identityKeyMap',
  'number_id',
  'pni',
  'profileKey',
  'uuid_id',
];

/** Everything else that a backup contains; see BackupExportStream. */
const CONTENT_ITEMS = [
  'auto-download-attachment-primary',
  'avatarUrl',
  'backupTier',
  'backupsSubscriberId',
  'backupsSubscriberOriginalTransactionId',
  'backupsSubscriberPurchaseToken',
  'blocked',
  'blocked-groups',
  'blocked-uuids',
  'callsUseLessDataSetting',
  'customColors',
  'defaultAutoBubbleColor',
  'defaultConversationColor',
  'defaultDimWallpaperInDarkMode',
  'defaultWallpaperPhotoPointer',
  'defaultWallpaperPreset',
  'displayBadgesOnProfile',
  'donorSubscriptionManuallyCancelled',
  'hasCompletedUsernameOnboarding',
  'hasKeyTransparencyDisabled',
  'hasSeenAdminDeleteEducationDialog',
  'hasSeenGroupStoryEducationSheet',
  'hasSetMyStoriesPrivacy',
  'hasStoriesDisabled',
  'hasViewedOnboardingStory',
  'keepMutedChatsArchived',
  'linkPreviews',
  'phoneNumberDiscoverability',
  'phoneNumberSharingMode',
  'pinnedConversationIds',
  'preferContactAvatars',
  'preferredReactionEmoji',
  'read-receipt-setting',
  'restoredBackupFirstAppVersion',
  'sealedSenderIndicators',
  'sent-media-quality',
  'storyViewReceiptsEnabled',
  'subscriberCurrencyCode',
  'subscriberId',
  'svrPin',
  'typingIndicators',
  'universalExpireTimer',
  'usernameLink',
  'usernameLinkColor',
];

/** Sessions, keys for them, and work that would be sent. Newer versions lack some. */
const REMOVED_TABLES = [
  'attachment_backup_jobs',
  'attachment_downloads',
  'backup_cdn_object_metadata',
  'groupSendCombinedEndorsement',
  'groupSendMemberEndorsement',
  'jobs',
  'kyberPreKeys',
  'kyberPreKey_triples',
  'linkedDevices',
  'preKeys',
  'sendLogMessageIds',
  'sendLogPayloads',
  'sendLogRecipients',
  'senderKeys',
  'sessions',
  'signedPreKeys',
  'syncTasks',
  'unprocessed',
];

export type HistoryDatabase = Readonly<{
  aci: string;
  accountEntropyPool: string;
  identityKey: { publicKey: Buffer; privateKey: Buffer };
  /** All, also those that a backup of Signal does not take. */
  messages: number;
  stories: number;
  /** Disappearing messages that a backup does not take. */
  shortLived: number;
  /** The messages are in a backup, but Signal leaves out their pictures. */
  viewOnce: number;
}>;

type Database = InstanceType<typeof SQL>;

function getItem(db: Database, id: string): unknown {
  const json = db
    .prepare('SELECT json FROM items WHERE id = ?', { pluck: true })
    .get<string>([id]);
  return json == null ? undefined : JSON.parse(json).value;
}

function setItem(db: Database, id: string, value: unknown): void {
  db.prepare('UPDATE items SET json = $json WHERE id = $id').run({
    id,
    json: JSON.stringify({ id, value }),
  });
}

const getText = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;

/** What the newer versions store in another way than this one reads. */
function convertNewerSchema(db: Database): void {
  // 1770: { serviceId | e164 | groupId, blockedAt }
  for (const [id, field] of [
    ['blocked', 'e164'],
    ['blocked-uuids', 'serviceId'],
    ['blocked-groups', 'groupId'],
  ] as const) {
    const value = getItem(db, id);
    if (Array.isArray(value)) {
      setItem(
        db,
        id,
        value.map(it => (typeof it === 'object' && it ? it[field] : it))
      );
    }
  }
  // 1790: the opposite
  db.exec(`
    UPDATE conversations
    SET json = json_set(json, '$.dontNotifyForMentionsIfMuted', json('true'))
    WHERE json ->> '$.notifyForMentionsIfMuted' = 0;
  `);
  // 1870: in a column
  const columns = db
    .prepare("SELECT name FROM pragma_table_info('conversations')", {
      pluck: true,
    })
    .all<string>();
  if (columns.includes('bubbleColorPreset')) {
    db.exec(`
      UPDATE conversations
      SET json = json_set(json, '$.conversationColor', bubbleColorPreset)
      WHERE bubbleColorPreset IS NOT NULL;
    `);
  }
  // 1900: an address, and not only its path
  const avatarUrl = getText(getItem(db, 'avatarUrl'));
  if (avatarUrl && URL.canParse(avatarUrl)) {
    setItem(db, 'avatarUrl', new URL(avatarUrl).pathname.slice(1));
  }
}

function removeCredentials(db: Database): void {
  // Nothing of it stays in the free pages either.
  db.pragma('secure_delete = ON');
  const tables = new Set(
    db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'", {
        pluck: true,
      })
      .all<string>()
  );
  for (const table of REMOVED_TABLES) {
    if (tables.has(table)) {
      db.exec(`DELETE FROM ${table}`);
    }
  }
  const kept = [...IDENTITY_ITEMS, ...CONTENT_ITEMS];
  db.prepare(
    `DELETE FROM items WHERE id NOT IN (${kept.map(() => '?').join()})`
  ).run(kept);
}

function getAccount(
  db: Database
): Pick<HistoryDatabase, 'aci' | 'accountEntropyPool' | 'identityKey'> {
  const aci = getText(getItem(db, 'uuid_id'))?.split('.')[0];
  const accountEntropyPool = getText(getItem(db, 'accountEntropyPool'));
  const keys = getItem(db, 'identityKeyMap') as
    | Record<string, { pubKey: string; privKey: string } | undefined>
    | undefined;
  const key = aci ? keys?.[aci] : undefined;
  if (!aci || !accountEntropyPool || !key) {
    throw new RpcError(
      ERR_INTERNAL,
      'Signal Desktop on this computer is not linked, or it does not have the ' +
        'backup key of the account yet. Open it, wait until it is connected, ' +
        'quit it and try again.'
    );
  }
  return {
    aci,
    accountEntropyPool,
    identityKey: {
      publicKey: Buffer.from(key.pubKey, 'base64'),
      privateKey: Buffer.from(key.privKey, 'base64'),
    },
  };
}

function countMessages(
  db: Database
): Pick<HistoryDatabase, 'messages' | 'stories' | 'shortLived' | 'viewOnce'> {
  // The same limits as in `expiresTooSoonForBackup` and `#toChatItem`: one day.
  const counts = db
    .prepare(
      `SELECT count(*) AS messages,
        count(*) FILTER (WHERE type IS 'story') AS stories,
        count(*) FILTER (WHERE type IS NOT 'story' AND expireTimer > 0 AND (
          expireTimer <= 86400 OR
          expirationStartTimestamp + expireTimer * 1000 <= $now + 86400000
        )) AS shortLived,
        count(*) FILTER (
          WHERE isViewOnce = 1 AND isErased IS NOT 1
        ) AS viewOnce
      FROM messages`
    )
    .get<{
      messages: number;
      stories: number;
      shortLived: number;
      viewOnce: number;
    }>({
      now: Date.now(),
    });
  return counts ?? { messages: 0, stories: 0, shortLived: 0, viewOnce: 0 };
}

/** Changes the copy at `path`. Afterwards it is one file, without a log beside it. */
export function prepareHistoryDatabase(
  path: string,
  key: string
): HistoryDatabase {
  const db = new SQL(path);
  try {
    db.pragma(`key = "x'${key}'"`);
    // Nobody needs this copy after a crash. To make it safe, the disk would first write
    // all the files that were just copied, and this process would wait for that.
    db.pragma('synchronous = OFF');
    db.pragma('journal_mode = DELETE');
    const version = Number(db.pragma('user_version', { simple: true }));
    if (version > MAX_SCHEMA_VERSION) {
      throw new RpcError(
        ERR_INTERNAL,
        'Signal Desktop on this computer is newer than this version of Rinq ' +
          `knows (${version}, up to ${MAX_SCHEMA_VERSION}). Update Rinq, then ` +
          'try again.'
      );
    }
    db.initTokenizer(); // for the triggers
    const account = getAccount(db);
    db.transaction(() => {
      removeCredentials(db);
      if (version > OUR_SCHEMA_VERSION) {
        // The differences were checked up to the limit above: with these changes, what
        // this version reads is all there.
        convertNewerSchema(db);
        db.pragma(`user_version = ${OUR_SCHEMA_VERSION}`);
      }
    })();
    return { ...account, ...countMessages(db) };
  } catch (error) {
    if (error instanceof RpcError) {
      throw error;
    }
    log.warn(`cannot prepare the copy: ${String(error)}`);
    throw new RpcError(ERR_INTERNAL, 'the messages of Signal do not open');
  } finally {
    db.close();
  }
}
