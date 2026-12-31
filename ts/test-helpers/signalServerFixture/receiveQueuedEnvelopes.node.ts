// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026 Rinq Contributors

/**
 * MP-007 substrate slice S3 — authenticated message-receive
 * scaffold for a linked secondary against the local Signal-Server
 * fixture.
 *
 * Per `docs/multi-profile-acceptance-spec.md` §"MP-007 Wake And
 * Background Drain", the eventual `signal/drainProfileTransport`
 * donor handler must pop queued envelopes from the local fixture,
 * classify them via the S1 `classifyEnvelopeBytes` helper, and
 * return a list of `DrainTransportEvent`s for the plugin's wake
 * handler. This module implements the *receive* half of the round
 * trip the S2 helper (`sendDataMessageToSecondary.node.ts`) sends
 * the *send* half of.
 *
 * Wire flow:
 *
 *   1. Build an HTTP Basic auth header for the secondary using the
 *      Signal-Server canonical username format
 *      `<aci>.<deviceId>:<password>`. The deviceId suffix is
 *      MANDATORY for non-primary devices — Signal-Server's
 *      `AuthenticatedDevice` filter resolves the device by
 *      `(account, deviceId)` and only defaults to `deviceId=1`
 *      when the suffix is omitted.
 *   2. Poll `GET /v1/messages` against the fixture every
 *      `pollIntervalMs` until either at least `minMessages`
 *      envelopes arrive in the response or `budgetMs` elapses.
 *      The endpoint
 *      (`Signal-Server/.../controllers/MessageController.java:765`,
 *      `getPendingMessages`) returns
 *      `OutgoingMessageEntityList = { messages:
 *      OutgoingMessageEntity[], more: boolean }`.
 *   3. For each `OutgoingMessageEntity`, reconstruct the canonical
 *      `Proto.Envelope` from the JSON fields and encode it back to
 *      bytes. The reconstructed envelope is byte-equivalent to
 *      what the donor's eventual production `MessageReceiver`
 *      WebSocket pipeline would deliver — its `body` is suitable
 *      for direct consumption by S1's
 *      `classifyEnvelopeBytes(body)`.
 *
 * Ack semantics — INTENTIONALLY NOT performed in this slice:
 *
 *   Signal-Server's REST `GET /v1/messages` endpoint returns
 *   queued envelopes WITHOUT removing them from the per-device
 *   message cache. The production Signal-Desktop client
 *   acknowledges retrieved messages over the
 *   `/v1/websocket/?login=<aci>.<deviceId>&password=<pwd>`
 *   binary-protocol authenticated WebSocket (the "MessagePipe"
 *   protocol) — the REST GET path is a fallback. There is NO REST
 *   `DELETE /v1/messages/{guid}` endpoint in
 *   `Signal-Server/service/.../controllers/MessageController.java`;
 *   ack flows exclusively through the WebSocket protocol.
 *
 *   For this S3 substrate slice the helper deliberately leaves
 *   envelopes on the queue so a single round-trip is observable
 *   and the test stays fixture-driven. The eventual S4 donor
 *   `signal/drainProfileTransport` handler will own the canonical
 *   ack — either by extending this scaffold to open an
 *   authenticated WebSocket and walk the binary
 *   `WebSocketRequestMessage` / `WebSocketResponseMessage` ACK
 *   protocol, or by calling the S5 plugin's `seen_events`
 *   idempotency check (the plugin's
 *   `rinq-plugins/multi-profile/src/handler.rs:547-580`
 *   `mark_seen_event` arm already prevents duplicate processing
 *   on repeated drains).
 *
 * Repository boundary: this is generic donor test-helper
 * substrate per the moderator's S3 routing
 * (`cycle_20260501T133614_0300_af87dd8e`). No plugin policy, no
 * shell-state policy, no donor handler wiring — that is S4/S5.
 */

import { SignalService as Proto } from '../../protobuf/index.std.ts';

const DEFAULT_BUDGET_MS = 10_000;
const DEFAULT_POLL_INTERVAL_MS = 50;
const DEFAULT_MIN_MESSAGES = 1;

