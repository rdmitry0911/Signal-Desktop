// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Adds the messages of a backup of this account to those that are here, see
// ts/sql/server/mergeHistory.node.ts. Nothing is sent, and nobody is notified.

import { join } from 'node:path';

import lodash from 'lodash';

import { createLogger } from '../logging/log.std.js';
import { DataReader, DataWriter } from '../sql/Client.preload.js';
import { getSelectedConversationId } from '../state/selectors/nav.std.js';
import { signalProtocolStore } from '../SignalProtocolStore.preload.js';
import { itemStorage } from '../textsecure/Storage.preload.js';
import type {
  HistoryEvent,
  HistoryEvents,
  MergedHistory,
} from '../types/HistoryMerge.std.js';
import type { ServiceIdString } from '../types/ServiceId.std.js';
import * as Errors from '../types/errors.std.js';
import { strictAssert } from '../util/assert.std.js';
import { BackupExportStream } from './backups/export.preload.js';
import type { OnProgressCallback } from './backups/types.std.js';
import { update as updateExpiringMessages } from './expiringMessagesDeletion.preload.js';

const { chunk } = lodash;

const log = createLogger('mergeHistory');

const CHUNK_SIZE = 500;

/** Null for a message that is not an event, or cannot be read. */
export async function describeEvents(
  messageIds: ReadonlyArray<string>
): Promise<HistoryEvents> {
  const exporter = new BackupExportStream({
    type: 'local-encrypted',
    abortSignal: new AbortController().signal,
  });
  const aboutMe = {
    aci: itemStorage.user.getCheckedAci(),
    pni: itemStorage.user.getPni(),
    e164: itemStorage.user.getNumber(),
  };
  const events: Record<string, HistoryEvent | null> = {};
  for (const ids of chunk(messageIds, CHUNK_SIZE)) {
    for (const id of ids) {
      events[id] = null;
    }
    // eslint-disable-next-line no-await-in-loop
    for (const message of await DataReader.getMessagesById(ids)) {
      try {
        events[message.id] =
          // eslint-disable-next-line no-await-in-loop
          (await exporter.describeEvent(message, aboutMe)) ?? null;
      } catch (error) {
        log.warn('unknown event', Errors.toLogFormat(error));
      }
    }
  }
  return events;
}

/** The database is ready. The window has the old state of it. */
async function refresh(merged: MergedHistory): Promise<void> {
  const { ConversationController } = window;
  for (const id of merged.newConversationIds) {
    // eslint-disable-next-line no-await-in-loop
    const attributes = await DataReader.getConversationById(id);
    if (attributes && !ConversationController.get(id)) {
      ConversationController.dangerouslyCreateAndAdd(attributes);
    }
  }
  await signalProtocolStore.hydrateCaches();
  const { numbers, serviceIds, groupIds } = merged.blocked;
  const { blocked } = itemStorage;
  await Promise.all([
    ...numbers.map(it => blocked.addBlockedNumber(it)),
    ...serviceIds.map(it => blocked.addBlockedServiceId(it as ServiceIdString)),
    ...groupIds.map(it => blocked.addBlockedGroup(it)),
  ]);
  // Somebody new could have written meanwhile.
  await ConversationController.checkForConflicts();

  const selectedConversationId = getSelectedConversationId(
    window.reduxStore.getState()
  );
  const changed = [
    ...merged.newConversationIds.map(id => ({ id, shown: undefined })),
    ...merged.changedConversations,
  ];
  for (const { id, shown } of changed) {
    const conversation = ConversationController.get(id);
    if (!conversation) {
      continue;
    }
    if (shown && !conversation.get('active_at')) {
      conversation.set(shown);
    }
    if (conversation.get('active_at')) {
      // eslint-disable-next-line no-await-in-loop
      await conversation.updateLastMessage();
    }
    if (id === selectedConversationId) {
      // eslint-disable-next-line no-await-in-loop
      await conversation.loadNewestMessages(undefined, undefined);
    }
  }
  const { callHistory, calling } = window.reduxActions;
  for (const link of await DataReader.getAllCallLinks()) {
    calling.handleCallLinkUpdateLocal(link);
  }
  callHistory.reloadCallHistory();
  updateExpiringMessages();
}

/** Either everything is added, or nothing. */
export async function mergeHistory(
  snapshotDir: string,
  onProgress: OnProgressCallback
): Promise<MergedHistory> {
  const get = (
    name: 'uuid_id' | 'number_id' | 'pni' | 'accountEntropyPool'
  ) => {
    const value = itemStorage.get(name);
    strictAssert(value, `mergeHistory: no ${name}`);
    return value;
  };
  const { plugins } = window.IPC;
  const { profileDir, key } = await plugins.readHistory(
    snapshotDir,
    {
      uuid_id: get('uuid_id'),
      number_id: get('number_id'),
      pni: get('pni'),
      accountEntropyPool: get('accountEntropyPool'),
    },
    onProgress
  );
  try {
    let events: HistoryEvents = {};
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      const result = await DataWriter.mergeHistory({
        profileDir,
        key,
        attachmentsDir: join(
          window.SignalContext.getPath('userData'),
          'attachments.noindex'
        ),
        ourAci: itemStorage.user.getCheckedAci(),
        now: Date.now(),
        events,
      });
      if (result.type === 'merged') {
        const { added, existing, skipped } = result;
        log.info(`added ${added}, existing ${existing}, skipped ${skipped}`);
        try {
          // eslint-disable-next-line no-await-in-loop
          await refresh(result);
        } catch (error) {
          // The messages are there. After a restart, everything is.
          log.error('cannot refresh', Errors.toLogFormat(error));
        }
        return result;
      }
      // Also those that have arrived since the last time.
      // eslint-disable-next-line no-await-in-loop
      events = { ...events, ...(await describeEvents(result.messageIds)) };
    }
  } finally {
    await plugins.removeReadHistory();
  }
}
