// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

/* eslint-disable max-classes-per-file */

import { assert } from 'chai';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  IdentityChange,
  IdentityKeyPair,
  IdentityKeyStore,
  KEMKeyPair,
  KyberPreKeyRecord,
  PreKeyBundle,
  PrivateKey,
  ProtocolAddress,
  SenderCertificate,
  SenderKeyDistributionMessage,
  SenderKeyStore,
  ServerCertificate,
  SessionStore,
  UnidentifiedSenderMessageContent,
  groupEncrypt,
  processPreKeyBundle,
  sealedSenderEncrypt,
  signalEncrypt,
} from '@signalapp/libsignal-client';
import type {
  Direction,
  PublicKey,
  SenderKeyRecord,
  SessionRecord,
} from '@signalapp/libsignal-client';
import {
  GroupMasterKey,
  GroupSecretParams,
} from '@signalapp/libsignal-client/zkgroup.js';

import { ProfileDecryptor } from '../../../app/ProfileDecryptor.main.ts';
import * as Bytes from '../../Bytes.std.ts';
import { SignalService as Proto } from '../../protobuf/index.std.ts';
import type { UnprocessedType } from '../../sql/Interface.std.ts';
import type { MainSQL } from '../../sql/main.main.ts';
import { generateAci } from '../../test-helpers/serviceIdUtils.std.ts';

class Sessions extends SessionStore {
  record: SessionRecord | null = null;
  async saveSession(_: ProtocolAddress, record: SessionRecord) {
    this.record = record;
  }
  async getSession() {
    return this.record;
  }
  async getExistingSessions() {
    return this.record ? [this.record] : [];
  }
}

class Identity extends IdentityKeyStore {
  constructor(
    private readonly key: PrivateKey,
    private readonly recipient: PublicKey
  ) {
    super();
  }
  async getIdentityKey() {
    return this.key;
  }
  async getLocalRegistrationId() {
    return 1;
  }
  async saveIdentity() {
    return IdentityChange.NewOrUnchanged;
  }
  async isTrustedIdentity(_: ProtocolAddress, _k: PublicKey, _d: Direction) {
    return true;
  }
  async getIdentity() {
    return this.recipient;
  }
}

class SenderKeys extends SenderKeyStore {
  record: SenderKeyRecord | null = null;
  async saveSenderKey(
    _: ProtocolAddress,
    _id: string,
    record: SenderKeyRecord
  ) {
    this.record = record;
  }
  async getSenderKey() {
    return this.record;
  }
}

const DEVICE = 1;

