// Copyright 2026 Rinq Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * G2b-2 — Primary-device provisioning-send helper against the local
 * /home/dima/Projects/Signal-Server (Java dropwizard `-Ptest-server`)
 * fixture from G2.
 *
 * Per the cycle prompt for `G2b_2_provisioning_send`, this module is
 * **cycle 2** of the four-cycle G2b decomposition. It consumes a
 * `RegisteredPrimaryDevice` produced by G2b-1
 * (`registerPrimaryDevice.node.ts`), requests a `LinkDeviceToken` via
 * `GET /v1/devices/provisioning/code`, builds a valid `ProvisionMessage`
 * protobuf, encrypts it via a libsignal-compatible
 * `ProvisioningCipher` algorithm, and PUTs the envelope to
 * `/v1/provisioning/{destination}` on the Java fixture. The verifier
 * pairs this with a synthetic secondary WebSocket listener that
 * receives the forwarded envelope from the server, decrypts it, and
 * asserts the `provisioningCode` matches the `LinkDeviceToken` plus
 * expected identity/account fields are present.
 *
 * SCOPE FENCE:
 *   - Does NOT drive Signal-Desktop's `ts/textsecure/Provisioner.preload.ts`
 *     end-to-end — that is G2b-3.
 *   - Does NOT call `PUT /v1/devices/link` to actually create the
 *     secondary device — also G2b-3.
 *   - Does NOT package a unified `PrimaryDeviceFixture` API surface —
 *     that is G2b-4.
 *   - Does NOT integrate with the rejected G11c-b boundary harness.
 *
 * Does NOT use `@signalapp/mock-server` as the verification server.
 * The mock-server `src/crypto.js#encryptProvisionMessage` was inspected
 * for protocol shape only — the encryption algorithm below is an
 * independent implementation of the documented Signal protocol
 * (HKDF-SHA256 + AES-256-CBC + HMAC-SHA256 envelope), not a copy of
 * mock-server runtime code. The verification server is the real Java
 * Signal-Server fixture from G2.
 *
 * Wire shape sources of truth:
 *
 *   - `Signal-Server/service/src/main/java/.../controllers/DeviceController.java`
 *     (`GET /v1/devices/provisioning/code` → `LinkDeviceToken`).
 *   - `Signal-Server/service/src/main/java/.../util/LinkDeviceToken.java`
 *     (JSON shape: `{ verificationCode, tokenIdentifier }`).
 *   - `Signal-Server/service/src/main/java/.../controllers/ProvisioningController.java`
 *     (`PUT /v1/provisioning/{destination}` requires `@Auth` and a
 *     `ProvisioningMessage { body: base64 }` JSON body; the body is
 *     base64 of the serialized `ProvisionEnvelope` protobuf).
 *   - `Signal-Server/service/src/main/java/.../entities/ProvisioningMessage.java`
 *     (`{ body: <base64 of envelope bytes> }`).
 *   - `Signal-Server/websocket-resources/src/main/proto/WebSocketProtocol.proto`
 *     (the `WebSocketMessage` / `WebSocketRequestMessage` /
 *     `WebSocketResponseMessage` framing the provisioning WebSocket
 *     uses).
 *   - `Signal-Desktop/protos/DeviceMessages.proto` (`ProvisioningAddress`,
 *     `ProvisionEnvelope`, `ProvisionMessage`). Compiled types are
 *     consumed via `Signal-Desktop/ts/protobuf/index.std.ts`.
 *   - `Signal-Server/service/src/main/java/.../websocket/ProvisioningConnectListener.java`
 *     (server-side framing: sends `PUT /v1/address` with
 *     ProvisioningAddress body, then forwards the envelope as
 *     `PUT /v1/message`).
 *   - `node_modules/@signalapp/mock-server/src/crypto.js`
 *     (`encryptProvisionMessage`) — read for protocol reference; the
 *     algorithm constants and HKDF label "TextSecure Provisioning
 *     Message" are public Signal protocol constants, not mock-server
 *     internals.
 */

import * as crypto from 'node:crypto';
import protobufjs from 'protobufjs';

// Node's built-in `WebSocket` (Node 22+; this workspace runs Node 24).
// Declared via `globalThis` so this file does not pick up a DOM
// `WebSocket` typing from a different lib config.
declare const WebSocket: {
  new (url: string | URL): WebSocketLike;
};

