// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026 Rinq Contributors

/**
 * MP-007 substrate slice S2 — primary→secondary data-message send
 * helper backed by the local Signal-Server fixture and Signal
 * protocol session encryption.
 *
 * Per `docs/multi-profile-acceptance-spec.md` §"MP-007 Wake And
 * Background Drain", the local fixture must be able to deliver a
 * real message envelope to an inactive (linked secondary) profile
 * so the eventual S5 harness can drive the plugin's wake/drain
 * end-to-end. This helper is the *send* half of that round-trip.
 *
 * Flow (verified against `Signal-Server` test-server fixture):
 *
 *   1. Build a libsignal `PreKeyBundle` from the secondary's
 *      recorded post-link state — registration id, signed pre-key
 *      (public key + signature), kyber last-resort pre-key (public
 *      key + signature), and the shared ACI identity key (primary
 *      and secondary share the account-level identity key).
 *   2. `processPreKeyBundle(bundle, secondaryAddress, sessionStore,
 *      identityStore)` — establishes a fresh outgoing libsignal
 *      session keyed by `(secondary.aci, secondary.deviceId)` in an
 *      in-memory primary-side session/identity store.
 *   3. Encode a `Proto.Content` protobuf with a `dataMessage` body,
 *      apply Signal's `0x80`-marker padding to the next 160-byte
 *      bucket, then `signalEncrypt` it. The first message in the
 *      session produces `CiphertextMessageType.PreKey` (== Signal-
 *      Server `Envelope.Type.PREKEY_MESSAGE` numeric value 3),
 *      which carries enough material for the secondary's first-
 *      decrypt without needing a separate one-time prekey.
 *   4. `PUT /v1/messages/{primary.aci}` with HTTP Basic auth from
 *      the primary's credentials. Signal-Server detects that the
 *      destination ACI matches the sender's own account
 *      (`MessageController.sendMessage`:
 *      `account.isIdentifiedBy(destinationIdentifier)` → true) and
 *      routes through `sendSyncMessage` to the linked secondary
 *      (deviceId 2) — exactly the path the eventual S3 authenticated
 *      chat receive scaffold will pop on the secondary's side.
 *
 * Repository boundary: this is generic donor test-helper substrate
 * per the moderator's S2 routing
 * (`cycle_20260501T130629_0300_c02c466b`). No plugin policy, no
 * shell-state policy, no donor handler wiring — that is S4/S5.
 *
 * The helper records enough secondary identity / registration /
 * signed-pre-key / kyber-pre-key material (PRIVATE keys retained
 * via `LinkedSecondaryRecord`) so S3+ can decrypt the queued
 * envelope on the secondary side. Without retaining those private
 * keys the linked secondary's libsignal session would be
 * inaccessible after `completePendingLink` returns.
 */

import type {
  KEMPublicKey,
  KEMSecretKey,
  PrivateKey,
  PublicKey,
} from '@signalapp/libsignal-client';
import {
  CiphertextMessageType,
  type Direction,
  IdentityChange,
  IdentityKeyPair,
  IdentityKeyStore,
  PreKeyBundle,
  ProtocolAddress,
  type SessionRecord,
  SessionStore,
  processPreKeyBundle,
  signalEncrypt,
} from '@signalapp/libsignal-client';

import { SignalService as Proto } from '../../protobuf/index.std.ts';
import type { RegisteredPrimaryDevice } from './registerPrimaryDevice.node.ts';

const PADDING_BUCKET_BYTES = 160;

/**
 * Per-prekey record retained from `completePendingLink` so the
 * eventual S3 secondary-side decrypt path can reconstruct the
 * libsignal stores. Both halves of each keypair are kept — the
 * public half mirrors what the primary uploaded to the server in
 * the link request body; the private half stays on the test-helper
 * side because production secondaries persist it locally to their
 * own keystore.
 */
export type SecondarySignedPreKeyRecord = Readonly<{
  keyId: number;
  publicKey: PublicKey;
  privateKey: PrivateKey;
  signature: Uint8Array<ArrayBuffer>;
}>;

export type SecondaryKyberPreKeyRecord = Readonly<{
  keyId: number;
  publicKey: KEMPublicKey;
  privateKey: KEMSecretKey;
  signature: Uint8Array<ArrayBuffer>;
}>;