describe('ProfileDecryptor', () => {
  const ourAci = generateAci();
  const friend = generateAci();
  const trustRoot = PrivateKey.generate();
  const ourKeys = IdentityKeyPair.generate();
  const preKey = PrivateKey.generate();
  const signedPreKey = PrivateKey.generate();
  const kyber = KEMKeyPair.generate();
  const sign = (key: Uint8Array<ArrayBuffer>) => ourKeys.privateKey.sign(key);
  const kyberRecord = KyberPreKeyRecord.new(
    3,
    Date.now(),
    kyber,
    sign(kyber.getPublicKey().serialize())
  );
  const groupMasterKey = new GroupMasterKey(randomBytes(32));
  const groupId = Bytes.toBase64(
    GroupSecretParams.deriveFromMasterKey(groupMasterKey)
      .getPublicParams()
      .getGroupIdentifier()
      .serialize()
  );

  const address = ProtocolAddress.new(ourAci, 2);
  const sender = ProtocolAddress.new(friend, DEVICE);
  let sessions: Sessions;
  let senderKeys: SenderKeys;
  let identity: Identity;
  let nextId = 1;

  beforeEach(async () => {
    sessions = new Sessions();
    senderKeys = new SenderKeys();
    identity = new Identity(PrivateKey.generate(), ourKeys.publicKey);
    await processPreKeyBundle(
      PreKeyBundle.new(
        1,
        2,
        1,
        preKey.getPublicKey(),
        2,
        signedPreKey.getPublicKey(),
        sign(signedPreKey.getPublicKey().serialize()),
        ourKeys.publicKey,
        3,
        kyber.getPublicKey(),
        kyberRecord.signature()
      ),
      address,
      sender,
      sessions,
      identity
    );
  });

  function load({
    items = {},
    chat = {},
    group = {},
  }: {
    items?: Record<string, unknown>;
    chat?: Record<string, unknown>;
    group?: Record<string, unknown>;
  } = {}): Promise<ProfileDecryptor> {
    const base64 = (key: { serialize(): Uint8Array<ArrayBuffer> }) =>
      Bytes.toBase64(key.serialize());
    const values: Record<string, unknown> = {
      identityKeyMap: {
        [ourAci]: {
          privKey: base64(ourKeys.privateKey),
          pubKey: base64(ourKeys.publicKey),
        },
      },
      registrationIdMap: { [ourAci]: 1 },
      ...items,
    };
    const tables: Record<string, Array<unknown>> = {
      getAllPreKeys: [
        {
          id: `${ourAci}:1`,
          privateKey: base64(preKey),
          publicKey: base64(preKey.getPublicKey()),
        },
      ],
      getAllSignedPreKeys: [
        {
          id: `${ourAci}:2`,
          created_at: 1,
          privateKey: base64(signedPreKey),
          publicKey: base64(signedPreKey.getPublicKey()),
        },
      ],
      getAllKyberPreKeys: [{ id: `${ourAci}:3`, data: base64(kyberRecord) }],
      getAllConversations: [
        {
          type: 'private',
          serviceId: friend,
          profileName: 'Friend',
          profileSharing: true,
          ...chat,
        },
        { type: 'group', groupId, name: 'Group', ...group },
      ],
    };
    const sql = {
      sqlRead: async (method: string, id: string) => {
        if (method === 'getItemById') {
          return id in values ? { id, value: values[id] } : undefined;
        }
        return tables[method] ?? [];
      },
    } as unknown as MainSQL;
    return ProfileDecryptor.load(sql, { aci: ourAci, deviceId: 2 }, [
      base64(trustRoot.getPublicKey()),
    ]);
  }

  function pad(
    content: Partial<Proto.Content.Params>
  ): Uint8Array<ArrayBuffer> {
    return Bytes.concatenate([
      Proto.Content.encode({
        content: null,
        senderKeyDistributionMessage: null,
        pniSignatureMessage: null,
        ...content,
      }),
      new Uint8Array([0x80, 0, 0]),
    ]);
  }

  function toEnvelope(changes: Partial<UnprocessedType>): UnprocessedType {
    nextId += 1;
    return {
      id: `id.${nextId}`,
      type: Proto.Envelope.Type.PREKEY_MESSAGE,
      sourceServiceId: friend,
      sourceDevice: DEVICE,
      destinationServiceId: ourAci,
      timestamp: 1000 + nextId,
      serverTimestamp: 2000,
      urgent: true,
      story: false,
      ...changes,
    } as UnprocessedType;
  }

  async function send(
    content: Partial<Proto.Content.Params>
  ): Promise<UnprocessedType> {
    const message = await signalEncrypt(
      pad(content),
      address,
      sender,
      sessions,
      identity
    );
    return toEnvelope({ content: message.serialize() });
  }

  function data(
    changes: Partial<Proto.DataMessage.Params>
  ): Partial<Proto.Content.Params> {
    return {
      content: {
        dataMessage: {
          body: null,
          attachments: [],
          groupV2: null,
          flags: null,
          expireTimer: null,
          expireTimerVersion: null,
          profileKey: null,
          timestamp: null,
          quote: null,
          contact: [],
          preview: [],
          sticker: null,
          requiredProtocolVersion: null,
          isViewOnce: null,
          reaction: null,
          delete: null,
          bodyRanges: [],
          groupCallUpdate: null,
          payment: null,
          storyContext: null,
          giftBadge: null,
          pollCreate: null,
          pollTerminate: null,
          pollVote: null,
          pinMessage: null,
          unpinMessage: null,
          adminDelete: null,
          ...changes,
        },
      },
    };
  }

  it('describes a message as far as the settings allow', async () => {
    const envelope = await send(data({ body: 'Hello\n\nthere' }));
    const show = async (setting?: string) =>
      (
        await (
          await load({ items: { 'notification-setting': setting } })
        ).classify(envelope)
      ).event;
    const anonymous = {
      event_id: envelope.id,
      kind: 'message' as const,
      timestamp: envelope.timestamp,
      server_timestamp: 2000,
      notify: true,
    };
    const full = { ...anonymous, source_name: 'Friend' };
    assert.deepEqual(await show(), { ...full, body: 'Hello there' });
    assert.deepEqual(await show('name'), full);
    assert.deepEqual(await show('count'), anonymous);
    assert.deepEqual(await show('off'), { ...anonymous, notify: false });
  });

  it('hides the hidden parts of a text', async () => {
    const envelope = await send(
      data({
        body: 'The end: he wins',
        bodyRanges: [
          {
            start: 9,
            length: 7,
            associatedValue: { style: Proto.BodyRange.Style.SPOILER },
          },
        ],
      })
    );
    const { event } = await (await load()).classify(envelope);
    assert.strictEqual(event?.body, 'The end: ■■■■■■■');
  });

  it('reads the next messages of a session, each only once', async () => {
    const decryptor = await load();
    const [first, second] = [
      await send(data({ body: '1' })),
      await send(data({ body: '2' })),
    ];
    assert.strictEqual((await decryptor.classify(first)).event?.body, '1');
    assert.strictEqual((await decryptor.classify(second)).event?.body, '2');
    assert.deepEqual(await decryptor.classify(first), {});
    // Nothing was stored, so a new start reads the same again.
    assert.strictEqual((await (await load()).classify(first)).event?.body, '1');
  });

  it('respects blocked and muted chats', async () => {
    const envelope = await send(data({ body: 'x' }));
    const blocked = await load({
      items: { 'blocked-uuids': [{ serviceId: friend }] },
    });
    assert.deepEqual(await blocked.classify(envelope), {});
    const muted = await load({ chat: { muteExpiresAt: Date.now() + 10000 } });
    assert.strictEqual((await muted.classify(envelope)).event?.notify, false);
  });

  it('ignores what is not a message, and does not keep typing', async () => {
    const decryptor = await load();
    assert.deepEqual(
      await decryptor.classify(await send(data({ profileKey: null }))),
      {}
    );
    assert.deepEqual(
      await decryptor.classify(
        await send({
          content: {
            typingMessage: { timestamp: 1n, action: 0, groupId: null },
          },
        })
      ),
      { isEphemeral: true }
    );
  });

  it('reads a message of a group with a sealed sender', async () => {
    const serverKey = PrivateKey.generate();
    const seal = async (root: PrivateKey, content: Uint8Array<ArrayBuffer>) => {
      const certificate = SenderCertificate.new(
        friend,
        null,
        DEVICE,
        (await identity.getIdentityKey()).getPublicKey(),
        9000,
        ServerCertificate.new(1, serverKey.getPublicKey(), root),
        serverKey
      );
      const message = await groupEncrypt(
        ProtocolAddress.new(friend, DEVICE),
        distributionId,
        senderKeys,
        content
      );
      const usmc = UnidentifiedSenderMessageContent.new(
        message,
        certificate,
        0,
        null
      );
      return toEnvelope({
        type: Proto.Envelope.Type.UNIDENTIFIED_SENDER,
        sourceServiceId: undefined,
        content: await sealedSenderEncrypt(usmc, address, identity),
      });
    };
    const distributionId = randomUUID();
    const distribution = await SenderKeyDistributionMessage.create(
      ProtocolAddress.new(friend, DEVICE),
      distributionId,
      senderKeys
    );
    const text = pad(
      data({
        body: 'to all',
        groupV2: {
          masterKey: groupMasterKey.serialize(),
          revision: 1,
          groupChange: null,
          deleteData: null,
        },
      })
    );

    const decryptor = await load();
    assert.deepEqual(
      await decryptor.classify(
        await send({ senderKeyDistributionMessage: distribution.serialize() })
      ),
      {}
    );
    const { event } = await decryptor.classify(await seal(trustRoot, text));
    assert.strictEqual(event?.chat_name, 'Group');
    assert.strictEqual(event?.source_name, 'Friend');
    assert.strictEqual(event?.body, 'to all');

    // Somebody else signed the name of the sender.
    assert.deepEqual(
      await decryptor.classify(await seal(PrivateKey.generate(), text)),
      {}
    );
  });

  it('reports calls, but not from strangers', async () => {
    const callMessage = {
      offer: { id: 7n, type: 1, opaque: null },
      answer: null,
      iceUpdate: [],
      busy: null,
      hangup: null,
      opaque: null,
      destinationDeviceId: null,
    };
    const offer = await send({ content: { callMessage } });
    const hangup = await send({
      content: {
        callMessage: {
          ...callMessage,
          offer: null,
          hangup: { id: 7n, type: 1, deviceId: null }, // answered elsewhere
        },
      },
    });
    const decryptor = await load();
    const { event } = await decryptor.classify(offer);
    assert.strictEqual(event?.kind, 'call_offer');
    assert.strictEqual(event?.call_id, '7');
    assert.strictEqual(event?.call_media_type, 'video');
    const { event: end } = await decryptor.classify(hangup);
    assert.strictEqual(end?.kind, 'call_hangup');
    assert.strictEqual(end?.notify, false);

    const stranger = await load({ chat: { profileSharing: false } });
    assert.deepEqual(await stranger.classify(offer), {});
  });

  it('counts an urgent message that it cannot read', async () => {
    const decryptor = await load();
    const content = randomBytes(80);
    const { event } = await decryptor.classify(toEnvelope({ content }));
    assert.strictEqual(event?.kind, 'message');
    assert.isUndefined(event?.body);
    assert.deepEqual(
      await decryptor.classify(toEnvelope({ content, urgent: false })),
      {}
    );
  });
});