type WebSocketLike = {
  binaryType: string;
  readyState: number;
  addEventListener: (
    event: 'open' | 'error' | 'message' | 'close',
    handler: (e: { data?: ArrayBuffer | Uint8Array | Buffer }) => void
  ) => void;
  send: (data: Uint8Array | string) => void;
  close: () => void;
};

import {
  IdentityKeyPair,
  PrivateKey,
  hkdf,
} from '@signalapp/libsignal-client';
import { SignalService as Proto } from '../../protobuf/index.std.js';

import {
  registerPrimaryDevice,
  type RegisteredPrimaryDevice,
} from './registerPrimaryDevice.node.js';

const DEFAULT_FIXTURE_URL = 'http://localhost:8080';
const DEFAULT_TEST_NUMBER = '+15555550100';
const SECONDARY_WS_TIMEOUT_MS = 30_000;
const HKDF_LABEL = Buffer.from('TextSecure Provisioning Message');

// ─────────── WebSocket sub-protocol (hand-rolled via protobufjs) ───────────
//
// Defined as a local protobufjs Root rather than imported from
// @signalapp/mock-server because the cycle prompt forbids using
// mock-server as the verification server and we don't want a
// transitive dependency on its compiled output. The schema mirrors
// `Signal-Server/websocket-resources/src/main/proto/WebSocketProtocol.proto`
// exactly.

const WS_PROTOCOL_ROOT = protobufjs.Root.fromJSON({
  nested: {
    signalservice: {
      nested: {
        WebSocketRequestMessage: {
          fields: {
            verb: { type: 'string', id: 1 },
            path: { type: 'string', id: 2 },
            body: { type: 'bytes', id: 3 },
            headers: { type: 'string', id: 5, rule: 'repeated' },
            id: { type: 'uint64', id: 4 },
          },
        },
        WebSocketResponseMessage: {
          fields: {
            id: { type: 'uint64', id: 1 },
            status: { type: 'uint32', id: 2 },
            message: { type: 'string', id: 3 },
            headers: { type: 'string', id: 5, rule: 'repeated' },
            body: { type: 'bytes', id: 4 },
          },
        },
        WebSocketMessage: {
          fields: {
            type: { type: 'WebSocketMessage.Type', id: 1 },
            request: { type: 'WebSocketRequestMessage', id: 2 },
            response: { type: 'WebSocketResponseMessage', id: 3 },
          },
          nested: {
            Type: {
              values: { UNKNOWN: 0, REQUEST: 1, RESPONSE: 2 },
            },
          },
        },
      },
    },
  },
});

const WebSocketMessageType =
  WS_PROTOCOL_ROOT.lookupType('signalservice.WebSocketMessage');
const WebSocketResponseMessageType = WS_PROTOCOL_ROOT.lookupType(
  'signalservice.WebSocketResponseMessage'
);

type DecodedWsRequest = {
  verb: string;
  path: string;
  body: Buffer;
  id: bigint;
};

function encodeWsResponse(
  id: bigint,
  status: number,
  message: string
): Uint8Array {
  const responseMsg = WebSocketResponseMessageType.create({
    id,
    status,
    message,
    headers: [],
    body: new Uint8Array(0),
  });
  const wsMsg = WebSocketMessageType.create({
    type: 2, // RESPONSE
    response: responseMsg,
  });
  return WebSocketMessageType.encode(wsMsg).finish();
}

function decodeWsMessage(buffer: Buffer): {
  request?: DecodedWsRequest;
} {
  const decoded = WebSocketMessageType.decode(buffer) as unknown as {
    type: number;
    request?: {
      verb: string;
      path: string;
      body: Uint8Array;
      id: bigint | number;
    };
  };
  if (decoded.type === 1 && decoded.request) {
    return {
      request: {
        verb: decoded.request.verb,
        path: decoded.request.path,
        body: Buffer.from(decoded.request.body),
        id: BigInt(decoded.request.id),
      },
    };
  }
  return {};
}

// ─────────── ProvisioningCipher (independent libsignal-compatible impl) ───────────

export type EncryptedProvisionEnvelope = Readonly<{
  envelopeBytes: Uint8Array;
  ephemeralPublicKey: Uint8Array;
}>;

