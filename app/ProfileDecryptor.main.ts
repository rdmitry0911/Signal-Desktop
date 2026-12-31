// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

/* eslint-disable local-rules/file-suffix, max-classes-per-file */

// Finds out what a stored envelope of a closed profile contains, so that a
// plugin can count and announce it.
//
// Nothing here is written to the profile. Its keys and sessions are read once
// and then only change in memory. The real decryption happens when the app opens
// the profile, with the unchanged keys from its database.

import type {
  KyberPreKeyRecord,
  PreKeyRecord,
  ProtocolAddress,
  SenderKeyRecord,
  SessionRecord,
  SignedPreKeyRecord,
  Uuid,
} from '@signalapp/libsignal-client';
import {
  CiphertextMessageType,
  IdentityChange,
  IdentityKeyStore,
  KyberPreKeyRecord as KyberPreKey,
  KyberPreKeyStore,
  LibSignalErrorBase,
  ErrorCode as LibSignalErrorCode,
  PreKeyRecord as PreKey,
  PreKeySignalMessage,
  PreKeyStore,
  PrivateKey,
  ProtocolAddress as Address,
  PublicKey,
  SenderKeyDistributionMessage,
  SenderKeyRecord as SenderKey,
  SenderKeyStore,
  SessionRecord as Session,
  SessionStore,
  SignalMessage,
  SignedPreKeyRecord as SignedPreKey,
  SignedPreKeyStore,
  groupDecrypt,
  processSenderKeyDistributionMessage,
  sealedSenderDecryptToUsmc,
  signalDecrypt,
  signalDecryptPreKey,
} from '@signalapp/libsignal-client';

import * as Bytes from '../ts/Bytes.std.ts';
import type { ConversationAttributesType } from '../ts/model-types.std.ts';
import { SignalService as Proto } from '../ts/protobuf/index.std.ts';
import type {
  StoredItemType,
  ItemKeyType,
  UnprocessedType,
} from '../ts/sql/Interface.std.ts';
import type { MainSQL } from '../ts/sql/main.main.ts';
import {
  isPniString,
  type ServiceIdString,
} from '../ts/types/ServiceId.std.ts';
import { strictAssert } from '../ts/util/assert.std.ts';
import { combineNames } from '../ts/util/combineNames.std.ts';
import { fromAciUuidBytesOrString } from '../ts/util/ServiceId.node.ts';
import { toNumber } from '../ts/util/toNumber.std.ts';
import {
  deriveGroupID,
  deriveGroupSecretParams,
} from '../ts/util/zkgroup.node.ts';

const MAX_BODY_LENGTH = 200;

/** Something in a closed profile that its owner may want to know about. */
export type ProfileEvent = {
  event_id: string;
  kind: 'message' | 'call_offer' | 'call_hangup' | 'read';
  timestamp: number;
  server_timestamp: number;
  /** False if the user has muted the chat or turned notifications off. */
  notify: boolean;
  /** Names and text only as far as the settings of this profile allow. */
  source_name?: string;
  chat_name?: string;
  body?: string;
  call_id?: string;
  call_media_type?: 'audio' | 'video';
  /** For `read`: the messages that were read on another device. */
  read_event_ids?: Array<string>;
};

export type Classified = Readonly<{
  /** Worthless later, for example "is typing". Does not have to be stored. */
  isEphemeral?: true;
  event?: ProfileEvent;
}>;

class Sessions extends SessionStore {
  readonly #records: Map<string, SessionRecord>;
  readonly #prefix: string;

  constructor(records: Map<string, SessionRecord>, prefix: string) {
    super();
    this.#records = records;
    this.#prefix = prefix;
  }

  async saveSession(name: ProtocolAddress, record: SessionRecord) {
    this.#records.set(this.#prefix + name.toString(), record);
  }

  async getSession(name: ProtocolAddress) {
    return this.#records.get(this.#prefix + name.toString()) ?? null;
  }

