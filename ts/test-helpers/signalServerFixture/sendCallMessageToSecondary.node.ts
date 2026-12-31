// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026 Rinq Contributors

/**
 * MP-007 S5.2 - companion to
 * `sendDataMessageToSecondary.node.ts`. Builds and queues a real
 * `Proto.CallMessage.offer` envelope for a linked secondary against
 * the local Signal-Server fixture.
 *
 * This helper exists so the multi-profile wake-drain harness can
 * exercise the incoming-call / ringing branch without duplicating
 * the primary-side libsignal session setup or the HTTP PUT framing
 * used by the data-message sender.
 */

import * as crypto from 'node:crypto';

import {
  CiphertextMessageType,
  IdentityKeyPair,
  PreKeyBundle,
  ProtocolAddress,
  processPreKeyBundle,
  signalEncrypt,
} from '@signalapp/libsignal-client';

import { SignalService as Proto } from '../../protobuf/index.std.ts';
import type { RegisteredPrimaryDevice } from './registerPrimaryDevice.node.ts';
import type { LinkedSecondaryRecord } from './sendDataMessageToSecondary.node.ts';
import {
  PrimaryIdentityKeyStore,
  PrimarySessionStore,
  padToBucket,
} from './sendDataMessageToSecondary.node.ts';

export type CallOfferKind = 'audio' | 'video';

export type SendCallMessageToSecondaryOptions = Readonly<{
  fixtureUrl: string;
  primary: RegisteredPrimaryDevice;
  secondary: LinkedSecondaryRecord;
  offerKind?: CallOfferKind;
  callId?: bigint;
  timestamp?: number;
  userAgent?: string;
}>;

export type SendCallMessageToSecondaryResult = Readonly<{
  status: number;
  serverResponse: Readonly<{ needsSync: boolean }>;
  ciphertextType: number;
  ciphertextBytesLength: number;
  paddedContentBytesLength: number;
  callId: bigint;
  callIdString: string;
  offerKind: CallOfferKind;
  timestamp: number;
}>;

function randomUint64(): bigint {
  const buf = crypto.randomBytes(8);
  return BigInt.asUintN(63, buf.readBigUInt64BE(0));
}

export async function sendCallMessageToSecondary(
  options: SendCallMessageToSecondaryOptions
): Promise<SendCallMessageToSecondaryResult> {
  const fixtureUrl = options.fixtureUrl.replace(/\/+$/, '');
  const timestamp = options.timestamp ?? Date.now();
  const userAgent = options.userAgent ?? 'rinq-mp007-s5-2-call/1.0';
  const offerKind = options.offerKind ?? 'audio';
  const callId = options.callId ?? randomUint64();

  const aciKeyPair = IdentityKeyPair.deserialize(
    options.primary.aciIdentityKeyPairSerialized
  );
  const identityStore = new PrimaryIdentityKeyStore(
    aciKeyPair,
    options.primary.registrationId
  );
  const sessionStore = new PrimarySessionStore();

  const bundle = PreKeyBundle.new(
    options.secondary.registrationId,
    options.secondary.deviceId,
    null,
    null,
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

  const offerType =
    offerKind === 'video'
      ? Proto.CallMessage.Offer.Type.OFFER_VIDEO_CALL
      : Proto.CallMessage.Offer.Type.OFFER_AUDIO_CALL;

  const contentBytes = Proto.Content.encode({
    content: {
      callMessage: {
        offer: {
          id: callId,
          type: offerType,
          opaque: new Uint8Array([
            0x6f, 0x70, 0x61, 0x71, 0x75, 0x65, 0x2d, 0x6d, 0x70, 0x30, 0x30,
            0x37,
          ]),
        },
        answer: null,
        iceUpdate: [],
        busy: null,
        hangup: null,
        destinationDeviceId: null,
        opaque: null,
      },
    },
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

  if (ciphertextType !== CiphertextMessageType.PreKey) {
    throw new Error(
      'sendCallMessageToSecondary: expected PreKey-type ciphertext for ' +
        'first message in a fresh session, got ' +
        String(ciphertextType)
    );
  }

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
      `sendCallMessageToSecondary: PUT /v1/messages/${options.primary.aci} ` +
        `returned HTTP ${response.status}; body: ${responseText}`
    );
  }

  let parsed: { needsSync?: unknown };
  try {
    parsed = JSON.parse(responseText) as { needsSync?: unknown };
  } catch (err) {
    throw new Error(
      `sendCallMessageToSecondary: PUT /v1/messages: malformed JSON response body: ${responseText}`
    );
  }

  return {
    status: response.status,
    serverResponse: { needsSync: parsed.needsSync === true },
    ciphertextType,
    ciphertextBytesLength: ciphertextBytes.length,
    paddedContentBytesLength: paddedContent.length,
    callId,
    callIdString: callId.toString(),
    offerKind,
    timestamp,
  };
}