/**
 * Encrypt a serialized `ProvisionMessage` bytes for the given
 * secondary public key, producing a serialized `ProvisionEnvelope`
 * ready for `PUT /v1/provisioning/{destination}`.
 *
 * Algorithm (Signal protocol, public spec; matches
 * libsignal-protocol-java's `ProvisioningCipher.encrypt`):
 *
 *   ephemeralPriv := Curve25519.generate()
 *   agreement    := ephemeralPriv.agree(secondaryPub)
 *   secrets      := HKDF-SHA256(agreement, "", "TextSecure Provisioning Message", 64)
 *   aesKey       := secrets[0..32]
 *   macKey       := secrets[32..64]
 *   iv           := randomBytes(16)
 *   ciphertext   := AES-256-CBC(aesKey, iv, provisionMessageBytes)
 *   versioned    := 0x01 || iv || ciphertext
 *   mac          := HMAC-SHA256(macKey, versioned)
 *   body         := versioned || mac
 *
 *   ProvisionEnvelope := { publicKey: ephemeralPriv.publicKey.serialize(), body }
 */
export function encryptProvisionEnvelope(
  provisionMessageBytes: Uint8Array,
  secondaryPublicKeySerialized: Uint8Array
): EncryptedProvisionEnvelope {
  const ephemeralPriv = PrivateKey.generate();
  const ephemeralPub = ephemeralPriv.getPublicKey();

  // Reconstruct the secondary's PublicKey from its serialized form.
  // PublicKey.deserialize accepts the 33-byte Curve25519 wire form.
  const PublicKey = (
    require('@signalapp/libsignal-client') as typeof import('@signalapp/libsignal-client')
  ).PublicKey;
  const secondaryPub = PublicKey.deserialize(secondaryPublicKeySerialized);

  const agreement = ephemeralPriv.agree(secondaryPub);
  // libsignal `hkdf(outputLength, ikm, label, salt)`: label is the
  // info parameter, salt is null/empty for provisioning.
  const secrets = Buffer.from(
    hkdf(64, agreement, HKDF_LABEL, null)
  );
  const aesKey = secrets.subarray(0, 32);
  const macKey = secrets.subarray(32, 64);

  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-cbc', aesKey, iv);
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.from(provisionMessageBytes)),
    cipher.final(),
  ]);

  const versioned = Buffer.concat([Buffer.from([0x01]), iv, ciphertext]);
  const mac = crypto
    .createHmac('sha256', macKey)
    .update(versioned)
    .digest();
  const body = Buffer.concat([versioned, mac]);

  const envelope = Proto.ProvisionEnvelope.encode({
    publicKey: ephemeralPub.serialize(),
    body,
  });

  return {
    envelopeBytes: envelope,
    ephemeralPublicKey: ephemeralPub.serialize(),
  };
}