export type ReceiveQueuedEnvelopesOptions = Readonly<{
  /** Base URL of the Java Signal-Server fixture (no trailing
   *  slash). */
  fixtureUrl: string;
  /** ACI of the linked secondary (== primary.aci, since
   *  secondaries share the account-level identity). */
  secondaryAci: string;
  /** Device id assigned by `PUT /v1/devices/link`. Always 2 for
   *  the first link in the test-server fixture. Required as the
   *  auth-username suffix. */
  secondaryDeviceId: number;
  /** Random password chosen at link time. */
  secondaryPassword: string;
  /** Total wall-clock budget for the receive loop. The helper
   *  polls `GET /v1/messages` until at least `minMessages`
   *  envelopes arrive or this budget elapses. Default 10000 ms. */
  budgetMs?: number;
  /** Minimum number of envelopes the helper must observe before
   *  returning successfully. Throws if the budget elapses before
   *  this threshold. Default 1. */
  minMessages?: number;
  /** Interval between successive `GET /v1/messages` polls.
   *  Default 50 ms. */
  pollIntervalMs?: number;
  /** Optional User-Agent string. Default `rinq-mp007-s3/1.0`. */
  userAgent?: string;
}>;

export type ReceivedEnvelope = Readonly<{
  /** Server GUID assigned by Signal-Server when the message was
   *  queued. Stable across REST GET retries. */
  serverGuid: string;
  /** `Envelope.Type` numeric value — for the first message in a
   *  fresh session this is `3` (PREKEY_MESSAGE). Matches what
   *  S2's `sendDataMessageToSecondary` reported in
   *  `sendCiphertextType`. */
  type: number;
  /** Encrypted ciphertext bytes (the `CiphertextMessage`
   *  serialized form). Length matches S2's
   *  `sendCiphertextBytesLength` for the round trip. */
  contentBytes: Uint8Array<ArrayBuffer>;
  /** Source service id (sender's ACI string) per
   *  `OutgoingMessageEntity.sourceUuid`. */
  sourceServiceId: string | null;
  /** Source device id per `OutgoingMessageEntity.sourceDevice`. */
  sourceDevice: number;
  /** Destination service id per
   *  `OutgoingMessageEntity.destinationUuid`. */
  destinationServiceId: string;
  /** Client timestamp the SENDER attached on PUT. */
  clientTimestamp: number;
  /** Server timestamp the FIXTURE assigned when queuing. */
  serverTimestamp: number;
  /** Story flag. */
  story: boolean;
  /** Urgent flag. */
  urgent: boolean;
  /** Re-encoded canonical `Proto.Envelope` bytes — directly
   *  consumable by S1's `classifyEnvelopeBytes(body)`. */
  envelopeBytes: Uint8Array<ArrayBuffer>;
}>;

export type ReceiveQueuedEnvelopesResult = Readonly<{
  envelopes: ReadonlyArray<ReceivedEnvelope>;
  /** Server-reported `more` flag from the final
   *  `OutgoingMessageEntityList`. */
  more: boolean;
  /** Wall-clock ms from first GET to the GET that returned
   *  >= `minMessages` envelopes. */
  elapsedMs: number;
  /** Number of `GET /v1/messages` calls made. >= 1. */
  getRequestCount: number;
}>;

type RawOutgoingMessageEntity = Readonly<{
  guid: string;
  type: number;
  timestamp: number;
  sourceUuid?: string | null;
  sourceDevice?: number | null;
  destinationUuid?: string;
  updatedPni?: string | null;
  /** base64-encoded ciphertext bytes. */
  content?: string | null;
  serverTimestamp?: number;
  urgent?: boolean;
  story?: boolean;
  reportSpamToken?: string | null;
}>;

type RawOutgoingMessageEntityList = Readonly<{
  messages?: ReadonlyArray<RawOutgoingMessageEntity>;
  more?: boolean;
}>;

function decodeBase64(
  value: string | null | undefined
): Uint8Array<ArrayBuffer> {
  if (value == null || value === '') {
    return new Uint8Array(0);
  }
  return new Uint8Array(Buffer.from(value, 'base64'));
}

function encodeEnvelope(
  entity: RawOutgoingMessageEntity
): Uint8Array<ArrayBuffer> {
  // Re-encode the JSON entity into a canonical Proto.Envelope. The
  // S1 ProfileDecryptContext.classifyEnvelopeBytes consumes the
  // resulting bytes as if they came off the production
  // MessageReceiver WebSocket pipeline — both flows ultimately
  // wrap a Signal-Server `MessageProtos.Envelope`.
  const contentBytes = decodeBase64(entity.content);
  const reportSpamTokenBytes =
    entity.reportSpamToken != null
      ? decodeBase64(entity.reportSpamToken)
      : null;

  return Proto.Envelope.encode({
    type: entity.type,
    sourceServiceId: entity.sourceUuid ?? null,
    sourceDeviceId: entity.sourceDevice ?? null,
    destinationServiceId: entity.destinationUuid ?? null,
    clientTimestamp: BigInt(entity.timestamp ?? 0),
    content: contentBytes,
    serverGuid: entity.guid,
    serverTimestamp: BigInt(entity.serverTimestamp ?? 0),
    ephemeral: null,
    urgent: entity.urgent ?? null,
    updatedPni: entity.updatedPni ?? null,
    story: entity.story ?? null,
    reportSpamToken: reportSpamTokenBytes,
    sourceServiceIdBinary: null,
    destinationServiceIdBinary: null,
    serverGuidBinary: null,
    updatedPniBinary: null,
  });
}