/**
 * Canonical post-link state record retained by the fixture so
 * S2 can encrypt to the secondary and S3+ can decrypt as the
 * secondary. Mirrors what a real linked Signal-Desktop secondary
 * stores in its SQLCipher key tables; for S2 the publics drive
 * the outgoing PreKeyBundle, the privates are reserved for S3.
 */
export type LinkedSecondaryRecord = Readonly<{
  /** ACI of the linked secondary — same as the primary's ACI
   *  (Signal device-link contract: secondaries share the
   *  account-level identity). */
  aci: string;
  /** PNI of the linked secondary. */
  pni: string;
  /** Device id assigned by `PUT /v1/devices/link`. Always 2 for
   *  the first link in the test-server fixture. */
  deviceId: number;
  /** HTTP Basic-auth password for the secondary against the
   *  fixture (used by S3 authenticated-chat receive). */
  password: string;
  /** Server-side ACI registration id baked into the link request
   *  body's `accountAttributes`. Required for libsignal session
   *  setup on the sender side. */
  registrationId: number;
  /** Server-side PNI registration id baked into the link request
   *  body's `accountAttributes`. */
  pniRegistrationId: number;
  /** Account-level ACI identity keypair (recovered by the
   *  secondary's `ProvisioningCipher.decrypt` from the primary's
   *  provision envelope; both devices have the same keypair). */
  aciIdentityKeyPair: IdentityKeyPair;
  /** Account-level PNI identity keypair. */
  pniIdentityKeyPair: IdentityKeyPair;
  /** Per-secondary ACI signed pre-key (public + private kept). */
  aciSignedPreKey: SecondarySignedPreKeyRecord;
  /** Per-secondary PNI signed pre-key. */
  pniSignedPreKey: SecondarySignedPreKeyRecord;
  /** Per-secondary ACI last-resort kyber pre-key. */
  aciLastResortKyberPreKey: SecondaryKyberPreKeyRecord;
  /** Per-secondary PNI last-resort kyber pre-key. */
  pniLastResortKyberPreKey: SecondaryKyberPreKeyRecord;
}>;

export type SendDataMessageToSecondaryOptions = Readonly<{
  /** Base URL of the Java Signal-Server fixture (no trailing
   *  slash). */
  fixtureUrl: string;
  /** The registered primary whose account holds the linked
   *  secondary. The primary's password authenticates the PUT
   *  /v1/messages call; its serialised ACI identity keypair
   *  drives the libsignal session-encrypt side. */
  primary: RegisteredPrimaryDevice;
  /** The linked secondary recorded by `completePendingLink`. */
  secondary: LinkedSecondaryRecord;
  /** Plain-text data-message body. Will be wrapped in a
   *  `Proto.Content` protobuf and padded before encryption. */
  body: string;
  /** Optional client timestamp to embed in the
   *  `IncomingMessageList`. Defaults to `Date.now()`. */
  timestamp?: number;
  /** Optional User-Agent string for the PUT. Defaults to
   *  `rinq-mp007-s2/1.0`. */
  userAgent?: string;
}>;

export type SendDataMessageToSecondaryResult = Readonly<{
  /** HTTP status code from `PUT /v1/messages/{primary.aci}`. The
   *  helper throws if this is not 200, so the field exists only
   *  for assertions on the success path. */
  status: number;
  /** Parsed `SendMessageResponse` body from Signal-Server. */
  serverResponse: Readonly<{ needsSync: boolean }>;
  /** `CiphertextMessage.type()` returned by `signalEncrypt`. The
   *  first message in a fresh session is
   *  `CiphertextMessageType.PreKey` (numeric value 3) which maps
   *  1:1 to Signal-Server `Envelope.Type.PREKEY_MESSAGE`. */
  ciphertextType: number;
  /** Length in bytes of the encrypted ciphertext body queued on
   *  the secondary's server-side queue. The eventual S3 receive
   *  scaffold will pop a frame of approximately this size. */
  ciphertextBytesLength: number;
  /** Length in bytes of the unencrypted padded `Proto.Content`
   *  before encryption. */
  paddedContentBytesLength: number;
  /** The client timestamp the helper attached to the message. */
  timestamp: number;
}>;

/**
 * MP-007 S5.2 - exported so the sibling call-message sender can
 * reuse the same primary-side libsignal store without duplicating
 * the implementation.
 *
 * @internal
 */
export class PrimaryIdentityKeyStore extends IdentityKeyStore {
  readonly #identityKeyPair: IdentityKeyPair;
  readonly #registrationId: number;
  readonly #peers = new Map<string, PublicKey>();