export function decryptProvisionEnvelope(
  envelopeBytes: Uint8Array,
  secondaryPrivateKey: PrivateKey
): Uint8Array {
  const envelope = Proto.ProvisionEnvelope.decode(envelopeBytes);
  if (envelope.publicKey == null || envelope.body == null) {
    throw new Error('decryptProvisionEnvelope: envelope missing publicKey/body');
  }
  const PublicKey = (
    require('@signalapp/libsignal-client') as typeof import('@signalapp/libsignal-client')
  ).PublicKey;
  const ephemeralPub = PublicKey.deserialize(Buffer.from(envelope.publicKey));

  const agreement = secondaryPrivateKey.agree(ephemeralPub);
  const secrets = Buffer.from(hkdf(64, agreement, HKDF_LABEL, null));
  const aesKey = secrets.subarray(0, 32);
  const macKey = secrets.subarray(32, 64);

  const body = Buffer.from(envelope.body);
  if (body.length < 1 + 16 + 32) {
    throw new Error('decryptProvisionEnvelope: body too short');
  }
  const version = body[0];
  if (version !== 0x01) {
    throw new Error(
      `decryptProvisionEnvelope: unexpected version 0x${version.toString(16)}`
    );
  }
  const macStart = body.length - 32;
  const mac = body.subarray(macStart);
  const versioned = body.subarray(0, macStart);
  const expectedMac = crypto
    .createHmac('sha256', macKey)
    .update(versioned)
    .digest();
  if (!crypto.timingSafeEqual(mac, expectedMac)) {
    throw new Error('decryptProvisionEnvelope: MAC verification failed');
  }
  const iv = versioned.subarray(1, 17);
  const ciphertext = versioned.subarray(17);
  const decipher = crypto.createDecipheriv('aes-256-cbc', aesKey, iv);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

// ─────────── Synthetic secondary WebSocket listener ───────────

export type SyntheticSecondary = Readonly<{
  publicKeySerialized: Uint8Array;
  privateKey: PrivateKey;
  destinationAddressPromise: Promise<string>;
  envelopePromise: Promise<Uint8Array>;
  close(): void;
}>;

/**
 * Open a `/v1/websocket/provisioning/` WebSocket against the given
 * fixture, parse the server's `PUT /v1/address` frame to extract the
 * provisioning UUID (the `destination` for
 * `PUT /v1/provisioning/{destination}`), and stand by to receive the
 * forwarded envelope as `PUT /v1/message`. Returns a synthetic
 * secondary identity (Curve25519 keypair) whose serialized public key
 * the primary must use for `encryptProvisionEnvelope`.
 *
 * Uses Node's built-in `WebSocket` (Node 22+). The ws frames are
 * binary; each frame is a serialized `WebSocketMessage` per
 * `Signal-Server/websocket-resources/.../WebSocketProtocol.proto`.
 */
export async function openSyntheticSecondary(
  fixtureUrl: string
): Promise<SyntheticSecondary> {
  const wsUrl =
    fixtureUrl.replace(/^http/, 'ws').replace(/\/+$/, '') +
    '/v1/websocket/provisioning/';
  const ws: WebSocketLike = new WebSocket(wsUrl);
  ws.binaryType = 'arraybuffer';

  const privateKey = PrivateKey.generate();
  const publicKey = privateKey.getPublicKey();

  let resolveAddress: (addr: string) => void;
  let rejectAddress: (err: Error) => void;
  const destinationAddressPromise = new Promise<string>((resolve, reject) => {
    resolveAddress = resolve;
    rejectAddress = reject;
  });

  let resolveEnvelope: (env: Uint8Array) => void;
  let rejectEnvelope: (err: Error) => void;
  const envelopePromise = new Promise<Uint8Array>((resolve, reject) => {
    resolveEnvelope = resolve;
    rejectEnvelope = reject;
  });

  const timer = setTimeout(() => {
    rejectAddress(new Error('synthetic-secondary: address timeout'));
    rejectEnvelope(new Error('synthetic-secondary: envelope timeout'));
    try {
      ws.close();
    } catch {
      /* already closed */
    }
  }, SECONDARY_WS_TIMEOUT_MS);

  ws.addEventListener('open', () => {
    /* nothing — server initiates */
  });
  ws.addEventListener('error', (e: unknown) => {
    rejectAddress(
      new Error(`synthetic-secondary WebSocket error: ${String(e)}`)
    );
    rejectEnvelope(
      new Error(`synthetic-secondary WebSocket error: ${String(e)}`)
    );
  });
  ws.addEventListener('message', (event: { data?: unknown }) => {
    let buf: Buffer;
    if (event.data instanceof ArrayBuffer) {
      buf = Buffer.from(event.data);
    } else if (event.data instanceof Uint8Array) {
      buf = Buffer.from(event.data);
    } else if (Buffer.isBuffer(event.data)) {
      buf = event.data;
    } else {
      return;
    }
    const decoded = decodeWsMessage(buf);
    if (decoded.request == null) return;
    const req = decoded.request;
    if (req.verb === 'PUT' && req.path === '/v1/address') {
      const address = Proto.ProvisioningAddress.decode(req.body).address;
      if (address) {
        resolveAddress(address);
      } else {
        rejectAddress(
          new Error('synthetic-secondary: empty ProvisioningAddress.address')
        );
      }
      try {
        ws.send(encodeWsResponse(req.id, 200, 'OK'));
      } catch {
        /* send error is non-fatal here */
      }
      return;
    }
    if (req.verb === 'PUT' && req.path === '/v1/message') {
      resolveEnvelope(req.body);
      try {
        ws.send(encodeWsResponse(req.id, 200, 'OK'));
      } catch {
        /* */
      }
      try {
        ws.close();
      } catch {
        /* */
      }
      clearTimeout(timer);
      return;
    }
  });

  return {
    publicKeySerialized: publicKey.serialize(),
    privateKey,
    destinationAddressPromise,
    envelopePromise,
    close() {
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        /* */
      }
    },
  };
}

// ─────────── Primary side: LinkDeviceToken request and envelope send ───────────