function toReceivedEnvelope(
  entity: RawOutgoingMessageEntity
): ReceivedEnvelope {
  const contentBytes = decodeBase64(entity.content);
  return {
    serverGuid: entity.guid,
    type: entity.type,
    contentBytes,
    sourceServiceId: entity.sourceUuid ?? null,
    sourceDevice: entity.sourceDevice ?? 0,
    destinationServiceId: entity.destinationUuid ?? '',
    clientTimestamp: entity.timestamp ?? 0,
    serverTimestamp: entity.serverTimestamp ?? 0,
    story: entity.story === true,
    urgent: entity.urgent === true,
    envelopeBytes: encodeEnvelope(entity),
  };
}

function sleepMs(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms);
  });
}

/**
 * Poll `GET /v1/messages` against the local Signal-Server fixture
 * authenticated as the linked secondary, return parsed envelopes
 * once at least `minMessages` have arrived (or throw if the budget
 * elapses first).
 *
 * The helper does NOT acknowledge retrieved messages — see the
 * file-level "Ack semantics" comment for the rationale and the S4
 * boundary.
 */
export async function receiveQueuedEnvelopes(
  options: ReceiveQueuedEnvelopesOptions
): Promise<ReceiveQueuedEnvelopesResult> {
  const fixtureUrl = options.fixtureUrl.replace(/\/+$/, '');
  const budgetMs = options.budgetMs ?? DEFAULT_BUDGET_MS;
  const minMessages = options.minMessages ?? DEFAULT_MIN_MESSAGES;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const userAgent = options.userAgent ?? 'rinq-mp007-s3/1.0';

  const url = `${fixtureUrl}/v1/messages`;
  // Signal-Server canonical auth-username format: `<aci>.<deviceId>`.
  // The `.<deviceId>` suffix is required for non-primary devices;
  // omitting it would default to deviceId=1 and the queue lookup
  // would target the primary instead of the linked secondary.
  const authUsername = `${options.secondaryAci}.${options.secondaryDeviceId}`;
  const auth = Buffer.from(
    `${authUsername}:${options.secondaryPassword}`,
    'utf-8'
  ).toString('base64');

  const startedAt = Date.now();
  let getRequestCount = 0;
  let lastBody: RawOutgoingMessageEntityList = { messages: [], more: false };

  while (Date.now() - startedAt <= budgetMs) {
    getRequestCount += 1;

    const response = await fetch(url, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        'user-agent': userAgent,
        authorization: `Basic ${auth}`,
      },
    });
    const responseText = await response.text();
    if (response.status !== 200) {
      throw new Error(
        `GET /v1/messages returned HTTP ${response.status}; body: ${responseText}`
      );
    }
    let parsed: RawOutgoingMessageEntityList;
    try {
      parsed = JSON.parse(responseText) as RawOutgoingMessageEntityList;
    } catch (error) {
      throw new Error(
        `GET /v1/messages: malformed JSON response body: ${responseText}`
      );
    }
    lastBody = parsed;
    const messages = parsed.messages ?? [];
    if (messages.length >= minMessages) {
      const elapsedMs = Date.now() - startedAt;
      return {
        envelopes: messages.map(toReceivedEnvelope),
        more: parsed.more === true,
        elapsedMs,
        getRequestCount,
      };
    }

    if (Date.now() - startedAt + pollIntervalMs > budgetMs) {
      break;
    }
    await sleepMs(pollIntervalMs);
  }

  const observed = (lastBody.messages ?? []).length;
  throw new Error(
    `receiveQueuedEnvelopes: timed out after ${budgetMs}ms; ` +
      `observed ${observed} envelope(s) across ${getRequestCount} GET ` +
      `/v1/messages calls, expected at least ${minMessages}`
  );
}
