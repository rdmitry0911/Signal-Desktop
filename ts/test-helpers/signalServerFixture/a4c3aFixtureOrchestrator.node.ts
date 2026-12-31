// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026 Rinq Contributors

/**
 * ANDROID_UI_E2E_001 substrate slices A4c.3a + A4c.3c —
 * primary-device orchestrator CLI for the Java `-Ptest-server`
 * fixture, exposed to the Signal-plugin bash verifiers in
 * `Signal-plugin/scripts/`.
 *
 * Originally added in A4c.3a (first sub-slice of A4c.3) per
 * moderator decomposition `sig_20260501T200442_0300_84fae08a`.
 * Extended in A4c.3c with PROVISION-AS-PRIMARY mode to drive a
 * real provision envelope into a captured Android secondary
 * URL.
 *
 * Three modes (selected by env, evaluated in this order):
 *
 *   1. PROVISION-AS-PRIMARY mode (`A4C3C_TARGET_URL` set) —
 *      A4c.3c. Takes a captured
 *      `sgnl://linkdevice?uuid=<dest>&pub_key=<b64>` URL from
 *      the Android emulator's UI dump after the donor's
 *      `LinkDeviceHandler.startLinking` rendered it, registers
 *      a primary device against the fixture, requests a
 *      `LinkDeviceToken`, builds a `ProvisionMessage` for that
 *      primary, encrypts it to the captured secondary's
 *      pub_key, and PUTs the envelope to
 *      `/v1/provisioning/{destination}` on the fixture. The
 *      Android secondary's `ProvisioningSocket` is already
 *      waiting on the WebSocket for the forwarded envelope, so
 *      the fixture forwards it and the donor's
 *      `LinkDeviceHandler` then decrypts the envelope and runs
 *      `RegistrationRepository.registerAsLinkedDevice`. Result
 *      line carries `primaryAci`, `destination`,
 *      `verificationCode`, and `targetUrl`.
 *
 *   2. URL-PARSE mode (`A4C3A_QR_URL` set, no
 *      `A4C3C_TARGET_URL`) — A4c.3a. Parses the captured URL
 *      and prints uuid + pub_key byte length. This is the
 *      parsing primitive A4c.3b uses to assert the post-swap
 *      donor produces real fixture-issued URLs.
 *
 *   3. SYNTHETIC mode (neither env set) — A4c.3a. Runs the
 *      existing `runProvisionEnvelopeFlow` end-to-end self-loop:
 *      register primary, open synthetic secondary against the
 *      fixture, primary sends provision envelope to itself,
 *      decrypt + validate ProvisionMessage. Used by the A4c.3a
 *      verifier as the substrate proof.
 *
 * Wire-shape sources of truth:
 *   - `Signal-Desktop/ts/test-helpers/signalServerFixture/sendProvisionEnvelope.node.ts`
 *     `runProvisionEnvelopeFlow`, `registerPrimaryDevice`,
 *     `requestLinkDeviceToken`, `buildProvisionMessage`,
 *     `encryptProvisionEnvelope`, `putProvisionEnvelope`
 *   - `Signal-Server/service/.../controllers/ProvisioningController.java`
 *     `PUT /v1/provisioning/{destination}` shape
 *   - `sgnl://linkdevice?uuid=<address>&pub_key=<base64>` URL
 *     emitted by `Signal-Android/.../provisioning/ProvisioningSocket.kt`
 *     `generateProvisioningUrl`
 *
 * Result line:
 *
 *     a4c3a-result: {"mode":"synthetic","primaryAci":"…","destination":"…","verificationCode":"…"}
 *     a4c3a-result: {"mode":"url-parse","uuid":"…","pubKeyByteLength":33}
 *     a4c3a-result: {"mode":"provision-as-primary","primaryAci":"…","destination":"…","verificationCode":"…","targetUrl":"…","pubKeyByteLength":33}
 */

import {
  buildProvisionMessage,
  encryptProvisionEnvelope,
  putProvisionEnvelope,
  requestLinkDeviceToken,
  runProvisionEnvelopeFlow,
  type LinkDeviceToken,
  type ProvisionEnvelopeFlowResult,
} from './sendProvisionEnvelope.node.ts';
import { registerPrimaryDevice } from './registerPrimaryDevice.node.ts';

const DEFAULT_FIXTURE_URL = 'http://localhost:8080';
const DEFAULT_TEST_NUMBER = '+15555550100';

type SyntheticResult = Readonly<{
  mode: 'synthetic';
  primaryAci: string;
  primaryPni: string;
  primaryNumber: string;
  destination: string;
  verificationCode: string;
}>;

type UrlParseResult = Readonly<{
  mode: 'url-parse';
  uuid: string;
  pubKeyByteLength: number;
}>;

type ProvisionAsPrimaryResult = Readonly<{
  mode: 'provision-as-primary';
  primaryAci: string;
  primaryPni: string;
  primaryNumber: string;
  destination: string;
  verificationCode: string;
  targetUrl: string;
  pubKeyByteLength: number;
}>;