export type LinkDeviceToken = Readonly<{
  verificationCode: string;
  tokenIdentifier: string;
}>;

export async function requestLinkDeviceToken(
  fixtureUrl: string,
  primary: RegisteredPrimaryDevice,
  userAgent: string = 'rinq-g2b2/1.0'
): Promise<LinkDeviceToken> {
  const url =
    fixtureUrl.replace(/\/+$/, '') + '/v1/devices/provisioning/code';
  // AccountAuthenticator parses the basic-auth username as
  // `<accountId>` or `<accountId>.<deviceId>` per `getIdentifierAndDeviceId`.
  // Post-registration the canonical username is the ACI UUID; the
  // phone number is only the username during the bootstrap
  // `POST /v1/registration` call.
  const auth = Buffer.from(
    `${primary.aci}:${primary.password}`,
    'utf-8'
  ).toString('base64');
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      accept: 'application/json',
      'user-agent': userAgent,
      authorization: `Basic ${auth}`,
    },
  });
  const text = await response.text();
  if (response.status !== 200) {
    throw new Error(
      `GET /v1/devices/provisioning/code returned HTTP ${response.status}; body: ${text}`
    );
  }
  const parsed = JSON.parse(text) as LinkDeviceToken;
  if (!parsed.verificationCode || !parsed.tokenIdentifier) {
    throw new Error(
      `GET /v1/devices/provisioning/code: missing verificationCode/tokenIdentifier in body: ${text}`
    );
  }
  return parsed;
}

/**
 * Build a ProvisionMessage protobuf for the registered primary
 * device. Matches the field set Signal-Desktop's `Provisioner.preload.ts`
 * `prepareLinkData` consumes (`number`, `provisioningCode`,
 * `aciKeyPair`, `pniKeyPair`, `aci`, `pni`, `profileKey`).
 *
 * `masterKey` is filled with 32 zero bytes; spec marks it deprecated
 * but "required by linked devices" (DeviceMessages.proto:41). Real
 * primary devices derive it from `accountEntropyPool`; the test
 * fixture path doesn't yet exercise the SVR backup chain, so a
 * zero-master plus an explicit `accountEntropyPool` keeps the field
 * present without leaking ambiguity.
 */
export function buildProvisionMessage(
  primary: RegisteredPrimaryDevice,
  provisioningCode: string
): Uint8Array {
  const aciIdentityKeyPair = IdentityKeyPair.deserialize(
    Buffer.from(primary.aciIdentityKeyPairSerialized)
  );
  const pniIdentityKeyPair = IdentityKeyPair.deserialize(
    Buffer.from(primary.pniIdentityKeyPairSerialized)
  );

  const masterKey = Buffer.alloc(32, 0);
  // 64-character hex-encoded entropy pool (32 bytes of randomness).
  // The Java fixture does not validate the AEP shape end-to-end at
  // this stage; G2b-3 / G2b-4 may need to thread the same value into
  // an SVR backup-chain mock.
  const accountEntropyPool = crypto.randomBytes(32).toString('hex');

  return Proto.ProvisionMessage.encode({
    aciIdentityKeyPublic: aciIdentityKeyPair.publicKey.serialize(),
    aciIdentityKeyPrivate: aciIdentityKeyPair.privateKey.serialize(),
    pniIdentityKeyPublic: pniIdentityKeyPair.publicKey.serialize(),
    pniIdentityKeyPrivate: pniIdentityKeyPair.privateKey.serialize(),
    aci: primary.aci,
    pni: primary.pni,
    number: primary.number,
    provisioningCode,
    userAgent: 'rinq-g2b2/1.0',
    profileKey: primary.profileKey,
    readReceipts: false,
    provisioningVersion: 1,
    masterKey,
    ephemeralBackupKey: null,
    accountEntropyPool,
    mediaRootBackupKey: null,
    aciBinary: null,
    pniBinary: null,
  });
}