  async getExistingSessions(names: Array<ProtocolAddress>) {
    return names.map(name => {
      const record = this.#records.get(this.#prefix + name.toString());
      strictAssert(record != null, 'getExistingSessions: missing session');
      return record;
    });
  }
}

class Identity extends IdentityKeyStore {
  readonly #privateKey: PrivateKey;
  readonly #registrationId: number;

  constructor(privateKey: PrivateKey, registrationId: number) {
    super();
    this.#privateKey = privateKey;
    this.#registrationId = registrationId;
  }

  async getIdentityKey() {
    return this.#privateKey;
  }

  async getLocalRegistrationId() {
    return this.#registrationId;
  }

  // Safety numbers are checked when the profile is open.
  async getIdentity() {
    return null;
  }

  async saveIdentity() {
    return IdentityChange.NewOrUnchanged;
  }

  async isTrustedIdentity() {
    return true;
  }
}

class PreKeys extends PreKeyStore {
  readonly #get: (id: number) => PreKeyRecord;

  constructor(get: (id: number) => PreKeyRecord) {
    super();
    this.#get = get;
  }

  async savePreKey(): Promise<void> {
    throw new Error('savePreKey: not used');
  }

  async getPreKey(id: number) {
    return this.#get(id);
  }

  async removePreKey() {
    // It is still needed to import the message.
  }
}

class SignedPreKeys extends SignedPreKeyStore {
  readonly #get: (id: number) => SignedPreKeyRecord;

  constructor(get: (id: number) => SignedPreKeyRecord) {
    super();
    this.#get = get;
  }

  async saveSignedPreKey(): Promise<void> {
    throw new Error('saveSignedPreKey: not used');
  }

  async getSignedPreKey(id: number) {
    return this.#get(id);
  }
}

class KyberPreKeys extends KyberPreKeyStore {
  readonly #get: (id: number) => KyberPreKeyRecord;

  constructor(get: (id: number) => KyberPreKeyRecord) {
    super();
    this.#get = get;
  }

  async saveKyberPreKey(): Promise<void> {
    throw new Error('saveKyberPreKey: not used');
  }

  async getKyberPreKey(id: number) {
    return this.#get(id);
  }

  async markKyberPreKeyUsed() {
    // It is still needed to import the message.
  }
}

class SenderKeys extends SenderKeyStore {
  readonly #records: Map<string, SenderKeyRecord>;
  readonly #prefix: string;

  constructor(records: Map<string, SenderKeyRecord>, prefix: string) {
    super();
    this.#records = records;
    this.#prefix = prefix;
  }

  #getId(sender: ProtocolAddress, distributionId: Uuid): string {
    return `${this.#prefix}${sender.toString()}--${distributionId}`;
  }

  async saveSenderKey(
    sender: ProtocolAddress,
    distributionId: Uuid,
    record: SenderKeyRecord
  ) {
    this.#records.set(this.#getId(sender, distributionId), record);
  }

  async getSenderKey(sender: ProtocolAddress, distributionId: Uuid) {
    return this.#records.get(this.#getId(sender, distributionId)) ?? null;
  }
}

type Stores = Readonly<{
  serviceId: string;
  identity: Identity;
  kyberPreKeys: KyberPreKeys;
  preKeys: PreKeys;
  senderKeys: SenderKeys;
  sessions: Sessions;
  signedPreKeys: SignedPreKeys;
}>;

type Decrypted = Readonly<{
  plaintext: Uint8Array<ArrayBuffer>;
  sender: string;
  address: ProtocolAddress;
}>;

type Chat = Readonly<{
  name: string | undefined;
  isAccepted: boolean;
  isMuted: () => boolean;
}>;

function unpad(padded: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  const end = padded.lastIndexOf(0x80);
  return end === -1 ? padded : padded.subarray(0, end);
}

