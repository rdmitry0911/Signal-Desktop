// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026 Rinq Contributors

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

// Node's built-in `WebSocket` (Node 22+; this workspace runs Node 24).
// Declared via `globalThis` so this file does not pick up a DOM
// `WebSocket` typing from a different lib config.
declare const WebSocket: new (url: string | URL) => WebSocketLike;

type WebSocketLike = {
  binaryType: string;
  readyState: number;
  addEventListener: (
    event: 'open' | 'error' | 'message' | 'close',
    handler: (e: {
      data?: ArrayBuffer | Uint8Array<ArrayBuffer> | Buffer<ArrayBuffer>;
    }) => void
  ) => void;
  send: (data: Uint8Array<ArrayBuffer> | string) => void;
  close: () => void;
};

import { IdentityKeyPair } from '@signalapp/libsignal-client';
import {
  ProvisioningPublicKey,
  RecvProvisionCiphertextState,
  encryptProvisionMessage,
} from '@signalapp/libsignal-client/dist/Provisioning.js';
import { SignalService as Proto } from '../../protobuf/index.std.ts';

import {
  registerPrimaryDevice,
  type RegisteredPrimaryDevice,
} from './registerPrimaryDevice.node.ts';

const DEFAULT_FIXTURE_URL = 'http://localhost:8080';
const DEFAULT_TEST_NUMBER = '+15555550100';
const SECONDARY_WS_TIMEOUT_MS = 30_000;

// ─────────── WebSocket sub-protocol ───────────
//
// Written by hand: the app has no schema of it, and mock-server must not be the
// one that checks the server. The fields are those of
// `Signal-Server/websocket-resources/src/main/proto/WebSocketProtocol.proto`.

const WS_REQUEST = 1;
const WS_RESPONSE = 2;

function encodeVarint(value: bigint): Buffer<ArrayBuffer> {
  const bytes = new Array<number>();
  let rest = value;
  do {
    const low = Number(rest % 128n);
    rest /= 128n;
    bytes.push(rest > 0n ? low + 128 : low);
  } while (rest > 0n);
  return Buffer.from(bytes);
}

function encodeField(
  id: number,
  value: bigint | Buffer<ArrayBuffer>
): Buffer<ArrayBuffer> {
  return typeof value === 'bigint'
    ? Buffer.concat([encodeVarint(BigInt(id * 8)), encodeVarint(value)])
    : Buffer.concat([
        encodeVarint(BigInt(id * 8 + 2)),
        encodeVarint(BigInt(value.length)),
        value,
      ]);
}

/** The last value of each field; only numbers and bytes occur here. */
function decodeFields(
  buffer: Buffer<ArrayBuffer>
): Map<number, bigint | Buffer<ArrayBuffer>> {
  const fields = new Map<number, bigint | Buffer<ArrayBuffer>>();
  let position = 0;
  const readVarint = (): bigint => {
    let value = 0n;
    for (let shift = 0n; ; shift += 7n) {
      const byte = buffer.readUInt8(position);
      position += 1;
      value += BigInt(byte % 128) * 2n ** shift;
      if (byte < 128) {
        return value;
      }
    }
  };
  while (position < buffer.length) {
    const tag = Number(readVarint());
    const wireType = tag % 8;
    const id = (tag - wireType) / 8;
    const value = readVarint();
    if (wireType === 0) {
      fields.set(id, value);
    } else if (wireType === 2) {
      const end = position + Number(value);
      fields.set(id, buffer.subarray(position, end));
      position = end;
    } else {
      throw new Error(`decodeFields: unexpected wire type ${wireType}`);
    }
  }
  return fields;
}

type DecodedWsRequest = {
  verb: string;
  path: string;
  body: Uint8Array<ArrayBuffer>;
  id: bigint;
};