export async function putProvisionEnvelope(
  fixtureUrl: string,
  primary: RegisteredPrimaryDevice,
  destination: string,
  envelopeBytes: Uint8Array,
  userAgent: string = 'rinq-g2b2/1.0'
): Promise<void> {
  const url =
    fixtureUrl.replace(/\/+$/, '') +
    `/v1/provisioning/${encodeURIComponent(destination)}`;
  const auth = Buffer.from(
    `${primary.aci}:${primary.password}`,
    'utf-8'
  ).toString('base64');
  const body = JSON.stringify({
    body: Buffer.from(envelopeBytes).toString('base64'),
  });
  const response = await fetch(url, {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      'user-agent': userAgent,
      authorization: `Basic ${auth}`,
    },
    body,
  });
  // The server returns 204 NO CONTENT on success.
  if (response.status !== 204) {
    const text = await response.text();
    throw new Error(
      `PUT /v1/provisioning/${destination} returned HTTP ${response.status}; body: ${text}`
    );
  }
}

// ─────────── End-to-end primary→secondary envelope flow ───────────

export type ProvisionEnvelopeFlowResult = Readonly<{
  destination: string;
  linkDeviceToken: LinkDeviceToken;
  provisionMessage: import('../../protobuf/compiled.std.js').signalservice.ProvisionMessage;
}>;

export async function runProvisionEnvelopeFlow(
  options: {
    fixtureUrl?: string;
    primary?: RegisteredPrimaryDevice;
    number?: string;
  } = {}
): Promise<ProvisionEnvelopeFlowResult> {
  const fixtureUrl = options.fixtureUrl ?? DEFAULT_FIXTURE_URL;
  const primary =
    options.primary ??
    (await registerPrimaryDevice({
      fixtureUrl,
      number: options.number ?? DEFAULT_TEST_NUMBER,
    }));

  const secondary = await openSyntheticSecondary(fixtureUrl);
  try {
    const destination = await secondary.destinationAddressPromise;

    const linkDeviceToken = await requestLinkDeviceToken(fixtureUrl, primary);

    const provisionMessageBytes = buildProvisionMessage(
      primary,
      linkDeviceToken.verificationCode
    );

    const { envelopeBytes } = encryptProvisionEnvelope(
      provisionMessageBytes,
      secondary.publicKeySerialized
    );

    await putProvisionEnvelope(
      fixtureUrl,
      primary,
      destination,
      envelopeBytes
    );

    const forwardedEnvelopeBytes = await secondary.envelopePromise;
    const decrypted = decryptProvisionEnvelope(
      forwardedEnvelopeBytes,
      secondary.privateKey
    );

    const provisionMessage = Proto.ProvisionMessage.decode(decrypted);

    if (provisionMessage.provisioningCode !== linkDeviceToken.verificationCode) {
      throw new Error(
        `provisioningCode mismatch: ProvisionMessage=${provisionMessage.provisioningCode} ` +
          `LinkDeviceToken.verificationCode=${linkDeviceToken.verificationCode}`
      );
    }
    if (provisionMessage.number !== primary.number) {
      throw new Error(
        `ProvisionMessage.number mismatch: got ${provisionMessage.number}, ` +
          `expected ${primary.number}`
      );
    }
    if (provisionMessage.aci !== primary.aci) {
      throw new Error(
        `ProvisionMessage.aci mismatch: got ${provisionMessage.aci}, ` +
          `expected ${primary.aci}`
      );
    }
    if (provisionMessage.pni !== primary.pni) {
      throw new Error(
        `ProvisionMessage.pni mismatch: got ${provisionMessage.pni}, ` +
          `expected ${primary.pni}`
      );
    }

    return {
      destination,
      linkDeviceToken,
      provisionMessage,
    };
  } finally {
    secondary.close();
  }
}

// ─────────── CLI entrypoint ───────────

async function cliMain(): Promise<void> {
  const fixtureUrl = process.env.G2B2_FIXTURE_URL ?? DEFAULT_FIXTURE_URL;
  const number = process.env.G2B2_NUMBER ?? DEFAULT_TEST_NUMBER;
  try {
    const result = await runProvisionEnvelopeFlow({ fixtureUrl, number });
    process.stdout.write(
      `g2b2-result: ${JSON.stringify({
        destination: result.destination,
        tokenIdentifier: result.linkDeviceToken.tokenIdentifier,
        provisioningCode: result.linkDeviceToken.verificationCode,
        receivedAci: result.provisionMessage.aci,
        receivedPni: result.provisionMessage.pni,
        receivedNumber: result.provisionMessage.number,
      })}\n`
    );
    process.exit(0);
  } catch (err) {
    process.stderr.write(
      `g2b2-error: ${err instanceof Error ? err.message : String(err)}\n`
    );
    process.exit(1);
  }
}

if (require.main === module) {
  void cliMain();
}