/** One line without the hidden parts; a mention is one placeholder character. */
function getPreview(
  body: string,
  ranges: ReadonlyArray<Proto.BodyRange>
): string {
  const units = body.split('');
  for (const { start, length, associatedValue } of ranges) {
    if (associatedValue?.style === Proto.BodyRange.Style.SPOILER) {
      const from = start ?? 0;
      units.fill('■', from, from + (length ?? 0));
    }
  }
  const text = units.join('').replace(/\s+/g, ' ').replaceAll('\uFFFC', '@');
  return [...text].slice(0, MAX_BODY_LENGTH).join('');
}

/** The same order as in ts/util/getTitle.preload.ts. */
function getName(chat: ConversationAttributesType): string | undefined {
  if (chat.type === 'group') {
    return chat.name;
  }
  return (
    combineNames(
      chat.nicknameGivenName ?? undefined,
      chat.nicknameFamilyName ?? undefined
    ) ||
    chat.systemNickname ||
    combineNames(chat.systemGivenName, chat.systemFamilyName) ||
    combineNames(chat.profileName, chat.profileFamilyName) ||
    chat.e164 ||
    chat.username
  );
}

function toChat(attributes: ConversationAttributesType): Chat {
  const { muteExpiresAt } = attributes;
  return {
    name: getName(attributes),
    isAccepted:
      attributes.removalStage == null &&
      (Boolean(attributes.profileSharing) ||
        (attributes.sentMessageCount ?? 0) > 0 ||
        attributes.messageRequestResponseType ===
          Proto.SyncMessage.MessageRequestResponse.Type.ACCEPT),
    isMuted: () => muteExpiresAt != null && Date.now() < muteExpiresAt,
  };
}

async function loadItem<K extends ItemKeyType>(
  sql: MainSQL,
  id: K
): Promise<StoredItemType<K>['value'] | undefined> {
  return (await sql.sqlRead('getItemById', id))?.value as
    | StoredItemType<K>['value']
    | undefined;
}

function getOrThrow<T>(map: ReadonlyMap<string, T>, id: string): T {
  const value = map.get(id);
  strictAssert(value != null, 'missing key');
  return value;
}

export type ProfileAccount = Readonly<{
  /** `<aci>.<device id>` */
  username: string;
  password: string;
  aci: string;
  pni: string | undefined;
  e164: string | undefined;
  deviceId: number;
  receiveStories: boolean;
}>;

/** Null for a profile that is not linked. */
export async function loadProfileAccount(
  sql: MainSQL
): Promise<ProfileAccount | null> {
  const [username, password, pni, number, hasStoriesDisabled] =
    await Promise.all([
      loadItem(sql, 'uuid_id'),
      loadItem(sql, 'password'),
      loadItem(sql, 'pni'),
      loadItem(sql, 'number_id'),
      loadItem(sql, 'hasStoriesDisabled'),
    ]);
  const [aci, deviceId] = username?.split('.') ?? [];
  if (!username || !password || !aci || !deviceId) {
    return null;
  }
  return {
    username,
    password,
    aci,
    pni,
    e164: number?.split('.')[0],
    deviceId: Number(deviceId),
    // The server deletes stories for a client that does not want them.
    receiveStories: !hasStoriesDisabled,
  };
}

export class ProfileDecryptor {
  readonly #ourAci: string;
  readonly #ourDeviceId: number;
  readonly #stores: ReadonlyMap<string, Stores>;
  readonly #trustRoots: ReadonlyArray<PublicKey>;
  readonly #chats: ReadonlyMap<string, Chat>;
  readonly #blocked: ReadonlySet<string>;
  readonly #notificationSetting: string;
  // Sender and time of each message, to find the ones read on another device.
  readonly #messages = new Map<string, string>();

  private constructor(args: {
    ourAci: string;
    ourDeviceId: number;
    stores: ReadonlyMap<string, Stores>;
    trustRoots: ReadonlyArray<PublicKey>;
    chats: ReadonlyMap<string, Chat>;
    blocked: ReadonlySet<string>;
    notificationSetting: string;
  }) {
    this.#ourAci = args.ourAci;
    this.#ourDeviceId = args.ourDeviceId;
    this.#stores = args.stores;
    this.#trustRoots = args.trustRoots;
    this.#chats = args.chats;
    this.#blocked = args.blocked;
    this.#notificationSetting = args.notificationSetting;
  }