function parseSgnlLinkDeviceUrl(rawUrl: string): {
  uuid: string;
  pubKeyBytes: Uint8Array<ArrayBuffer>;
} {
  // Android's UI dump escapes `&` as `&amp;` inside `text="…"`
  // attributes. Allow callers to pass either form.
  const normalised = rawUrl.replace(/&amp;/g, '&');
  if (!normalised.startsWith('sgnl://linkdevice')) {
    throw new Error(`not a sgnl://linkdevice URL: ${rawUrl.slice(0, 64)}`);
  }
  const queryIndex = normalised.indexOf('?');
  if (queryIndex < 0) {
    throw new Error('sgnl URL has no query string');
  }
  const params = new URLSearchParams(normalised.slice(queryIndex + 1));
  const uuid = params.get('uuid');
  const pubKey = params.get('pub_key');
  if (!uuid) {
    throw new Error('sgnl URL missing uuid');
  }
  if (!pubKey) {
    throw new Error('sgnl URL missing pub_key');
  }
  // libsignal-server emits the pub_key as standard base64.
  // Tolerate base64url (- and _ replacements) and missing
  // padding for forward compatibility.
  const padded = pubKey
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(Math.ceil(pubKey.length / 4) * 4, '=');
  const pubKeyBytes = Buffer.from(padded, 'base64');
  if (pubKeyBytes.length === 0) {
    throw new Error('sgnl URL pub_key did not base64-decode');
  }
  return { uuid, pubKeyBytes: new Uint8Array(pubKeyBytes) };
}

async function runSynthetic(): Promise<SyntheticResult> {
  const fixtureUrl = process.env.A4C3A_FIXTURE_URL ?? DEFAULT_FIXTURE_URL;
  const number = process.env.A4C3A_NUMBER ?? DEFAULT_TEST_NUMBER;
  const flow: ProvisionEnvelopeFlowResult = await runProvisionEnvelopeFlow({
    fixtureUrl,
    number,
  });
  return {
    mode: 'synthetic',
    primaryAci: flow.provisionMessage.aci ?? '',
    primaryPni: flow.provisionMessage.pni ?? '',
    primaryNumber: flow.provisionMessage.number ?? '',
    destination: flow.destination,
    verificationCode: flow.linkDeviceToken.verificationCode,
  };
}

function runUrlParse(rawUrl: string): UrlParseResult {
  const { uuid, pubKeyBytes } = parseSgnlLinkDeviceUrl(rawUrl);
  return {
    mode: 'url-parse',
    uuid,
    pubKeyByteLength: pubKeyBytes.length,
  };
}

async function runProvisionAsPrimary(
  targetUrl: string
): Promise<ProvisionAsPrimaryResult> {
  const fixtureUrl = process.env.A4C3A_FIXTURE_URL ?? DEFAULT_FIXTURE_URL;
  const number = process.env.A4C3A_NUMBER ?? DEFAULT_TEST_NUMBER;

  const { uuid: destination, pubKeyBytes } = parseSgnlLinkDeviceUrl(targetUrl);

  // Register a primary device against the fixture. This produces
  // the ACI/PNI/identityKeyPair/profileKey state the secondary
  // (Android donor's `LinkDeviceHandler.startLinking`) needs in
  // its incoming `ProvisionMessage`.
  const primary = await registerPrimaryDevice({ fixtureUrl, number });

  // Request a verification code via
  // `GET /v1/devices/provisioning/code`. The same code is echoed
  // back by the secondary in `PUT /v1/devices/link` after it
  // decrypts the ProvisionMessage; the fixture cross-checks them.
  const linkDeviceToken: LinkDeviceToken = await requestLinkDeviceToken(
    fixtureUrl,
    primary
  );

  // Build the ProvisionMessage payload (primary identity +
  // verification code) and encrypt it to the secondary's
  // captured pub_key.
  const provisionMessageBytes = buildProvisionMessage(
    primary,
    linkDeviceToken.verificationCode
  );

  const { envelopeBytes } = encryptProvisionEnvelope(
    provisionMessageBytes,
    pubKeyBytes
  );

  // Forward the envelope to the secondary's address. The
  // fixture's ProvisioningController forwards it to whichever
  // ProvisioningSocket is currently subscribed to that
  // address — which on the Android emulator is the donor's
  // `ProvisioningSocket.connect()` from
  // `LinkDeviceHandler.startLinking`.
  await putProvisionEnvelope(fixtureUrl, primary, destination, envelopeBytes);

  return {
    mode: 'provision-as-primary',
    primaryAci: primary.aci,
    primaryPni: primary.pni,
    primaryNumber: primary.number,
    destination,
    verificationCode: linkDeviceToken.verificationCode,
    targetUrl,
    pubKeyByteLength: pubKeyBytes.length,
  };
}

async function main(): Promise<void> {
  const targetUrl = process.env.A4C3C_TARGET_URL;
  const parseUrl = process.env.A4C3A_QR_URL;
  let result: SyntheticResult | UrlParseResult | ProvisionAsPrimaryResult;
  if (targetUrl) {
    result = await runProvisionAsPrimary(targetUrl);
  } else if (parseUrl) {
    result = runUrlParse(parseUrl);
  } else {
    result = await runSynthetic();
  }
  // eslint-disable-next-line no-console
  console.log(`a4c3a-result: ${JSON.stringify(result)}`);
}

main().catch(err => {
  // eslint-disable-next-line no-console
  console.error(
    `a4c3a-fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`
  );
  process.exit(1);
});