  constructor(identityKeyPair: IdentityKeyPair, registrationId: number) {
    super();
    this.#identityKeyPair = identityKeyPair;
    this.#registrationId = registrationId;
  }

  async getIdentityKey(): Promise<PrivateKey> {
    return this.#identityKeyPair.privateKey;
  }

  async getLocalRegistrationId(): Promise<number> {
    return this.#registrationId;
  }

  async saveIdentity(
    address: ProtocolAddress,
    key: PublicKey
  ): Promise<IdentityChange> {
    const id = `${address.name()}.${address.deviceId()}`;
    const existing = this.#peers.get(id);
    this.#peers.set(id, key);
    if (existing == null) {
      return IdentityChange.NewOrUnchanged;
    }
    if (
      Buffer.compare(
        Buffer.from(existing.serialize()),
        Buffer.from(key.serialize())
      ) === 0
    ) {
      return IdentityChange.NewOrUnchanged;
    }
    return IdentityChange.ReplacedExisting;
  }

  async isTrustedIdentity(
    _address: ProtocolAddress,
    _key: PublicKey,
    _direction: Direction
  ): Promise<boolean> {
    // Test-only fixture: trust every peer's identity. Production
    // donor code uses a real `isTrustedIdentity` against persisted
    // identity records.
    return true;
  }

  async getIdentity(address: ProtocolAddress): Promise<PublicKey | null> {
    return this.#peers.get(`${address.name()}.${address.deviceId()}`) ?? null;
  }
}

/**
 * MP-007 S5.2 - exported so the sibling call-message sender can
 * share the same in-memory session store.
 *
 * @internal
 */
export class PrimarySessionStore extends SessionStore {
  readonly #sessions = new Map<string, SessionRecord>();

  async saveSession(
    address: ProtocolAddress,
    record: SessionRecord
  ): Promise<void> {
    this.#sessions.set(`${address.name()}.${address.deviceId()}`, record);
  }

  async getSession(address: ProtocolAddress): Promise<SessionRecord | null> {
    return (
      this.#sessions.get(`${address.name()}.${address.deviceId()}`) ?? null
    );
  }

  async getExistingSessions(
    addresses: ReadonlyArray<ProtocolAddress>
  ): Promise<Array<SessionRecord>> {
    const result: Array<SessionRecord> = [];
    for (const address of addresses) {
      const record = this.#sessions.get(
        `${address.name()}.${address.deviceId()}`
      );
      if (record != null) {
        result.push(record);
      }
    }
    return result;
  }
}

function padToBucket(
  plaintext: Uint8Array<ArrayBuffer>
): Uint8Array<ArrayBuffer> {
  // Signal pads outgoing plaintext to the next 160-byte bucket by
  // appending a `0x80` marker followed by zeros. The receiving
  // side's unpad walks back from the tail looking for `0x80`. The
  // `rinqProfileTransport.node.ts` (S1) `unpad` helper at
  // `ProfileDecryptContext.unpad` matches this format exactly.
  const targetLength =
    Math.floor(plaintext.length / PADDING_BUCKET_BYTES + 1) *
    PADDING_BUCKET_BYTES;
  const padded = new Uint8Array(targetLength);
  padded.set(plaintext);
  padded[plaintext.length] = 0x80;
  return padded;
}

/**
 * MP-007 S5.2 - exported so the sibling call-message sender can
 * reuse the exact same 160-byte padding bucket used by the data
 * message sender.
 *
 * @internal
 */
export { padToBucket };

function emptyDataMessage(body: string): Proto.DataMessage.Params {
  return {
    body,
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
  };
}

/**
 * Encrypt a plain-text `body` for the linked secondary identified
 * by `secondary` and `PUT /v1/messages/{primary.aci}` against the
 * local Signal-Server fixture. Returns metadata on the queued
 * envelope (status, server response, ciphertext type/size, client
 * timestamp).
 *
 * Throws on any non-200 response from Signal-Server. Production
 * Signal infrastructure is forbidden — `fixtureUrl` MUST point at
 * a local `Signal-Server -Ptest-server` fixture.
 */