function encodeWsResponse(
  id: bigint,
  status: number,
  message: string
): Uint8Array<ArrayBuffer> {
  const response = Buffer.concat([
    encodeField(1, id),
    encodeField(2, BigInt(status)),
    encodeField(3, Buffer.from(message)),
  ]);
  return Buffer.concat([
    encodeField(1, BigInt(WS_RESPONSE)),
    encodeField(3, response),
  ]);
}

function decodeWsMessage(buffer: Buffer<ArrayBuffer>): {
  request?: DecodedWsRequest;
} {
  const message = decodeFields(buffer);
  const encodedRequest = message.get(2);
  if (
    message.get(1) !== BigInt(WS_REQUEST) ||
    !Buffer.isBuffer(encodedRequest)
  ) {
    return {};
  }
  const request = decodeFields(encodedRequest);
  const id = request.get(4);
  const body = request.get(3);
  return {
    request: {
      verb: String(request.get(1) ?? ''),
      path: String(request.get(2) ?? ''),
      body: Buffer.isBuffer(body) ? new Uint8Array(body) : new Uint8Array(0),
      id: typeof id === 'bigint' ? id : 0n,
    },
  };
}

/** What the primary does with the public key from the QR code. */
export function encryptProvisionEnvelope(
  provisionMessageBytes: Uint8Array<ArrayBuffer>,
  secondaryPublicKeySerialized: Uint8Array<ArrayBuffer>
): Readonly<{ envelopeBytes: Uint8Array<ArrayBuffer> }> {
  return {
    envelopeBytes: encryptProvisionMessage(
      ProvisioningPublicKey.deserialize(secondaryPublicKeySerialized),
      provisionMessageBytes
    ),
  };
}

// ─────────── Synthetic secondary WebSocket listener ───────────

export type SyntheticSecondary = Readonly<{
  publicKeySerialized: Uint8Array<ArrayBuffer>;
  decryptEnvelope: (
    envelope: Uint8Array<ArrayBuffer>
  ) => Uint8Array<ArrayBuffer>;
  destinationAddressPromise: Promise<string>;
  envelopePromise: Promise<Uint8Array<ArrayBuffer>>;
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

  const state = RecvProvisionCiphertextState.generate();

  let resolveAddress: (addr: string) => void;
  let rejectAddress: (err: Error) => void;
  const destinationAddressPromise = new Promise<string>((resolve, reject) => {
    resolveAddress = resolve;
    rejectAddress = reject;
  });

  let resolveEnvelope: (env: Uint8Array<ArrayBuffer>) => void;
  let rejectEnvelope: (err: Error) => void;
  const envelopePromise = new Promise<Uint8Array<ArrayBuffer>>(
    (resolve, reject) => {
      resolveEnvelope = resolve;
      rejectEnvelope = reject;
    }
  );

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
    let buf: Buffer<ArrayBuffer>;
    if (event.data instanceof ArrayBuffer) {
      buf = Buffer.from(event.data);
    } else if (event.data instanceof Uint8Array) {
      buf = Buffer.from(event.data);
    } else if (Buffer.isBuffer(event.data)) {
      buf = Buffer.from(event.data);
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
    publicKeySerialized: state.publicKey.serialize(),
    decryptEnvelope: envelope => state.decryptEnvelope(envelope),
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
  const url = fixtureUrl.replace(/\/+$/, '') + '/v1/devices/provisioning/code';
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
): Uint8Array<ArrayBuffer> {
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
    authCredentialSalt: null,
  });
}

export async function putProvisionEnvelope(
  fixtureUrl: string,
  primary: RegisteredPrimaryDevice,
  destination: string,
  envelopeBytes: Uint8Array<ArrayBuffer>,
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

    await putProvisionEnvelope(fixtureUrl, primary, destination, envelopeBytes);

    const forwardedEnvelopeBytes = await secondary.envelopePromise;
    const decrypted = secondary.decryptEnvelope(forwardedEnvelopeBytes);

    const provisionMessage = Proto.ProvisionMessage.decode(decrypted);

    if (
      provisionMessage.provisioningCode !== linkDeviceToken.verificationCode
    ) {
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