  static async load(
    sql: MainSQL,
    { aci: ourAci, deviceId }: Pick<ProfileAccount, 'aci' | 'deviceId'>,
    trustRoots: ReadonlyArray<string>
  ): Promise<ProfileDecryptor> {
    const [
      identityKeys,
      registrationIds,
      sessionRows,
      senderKeyRows,
      preKeyRows,
      signedPreKeyRows,
      kyberPreKeyRows,
      conversations,
      blockedServiceIds,
      blockedGroups,
      notificationSetting,
    ] = await Promise.all([
      loadItem(sql, 'identityKeyMap'),
      loadItem(sql, 'registrationIdMap'),
      sql.sqlRead('getAllSessions'),
      sql.sqlRead('getAllSenderKeys'),
      sql.sqlRead('getAllPreKeys'),
      sql.sqlRead('getAllSignedPreKeys'),
      sql.sqlRead('getAllKyberPreKeys'),
      sql.sqlRead('getAllConversations'),
      loadItem(sql, 'blocked-uuids'),
      loadItem(sql, 'blocked-groups'),
      loadItem(sql, 'notification-setting'),
    ]);

    const sessions = new Map(
      sessionRows.map(row => [row.id, Session.deserialize(row.record)])
    );
    const senderKeys = new Map(
      senderKeyRows.map(row => [row.id, SenderKey.deserialize(row.data)])
    );
    const preKeys = new Map(preKeyRows.map(row => [row.id, row]));
    const signedPreKeys = new Map(signedPreKeyRows.map(row => [row.id, row]));
    const kyberPreKeys = new Map(kyberPreKeyRows.map(row => [row.id, row]));

    const stores = new Map<string, Stores>();
    for (const [serviceId, { privKey }] of Object.entries(identityKeys ?? {})) {
      const prefix = `${serviceId}:`;
      stores.set(serviceId, {
        serviceId,
        identity: new Identity(
          PrivateKey.deserialize(Bytes.fromBase64(privKey)),
          registrationIds?.[serviceId as ServiceIdString] ?? 0
        ),
        sessions: new Sessions(sessions, prefix),
        senderKeys: new SenderKeys(senderKeys, prefix),
        preKeys: new PreKeys(id => {
          const row = getOrThrow(preKeys, prefix + id);
          return PreKey.new(
            id,
            PublicKey.deserialize(Bytes.fromBase64(row.publicKey)),
            PrivateKey.deserialize(Bytes.fromBase64(row.privateKey))
          );
        }),
        signedPreKeys: new SignedPreKeys(id => {
          const row = getOrThrow(signedPreKeys, prefix + id);
          return SignedPreKey.new(
            id,
            row.created_at,
            PublicKey.deserialize(Bytes.fromBase64(row.publicKey)),
            PrivateKey.deserialize(Bytes.fromBase64(row.privateKey)),
            new Uint8Array(0)
          );
        }),
        kyberPreKeys: new KyberPreKeys(id =>
          KyberPreKey.deserialize(
            Bytes.fromBase64(getOrThrow(kyberPreKeys, prefix + id).data)
          )
        ),
      });
    }

    const chats = new Map<string, Chat>();
    for (const attributes of conversations) {
      for (const id of [attributes.serviceId, attributes.groupId]) {
        if (id) {
          chats.set(id, toChat(attributes));
        }
      }
    }

    return new ProfileDecryptor({
      ourAci,
      ourDeviceId: deviceId,
      stores,
      trustRoots: trustRoots.map(root =>
        PublicKey.deserialize(Bytes.fromBase64(root))
      ),
      chats,
      blocked: new Set([
        ...(blockedServiceIds ?? []).map(it => String(it.serviceId)),
        ...(blockedGroups ?? []).map(it => it.groupId),
      ]),
      notificationSetting: notificationSetting ?? 'message',
    });
  }