export async function sendDataMessageToSecondary(
  options: SendDataMessageToSecondaryOptions
): Promise<SendDataMessageToSecondaryResult> {
  const fixtureUrl = options.fixtureUrl.replace(/\/+$/, '');
  const timestamp = options.timestamp ?? Date.now();
  const userAgent = options.userAgent ?? 'rinq-mp007-s2/1.0';

  // 1. Primary-side libsignal stores.
  const aciKeyPair = IdentityKeyPair.deserialize(
    options.primary.aciIdentityKeyPairSerialized
  );
  const identityStore = new PrimaryIdentityKeyStore(
    aciKeyPair,
    options.primary.registrationId
  );
  const sessionStore = new PrimarySessionStore();

  // 2. Build PreKeyBundle from the secondary's recorded public
  //    material. The secondary did not upload one-time prekeys at
  //    link time (only signed prekey + last-resort kyber prekey
  //    via `buildPendingLinkDeviceRequestBody`), so `prekey_id`
  //    and `prekey` are null here — the kyber last-resort fills
  //    the post-quantum slot.
  const bundle = PreKeyBundle.new(
    options.secondary.registrationId,
    options.secondary.deviceId,
    null, // prekey_id (no one-time EC prekey uploaded at link)
    null, // prekey (same)
    options.secondary.aciSignedPreKey.keyId,
    options.secondary.aciSignedPreKey.publicKey,
    options.secondary.aciSignedPreKey.signature,
    options.secondary.aciIdentityKeyPair.publicKey,
    options.secondary.aciLastResortKyberPreKey.keyId,
    options.secondary.aciLastResortKyberPreKey.publicKey,
    options.secondary.aciLastResortKyberPreKey.signature
  );

  const primaryAddress = ProtocolAddress.new(options.primary.aci, 1);
  const secondaryAddress = ProtocolAddress.new(
    options.secondary.aci,
    options.secondary.deviceId
  );
  await processPreKeyBundle(
    bundle,
    secondaryAddress,
    primaryAddress,
    sessionStore,
    identityStore
  );

  // 3. Encode `Proto.Content` with a single `dataMessage`, then
  //    pad and encrypt.
  const contentBytes = Proto.Content.encode({
    content: { dataMessage: emptyDataMessage(options.body) },
    senderKeyDistributionMessage: null,
    pniSignatureMessage: null,
  });
  const paddedContent = padToBucket(contentBytes);
  const ciphertextMessage = await signalEncrypt(
    paddedContent,
    secondaryAddress,
    primaryAddress,
    sessionStore,
    identityStore
  );
  const ciphertextBytes = ciphertextMessage.serialize();
  const ciphertextType = ciphertextMessage.type();

  // Sanity check: the FIRST ciphertext from a fresh
  // `processPreKeyBundle` session is always
  // `CiphertextMessageType.PreKey` (numeric value 3, matching
  // `MessageProtos.Envelope.Type.PREKEY_MESSAGE`). If libsignal
  // ever returns a different type for a fresh session, the test
  // should fail loudly so we know to revisit the wire shape.
  if (ciphertextType !== CiphertextMessageType.PreKey) {
    throw new Error(
      'sendDataMessageToSecondary: expected PreKey-type ciphertext for ' +
        'first message in a fresh session, got ' +
        String(ciphertextType)
    );
  }

  // 4. PUT /v1/messages/{primary.aci}.
  const url = `${fixtureUrl}/v1/messages/${encodeURIComponent(options.primary.aci)}`;
  const auth = Buffer.from(
    `${options.primary.aci}:${options.primary.password}`,
    'utf-8'
  ).toString('base64');

  const requestBody = {
    messages: [
      {
        type: ciphertextType,
        destinationDeviceId: options.secondary.deviceId,
        destinationRegistrationId: options.secondary.registrationId,
        content: Buffer.from(ciphertextBytes).toString('base64'),
      },
    ],
    online: false,
    urgent: true,
    timestamp,
  };

  const response = await fetch(url, {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      'user-agent': userAgent,
      authorization: `Basic ${auth}`,
    },
    body: JSON.stringify(requestBody),
  });

  const responseText = await response.text();
  if (response.status !== 200) {
    throw new Error(
      `PUT /v1/messages/${options.primary.aci} returned HTTP ${response.status}; body: ${responseText}`
    );
  }

  let parsed: { needsSync?: unknown };
  try {
    parsed = JSON.parse(responseText) as { needsSync?: unknown };
  } catch (error) {
    throw new Error(
      `PUT /v1/messages: malformed JSON response body: ${responseText}`
    );
  }

  return {
    status: response.status,
    serverResponse: { needsSync: parsed.needsSync === true },
    ciphertextType,
    ciphertextBytesLength: ciphertextBytes.length,
    paddedContentBytesLength: paddedContent.length,
    timestamp,
  };
}
