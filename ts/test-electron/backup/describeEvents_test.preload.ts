// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// What tells whether a notice of this device and one of a backup are the same has to
// be equal before and after the backup.

import { assert } from 'chai';
import { v4 as generateGuid } from 'uuid';

import * as Bytes from '../../Bytes.std.ts';
import { getRandomBytes } from '../../Crypto.node.ts';
import { ReadStatus } from '../../messages/MessageReadStatus.std.ts';
import { SeenStatus } from '../../MessageSeenStatus.std.ts';
import type { ConversationModel } from '../../models/conversations.preload.ts';
import type { MessageAttributesType } from '../../model-types.std.ts';
import { loadAllAndReinitializeRedux } from '../../services/allLoaders.preload.ts';
import { describeEvents } from '../../services/mergeHistory.preload.ts';
import { SignalService as Proto } from '../../protobuf/index.std.ts';
import { DataReader, DataWriter } from '../../sql/Client.dom.ts';
import { itemStorage } from '../../textsecure/Storage.dom.ts';
import type { HistoryEvent } from '../../types/HistoryMerge.std.ts';
import { generateAci } from '../../test-helpers/serviceIdUtils.std.ts';
import { DurationInSeconds } from '../../util/durations/index.std.ts';
import {
  OUR_ACI,
  setupBasics,
  symmetricRoundtripHarness,
} from './helpers.preload.ts';

const CONTACT = generateAci();
const MEMBER = generateAci();
const GROUP_ID = Bytes.toBase64(getRandomBytes(32));

describe('describeEvents', () => {
  let contact: ConversationModel;
  let group: ConversationModel;
  let sent = 0;

  beforeEach(async () => {
    await DataWriter._removeAllMessages();
    await DataWriter._removeAllConversations();
    itemStorage.reset();
    await setupBasics();
    const { ConversationController } = window;
    contact = await ConversationController.getOrCreateAndWait(
      CONTACT,
      'private',
      { systemGivenName: 'Contact', active_at: 1 }
    );
    await ConversationController.getOrCreateAndWait(MEMBER, 'private');
    group = await ConversationController.getOrCreateAndWait(GROUP_ID, 'group', {
      groupVersion: 2,
      masterKey: Bytes.toBase64(getRandomBytes(32)),
      name: 'Group',
      active_at: 1,
    });
    await loadAllAndReinitializeRedux();
    sent = 0;
  });

  const create = (
    fields: Partial<MessageAttributesType> & Pick<MessageAttributesType, 'type'>
  ): MessageAttributesType => {
    sent += 1;
    return {
      id: generateGuid(),
      conversationId: contact.id,
      received_at: sent,
      sent_at: sent,
      timestamp: sent,
      readStatus: ReadStatus.Read,
      seenStatus: SeenStatus.Seen,
      ...fields,
    };
  };
  const createChange = (
    from: string | undefined,
    ...details: Array<Record<string, unknown>>
  ) =>
    create({
      type: 'group-v2-change',
      conversationId: group.id,
      groupV2Change: { from, details },
    } as never);

  const describeAll = async (): Promise<
    Record<number, HistoryEvent | null | undefined>
  > => {
    const messages = await DataReader._getAllMessages();
    const events = await describeEvents(messages.map(it => it.id));
    return Object.fromEntries(messages.map(it => [it.sent_at, events[it.id]]));
  };

  async function compare(
    messages: Array<MessageAttributesType>
  ): Promise<Record<number, HistoryEvent | null | undefined>> {
    await DataWriter.saveMessages(messages, {
      forceSave: true,
      ourAci: OUR_ACI,
      postSaveUpdates: async () => undefined,
    });
    const before = await describeAll();
    await DataWriter._removeAllMessages(); // the harness saves them, too
    await symmetricRoundtripHarness(messages, {
      backupLevel: 200,
      comparator: () => undefined,
    });
    assert.deepEqual(await describeAll(), before);
    return before;
  }

  it('describes notices of this device the same before and after a backup', async () => {
    const events = await compare([
      create({ type: 'keychange' }),
      create({
        type: 'keychange',
        conversationId: group.id,
        key_changed: CONTACT,
      }),
      create({ type: 'chat-session-refreshed' }),
      create({ type: 'delivery-issue', sourceServiceId: CONTACT }),
      create({
        type: 'profile-change',
        changedId: contact.id,
        profileChange: { type: 'name', oldName: 'Old', newName: 'New' },
      }),
      create({
        type: 'change-number-notification',
        sourceServiceId: CONTACT,
      }),
      create({
        type: 'verified-change',
        verified: true,
        verifiedChanged: contact.id,
      }),
      create({
        type: 'conversation-merge',
        conversationMerge: {
          renderInfo: { type: 'private', e164: '+14155550199' },
        },
      }),
    ]);
    const all = Object.values(events);
    assert.lengthOf(all, 8);
    assert.isTrue(all.every(it => it != null));
    assert.lengthOf(new Set(all.map(it => it?.content)), 8);
    assert.deepEqual(
      all.map(it => it?.canRepeat),
      [false, false, true, true, false, false, false, false]
    );
    assert.strictEqual(all[1]?.author, CONTACT);
  });

  it('knows a change of a group by all that it says, but not by who made it', async () => {
    const title = { type: 'title', newTitle: 'One' };
    const text = { type: 'description', description: 'Two' };
    const events = await compare([
      createChange(CONTACT, title, text),
      createChange(undefined, text, title),
      createChange(CONTACT, title),
      createChange(MEMBER, { type: 'member-remove', aci: CONTACT }),
      createChange(MEMBER, { type: 'member-remove', aci: OUR_ACI }),
      create({
        type: 'timer-notification',
        flags: Proto.DataMessage.Flags.EXPIRATION_TIMER_UPDATE,
        conversationId: group.id,
        expirationTimerUpdate: {
          expireTimer: DurationInSeconds.fromSeconds(60),
          sourceServiceId: CONTACT,
        },
      }),
    ]);
    const editors = Object.values(events).map(it =>
      Object.values(it?.editors ?? {})
    );
    const contactId = CONTACT.replaceAll('-', '');
    const memberId = MEMBER.replaceAll('-', '');
    assert.deepEqual(editors, [
      [contactId, contactId],
      [null, null],
      [contactId],
      [memberId],
      [memberId],
      [contactId],
    ]);
    assert.strictEqual(events[1]?.content, events[2]?.content);
    assert.lengthOf(new Set(Object.values(events).map(it => it?.content)), 5);
  });

  it('leaves out what is known by its time', async () => {
    const events = await compare([
      create({
        type: 'incoming',
        sourceServiceId: CONTACT,
        body: 'text',
      }),
      create({
        type: 'timer-notification',
        flags: Proto.DataMessage.Flags.EXPIRATION_TIMER_UPDATE,
        expirationTimerUpdate: {
          expireTimer: DurationInSeconds.fromSeconds(60),
          sourceServiceId: CONTACT,
        },
      }),
      create({
        type: 'pinned-message-notification',
        sourceServiceId: CONTACT,
        pinMessage: { targetAuthorAci: CONTACT, targetSentTimestamp: 1 },
      }),
    ]);
    assert.deepEqual(Object.values(events), [null, null, null]);
  });
});