  /** Call once per envelope and in order: this advances the sessions. */
  async classify(envelope: UnprocessedType): Promise<Classified> {
    try {
      const decrypted = await this.#decrypt(envelope);
      return decrypted ? await this.#read(envelope, decrypted) : {};
    } catch (error) {
      if (LibSignalErrorBase.is(error, LibSignalErrorCode.DuplicatedMessage)) {
        return {};
      }
      // The app may still be able to read it, or will ask for it again. The
      // server marks messages and calls as urgent, unlike receipts and typing.
      if (envelope.urgent && !envelope.story) {
        return { event: this.#createEvent(envelope, 'message', undefined) };
      }
      return {};
    }
  }

  async #decrypt(envelope: UnprocessedType): Promise<Decrypted | null> {
    const { type, content, destinationServiceId } = envelope;
    const stores = this.#stores.get(destinationServiceId);
    strictAssert(stores != null, 'no keys for the destination');
    const EnvelopeType = Proto.Envelope.Type;

    if (type === EnvelopeType.UNIDENTIFIED_SENDER) {
      if (isPniString(destinationServiceId)) {
        return null;
      }
      const message = await sealedSenderDecryptToUsmc(content, stores.identity);
      const certificate = message.senderCertificate();
      const isValid = certificate.validateWithTrustRoots(
        [...this.#trustRoots],
        envelope.serverTimestamp
      );
      if (!isValid) {
        return null;
      }
      return this.#decryptFrom(
        stores,
        certificate.senderUuid(),
        certificate.senderDeviceId(),
        message.msgType(),
        message.contents()
      );
    }

    const { sourceServiceId, sourceDevice } = envelope;
    if (!sourceServiceId || !sourceDevice || isPniString(sourceServiceId)) {
      return null;
    }
    if (type === EnvelopeType.PREKEY_MESSAGE) {
      return this.#decryptFrom(
        stores,
        sourceServiceId,
        sourceDevice,
        CiphertextMessageType.PreKey,
        content
      );
    }
    if (type === EnvelopeType.DOUBLE_RATCHET) {
      return this.#decryptFrom(
        stores,
        sourceServiceId,
        sourceDevice,
        CiphertextMessageType.Whisper,
        content
      );
    }
    return null; // receipts of the server and requests to send again
  }

  async #decryptFrom(
    stores: Stores,
    sender: string,
    device: number,
    type: number,
    content: Uint8Array<ArrayBuffer>
  ): Promise<Decrypted | null> {
    const address = Address.new(sender, device);
    const localAddress = Address.new(stores.serviceId, this.#ourDeviceId);
    let padded: Uint8Array<ArrayBuffer>;
    if (type === CiphertextMessageType.PreKey) {
      padded = await signalDecryptPreKey(
        PreKeySignalMessage.deserialize(content),
        address,
        localAddress,
        stores.sessions,
        stores.identity,
        stores.preKeys,
        stores.signedPreKeys,
        stores.kyberPreKeys
      );
    } else if (type === CiphertextMessageType.Whisper) {
      padded = await signalDecrypt(
        SignalMessage.deserialize(content),
        address,
        localAddress,
        stores.sessions,
        stores.identity
      );
    } else if (type === CiphertextMessageType.SenderKey) {
      padded = await groupDecrypt(address, stores.senderKeys, content);
    } else {
      return null;
    }
    return { plaintext: unpad(padded), sender, address };
  }

  async #read(
    envelope: UnprocessedType,
    { plaintext, sender, address }: Decrypted
  ): Promise<Classified> {
    const { content, senderKeyDistributionMessage } =
      Proto.Content.decode(plaintext);

    // The next message of this group cannot be read without it.
    if (Bytes.isNotEmpty(senderKeyDistributionMessage)) {
      const stores = this.#stores.get(envelope.destinationServiceId);
      strictAssert(stores != null, 'no keys for the destination');
      await processSenderKeyDistributionMessage(
        address,
        SenderKeyDistributionMessage.deserialize(senderKeyDistributionMessage),
        stores.senderKeys
      );
    }

    if (content?.typingMessage) {
      return { isEphemeral: true };
    }
    if (sender === this.#ourAci) {
      return this.#readSync(envelope, content?.syncMessage);
    }
    if (envelope.story || this.#blocked.has(sender)) {
      return {};
    }
    if (content?.dataMessage) {
      return this.#readMessage(envelope, sender, content.dataMessage);
    }
    if (content?.callMessage) {
      return this.#readCall(envelope, sender, content.callMessage);
    }
    return {};
  }

  #readSync(
    envelope: UnprocessedType,
    sync: Proto.SyncMessage | null | undefined
  ): Classified {
    const ids = (sync?.read ?? []).flatMap(({ timestamp, ...item }) => {
      const aci = fromAciUuidBytesOrString(
        item.senderAciBinary,
        item.senderAci,
        'ProfileDecryptor.read'
      );
      return this.#messages.get(`${aci}:${toNumber(timestamp)}`) ?? [];
    });
    if (ids.length === 0) {
      return {};
    }
    const event = this.#createEvent(envelope, 'read', undefined);
    return { event: { ...event, notify: false, read_event_ids: ids } };
  }

  #readMessage(
    envelope: UnprocessedType,
    sender: string,
    message: Proto.DataMessage
  ): Classified {
    const isVisible =
      Boolean(message.body) ||
      message.attachments.length > 0 ||
      message.contact.length > 0 ||
      message.sticker != null ||
      message.payment != null ||
      message.giftBadge != null ||
      message.pollCreate != null;
    // Changes of another message and the like do not add an unread message.
    if (!isVisible || message.reaction || message.delete) {
      return {};
    }

    let groupId: string | undefined;
    if (message.groupV2?.masterKey) {
      groupId = Bytes.toBase64(
        deriveGroupID(deriveGroupSecretParams(message.groupV2.masterKey))
      );
      if (this.#blocked.has(groupId) || message.storyContext) {
        return {};
      }
    }

    this.#messages.set(`${sender}:${envelope.timestamp}`, envelope.id);
    const event = this.#createEvent(envelope, 'message', sender, groupId);
    if (this.#notificationSetting === 'message' && message.body) {
      event.body = getPreview(message.body, message.bodyRanges);
    }
    return { event };
  }

  #readCall(
    envelope: UnprocessedType,
    sender: string,
    { offer, hangup, busy }: Proto.CallMessage
  ): Classified {
    const id = (offer ?? hangup ?? busy)?.id;
    // The app does not ring for strangers either.
    if (id == null || !this.#chats.get(sender)?.isAccepted) {
      return {};
    }
    const event = this.#createEvent(
      envelope,
      offer ? 'call_offer' : 'call_hangup',
      sender
    );
    event.call_id = String(id);
    if (offer) {
      event.call_media_type =
        offer.type === Proto.CallMessage.Offer.Type.OFFER_VIDEO_CALL
          ? 'video'
          : 'audio';
    } else {
      // Answered or declined on another device, or the caller gave up.
      const isMissed =
        hangup != null &&
        (hangup.type ?? 0) === Proto.CallMessage.Hangup.Type.HANGUP_NORMAL;
      event.notify &&= isMissed;
    }
    return { event };
  }

  #createEvent(
    { id, timestamp, serverTimestamp }: UnprocessedType,
    kind: ProfileEvent['kind'],
    sender: string | undefined,
    groupId?: string
  ): ProfileEvent {
    const setting = this.#notificationSetting;
    const showNames = setting === 'message' || setting === 'name';
    const source = sender ? this.#chats.get(sender) : undefined;
    const group = groupId ? this.#chats.get(groupId) : undefined;
    return {
      event_id: id,
      kind,
      timestamp,
      server_timestamp: serverTimestamp,
      notify: setting !== 'off' && !(groupId ? group : source)?.isMuted(),
      ...(showNames && source?.name && { source_name: source.name }),
      ...(showNames && group?.name && { chat_name: group.name }),
    };
  }
}
