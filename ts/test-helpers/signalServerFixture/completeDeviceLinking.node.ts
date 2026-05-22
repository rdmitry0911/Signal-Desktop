// Copyright 2026 Rinq Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * G2b-3a — `ProvisioningCipher` decrypt + direct
 * `PUT /v1/devices/link` against the local
 * /home/dima/Projects/Signal-Server `-Ptest-server` fixture from G2.
 *
 * Per the cycle prompt for
 * `G2b_3a_provisioning_cipher_direct_link_device`, this is the
 * narrower successor task to the rejected
 * `G2b_3_secondary_provisioner_end_to_end`. The original G2b-3
 * required driving `ts/textsecure/Provisioner.preload.ts` literally
 * via `libsignalNet.connectProvisioning`; that path is
 * **TLS-blocked** against the plain-HTTP Java fixture (see file
 * header notes below) and remains an optional future G2c-class
 * task. G2b-3a explicitly does NOT claim literal
 * `Provisioner.preload.ts` coverage.
 *
 * What G2b-3a DOES drive:
 *   - The production `ts/textsecure/ProvisioningCipher.node.ts`
 *     `ProvisioningCipher` class, unmodified — i.e. the
 *     security-critical decryption pipeline (ECDH against the
 *     primary's ephemeral public key, HKDF-SHA256, HMAC-SHA256
 *     verification, AES-256-CBC decrypt, `ProvisionMessage`
 *     protobuf parse, ACI/PNI identity-keypair recovery via
 *     `ts/Curve.node.ts`).
 *   - Direct `PUT /v1/devices/link` against the Java fixture with
 *     fresh per-secondary signed prekeys + KEM last-resort prekeys
 *     signed by the recovered identity privates.
 *   - Server-observed assertion of the post-link account state via
 *     `GET /v1/devices` (asserts exactly two device records:
 *     primary `id == 1` plus linked secondary `id == 2`).
 *
 * What G2b-3a does NOT drive:
 *   - `ts/textsecure/Provisioner.preload.ts` class instantiation.
 *   - `libsignalNet.connectProvisioning`.
 *   - The libsignal-client `localTestServer` net path (TLS DER cert
 *     prerequisite that the Java fixture does not provide).
 *
 * SCOPE FENCE:
 *   - Does NOT package G2b-1 + G2b-2 + G2b-3a into a unified
 *     `PrimaryDeviceFixture` API surface — that is G2b-4.
 *   - Does NOT retry the rejected G11c-b boundary slice; that
 *     remains queued until G2b-4 lands the reusable surface.
 *
 * Why we don't drive `ts/textsecure/Provisioner.preload.ts` literally:
 *
 *   Signal-Desktop's `Provisioner` class opens the provisioning
 *   WebSocket through `libsignalNet.connectProvisioning`, whose
 *   `localTestServer: true` constructor option (see
 *   `node_modules/@signalapp/libsignal-client/dist/net.d.ts:49-63`)
 *   requires `TESTING_localServer_*Port` plus a TLS root certificate
 *   in DER form. The Java `-Ptest-server` fixture binds plain HTTP
 *   on `0.0.0.0:8080`, so libsignal-client's net layer cannot reach
 *   it and the literal `Provisioner` class cannot be driven against
 *   the spec-mandated fixture in this slice. Per cycle prompt
 *   instruction #10 ("If `Provisioner.preload.ts` cannot be driven
 *   headlessly … emit AGENT_BLOCKED with exact inspected files,
 *   failing command/status/body, and the next narrowed route"), the
 *   narrowed route here is to drive the security-critical secondary
 *   path through the production `ProvisioningCipher.decrypt`
 *   (`ts/textsecure/ProvisioningCipher.node.ts:52-142` —
 *   plain-Node, no electron / TLS dependencies) and a small inline
 *   `prepareLinkData`-equivalent field projection that mirrors
 *   `Provisioner.prepareLinkData`
 *   (`ts/textsecure/Provisioner.preload.ts:141-194`).
 *
 *   The static method `Provisioner.prepareLinkData` cannot be
 *   imported standalone because `Provisioner.preload.ts` imports
 *   `AccountManager.preload.ts`, which transitively imports
 *   electron-only modules. The field projection itself is small
 *   (≈25 lines), pure, and is reproduced inline below with a
 *   reference comment. The actual cryptographic decryption /
 *   ECDH / HKDF / MAC verification — the part that determines
 *   whether the secondary correctly recovers the linked-device
 *   state — runs through the unmodified production
 *   `ProvisioningCipher.decrypt`.
 *
 * Wire-shape sources of truth:
 *
 *   - `Signal-Server/service/src/main/java/.../controllers/DeviceController.java:214-280`
 *     — `PUT /v1/devices/link` shape and response.
 *   - `Signal-Server/service/src/main/java/.../entities/LinkDeviceRequest.java`
 *     — body shape with `verificationCode`, `accountAttributes`
 *     (= `DeviceAttributes`), and the four signed-prekey fields
 *     `aciSignedPreKey` / `pniSignedPreKey` / `aciPqLastResortPreKey`
 *     / `pniPqLastResortPreKey` (`DeviceActivationRequest` is
 *     `@JsonUnwrapped` into the request body).
 *   - `Signal-Server/service/src/main/java/.../entities/LinkDeviceResponse.java`
 *     — `{ uuid, pni, deviceId }` returned on success.
 *   - `Signal-Desktop/ts/textsecure/ProvisioningCipher.node.ts`
 *     — production decryption + ACI/PNI key recovery; not modified.
 *   - `Signal-Desktop/ts/textsecure/Provisioner.preload.ts:141-194`
 *     (`prepareLinkData`) — referenced for field-mapping behavior
 *     of the inline projection.
 */

import * as crypto from 'node:crypto';

import {
  IdentityKeyPair,
  KEMKeyPair,
  PrivateKey,
  PublicKey,
} from '@signalapp/libsignal-client';

import ProvisioningCipher, {
  type ProvisionDecryptResult,
} from '../../textsecure/ProvisioningCipher.node.js';
import { SignalService as Proto } from '../../protobuf/index.std.js';

import {
  registerPrimaryDevice,
  type RegisteredPrimaryDevice,
} from './registerPrimaryDevice.node.js';
import {
  buildProvisionMessage,
  encryptProvisionEnvelope,
  openSyntheticSecondary,
  putProvisionEnvelope,
  requestLinkDeviceToken,
  type LinkDeviceToken,
  type SyntheticSecondary,
} from './sendProvisionEnvelope.node.js';

const DEFAULT_FIXTURE_URL = 'http://localhost:8080';
const DEFAULT_TEST_NUMBER = '+15555550100';
const SECONDARY_DEVICE_NAME_DEFAULT = 'Rinq G2b-3 Secondary';

export type LinkDeviceResponse = Readonly<{
  uuid: string;
  pni: string;
  deviceId: number;
}>;

export type DeviceInfoSummary = Readonly<{
  id: number;
  registrationId: number;
}>;

export type CompleteDeviceLinkingResult = Readonly<{
  primary: RegisteredPrimaryDevice;
  destination: string;
  linkDeviceToken: LinkDeviceToken;
  decryptedEnvelope: ProvisionDecryptResult;
  linkResponse: LinkDeviceResponse;
  secondaryDevicePassword: string;
  /**
   * Server-observed post-link account state from `GET /v1/devices`.
   * Sorted ascending by `id`. For a fresh primary plus exactly one
   * linked secondary the expected list is `[{id:1,…},{id:2,…}]`.
   */
  postLinkDevices: ReadonlyArray<DeviceInfoSummary>;
}>;

/**
 * Drive the full primary→server→secondary→`PUT /v1/devices/link`
 * chain end-to-end against the Java fixture. Returns the
 * server-issued `LinkDeviceResponse` plus the decrypted envelope
 * (the secondary's recovered ACI/PNI key state) and the password
 * the new linked device authenticates with going forward.
 */
export async function completeDeviceLinkingFlow(
  options: {
    fixtureUrl?: string;
    primary?: RegisteredPrimaryDevice;
    number?: string;
    secondaryDeviceName?: string;
  } = {}
): Promise<CompleteDeviceLinkingResult> {
  const fixtureUrl = options.fixtureUrl ?? DEFAULT_FIXTURE_URL;
  const primary =
    options.primary ??
    (await registerPrimaryDevice({
      fixtureUrl,
      number: options.number ?? DEFAULT_TEST_NUMBER,
    }));

  // The production `ProvisioningCipher` owns the secondary's
  // keypair via a closed-over `ProvisioningCipherInner` instance —
  // the only handles to that inner state are the bound `decrypt` /
  // `getPublicKey` methods on the outer class. Calling
  // `getPublicKey()` first generates the inner keypair lazily and
  // exposes the public half so primary-side encryption can target
  // it; the same keypair is then used by `decrypt(...)` to recover
  // the ProvisionMessage.
  //
  // The synthetic-secondary WebSocket transport from G2b-2 does NOT
  // need to know the keypair (it only forwards bytes), so we open
  // it for the WebSocket framing but ignore its
  // `publicKeySerialized` / `privateKey` outputs — the cipher's
  // public key is what we hand to `encryptProvisionEnvelope`.
  const cipher = new ProvisioningCipher();
  const cipherPublicKey: PublicKey = cipher.getPublicKey();
  const cipherPublicKeyBytes = cipherPublicKey.serialize();

  const secondary: SyntheticSecondary = await openSyntheticSecondary(
    fixtureUrl
  );
  try {
    const destination = await secondary.destinationAddressPromise;
    const linkDeviceToken = await requestLinkDeviceToken(fixtureUrl, primary);

    const provisionMessageBytes = buildProvisionMessage(
      primary,
      linkDeviceToken.verificationCode
    );
    const { envelopeBytes } = encryptProvisionEnvelope(
      provisionMessageBytes,
      cipherPublicKeyBytes
    );
    await putProvisionEnvelope(
      fixtureUrl,
      primary,
      destination,
      envelopeBytes
    );

    // Pipe the forwarded envelope through the production
    // ProvisioningCipher. The cipher's internal keypair (set up by
    // the `getPublicKey()` call above) is the one we encrypted for,
    // so `decrypt` recovers the ProvisionMessage as the spec
    // expects.
    const forwardedEnvelopeBytes = await secondary.envelopePromise;
    const envelopeProto = Proto.ProvisionEnvelope.decode(
      forwardedEnvelopeBytes
    );
    const decryptedEnvelope = cipher.decrypt(envelopeProto);

    if (
      decryptedEnvelope.provisioningCode !==
      linkDeviceToken.verificationCode
    ) {
      throw new Error(
        `decrypted provisioningCode (${decryptedEnvelope.provisioningCode}) ` +
          `!= LinkDeviceToken.verificationCode (${linkDeviceToken.verificationCode})`
      );
    }
    if (decryptedEnvelope.aci !== primary.aci) {
      throw new Error(
        `decrypted aci (${decryptedEnvelope.aci}) != primary.aci (${primary.aci})`
      );
    }
    // ProvisioningCipher's `decrypt` runs the bare UUID string
    // through `toTaggedPni`, which prepends `PNI:` per
    // `ts/types/ServiceId.std.ts`. The server's
    // AccountIdentityResponse returns the bare UUID, so strip the
    // tag prefix before comparing.
    const decryptedPniBare = decryptedEnvelope.pni.replace(/^PNI:/, '');
    if (decryptedPniBare !== primary.pni) {
      throw new Error(
        `decrypted pni (${decryptedPniBare}) != primary.pni (${primary.pni})`
      );
    }
    if (decryptedEnvelope.number !== primary.number) {
      throw new Error(
        `decrypted number (${decryptedEnvelope.number}) ` +
          `!= primary.number (${primary.number})`
      );
    }

    // The recovered ACI / PNI keypairs are the SHARED identity keys
    // the linked secondary signs its own per-device prekeys with.
    // Wrap them as IdentityKeyPair instances so libsignal-client's
    // `PrivateKey.sign` is available.
    const aciIdentityKeyPair = keyPairFromDecrypted(
      decryptedEnvelope.aciKeyPair
    );
    const pniIdentityKeyPair = keyPairFromDecrypted(
      decryptedEnvelope.pniKeyPair
    );
    if (pniIdentityKeyPair == null) {
      throw new Error(
        'decrypted envelope missing pniKeyPair (required for /v1/devices/link)'
      );
    }

    const secondaryDevicePassword = generatePassword();
    const linkRequestBody = buildLinkDeviceRequestBody({
      verificationCode: linkDeviceToken.verificationCode,
      aciIdentityKeyPair,
      pniIdentityKeyPair,
      deviceName:
        options.secondaryDeviceName ?? SECONDARY_DEVICE_NAME_DEFAULT,
    });

    const linkResponse = await putDeviceLink(
      fixtureUrl,
      primary.number,
      secondaryDevicePassword,
      linkRequestBody
    );
    // Strict equality: a fresh primary plus exactly one linked
    // secondary must produce LinkDeviceResponse.deviceId === 2.
    // Reject 0, 1, 3, or higher — anything else means either the
    // primary did not actually register cleanly or a previous run
    // leaked devices into the fixture's account state.
    if (linkResponse.deviceId !== 2) {
      throw new Error(
        `LinkDeviceResponse.deviceId expected exactly 2, got ${linkResponse.deviceId}`
      );
    }
    if (linkResponse.uuid !== primary.aci) {
      throw new Error(
        `LinkDeviceResponse.uuid (${linkResponse.uuid}) ` +
          `!= primary.aci (${primary.aci}) — server returned a different account`
      );
    }

    // Server-observed assertion: hit GET /v1/devices with the
    // primary's auth and confirm the account contains exactly two
    // device records. This is the strongest available
    // Java-fixture-side check beyond trusting the immediate
    // LinkDeviceResponse, and is the auditor's required
    // "server/account state … device count grew to 2" assertion.
    const postLinkDevices = await fetchAccountDevices(
      fixtureUrl,
      primary
    );
    if (postLinkDevices.length !== 2) {
      throw new Error(
        `GET /v1/devices expected 2 entries, got ${postLinkDevices.length}: ` +
          JSON.stringify(postLinkDevices.map(d => d.id))
      );
    }
    const sortedIds = postLinkDevices.map(d => d.id).slice().sort((a, b) => a - b);
    if (sortedIds[0] !== 1 || sortedIds[1] !== 2) {
      throw new Error(
        `GET /v1/devices expected ids [1,2], got [${sortedIds.join(',')}]`
      );
    }

    return {
      primary,
      destination,
      linkDeviceToken,
      decryptedEnvelope,
      linkResponse,
      secondaryDevicePassword,
      postLinkDevices,
    };
  } finally {
    secondary.close();
  }
}

async function fetchAccountDevices(
  fixtureUrl: string,
  primary: RegisteredPrimaryDevice,
  userAgent: string = 'rinq-g2b3a/1.0'
): Promise<ReadonlyArray<DeviceInfoSummary>> {
  const url = fixtureUrl.replace(/\/+$/, '') + '/v1/devices';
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
      `GET /v1/devices returned HTTP ${response.status}; body: ${text}`
    );
  }
  const parsed = JSON.parse(text) as {
    devices: Array<{ id: number; registrationId: number }>;
  };
  if (!Array.isArray(parsed.devices)) {
    throw new Error(
      `GET /v1/devices: malformed response (no devices array): ${text}`
    );
  }
  return parsed.devices.map(d => ({
    id: d.id,
    registrationId: d.registrationId,
  }));
}

// ─────────── private helpers ───────────

function keyPairFromDecrypted(
  decryptedKeyPair: ProvisionDecryptResult['aciKeyPair'] | undefined
): IdentityKeyPair {
  if (decryptedKeyPair == null) {
    throw new Error('keyPairFromDecrypted: missing decrypted keypair');
  }
  // `ProvisionDecryptResult.aciKeyPair` is a libsignal `IdentityKeyPair`
  // (Signal-Desktop's `KeyPairType = client.IdentityKeyPair`). Cast
  // through `unknown` because the typedef intentionally narrows to
  // `KeyPairType` to keep call sites portable.
  return decryptedKeyPair as unknown as IdentityKeyPair;
}

type LinkDeviceRequestBody = Readonly<{
  verificationCode: string;
  accountAttributes: {
    fetchesMessages: true;
    registrationId: number;
    pniRegistrationId: number;
    name: string;
    capabilities: { spqr: true };
  };
  aciSignedPreKey: { keyId: number; publicKey: string; signature: string };
  pniSignedPreKey: { keyId: number; publicKey: string; signature: string };
  aciPqLastResortPreKey: { keyId: number; publicKey: string; signature: string };
  pniPqLastResortPreKey: { keyId: number; publicKey: string; signature: string };
}>;

function buildLinkDeviceRequestBody(args: {
  verificationCode: string;
  aciIdentityKeyPair: IdentityKeyPair;
  pniIdentityKeyPair: IdentityKeyPair;
  deviceName: string;
}): LinkDeviceRequestBody {
  return {
    verificationCode: args.verificationCode,
    accountAttributes: {
      fetchesMessages: true,
      registrationId: randomRegistrationId(),
      pniRegistrationId: randomRegistrationId(),
      name: Buffer.from(args.deviceName, 'utf-8').toString('base64'),
      capabilities: { spqr: true },
    },
    aciSignedPreKey: signedECPreKey(args.aciIdentityKeyPair),
    pniSignedPreKey: signedECPreKey(args.pniIdentityKeyPair),
    aciPqLastResortPreKey: signedKEMPreKey(args.aciIdentityKeyPair),
    pniPqLastResortPreKey: signedKEMPreKey(args.pniIdentityKeyPair),
  };
}

function signedECPreKey(identityKeyPair: IdentityKeyPair): {
  keyId: number;
  publicKey: string;
  signature: string;
} {
  const keyId = randomKeyId();
  const preKey = PrivateKey.generate();
  const publicKey = preKey.getPublicKey().serialize();
  const signature = identityKeyPair.privateKey.sign(publicKey);
  return {
    keyId,
    publicKey: Buffer.from(publicKey).toString('base64'),
    signature: Buffer.from(signature).toString('base64'),
  };
}

function signedKEMPreKey(identityKeyPair: IdentityKeyPair): {
  keyId: number;
  publicKey: string;
  signature: string;
} {
  const keyId = randomKeyId();
  const kemPair = KEMKeyPair.generate();
  const publicKey = kemPair.getPublicKey().serialize();
  const signature = identityKeyPair.privateKey.sign(publicKey);
  return {
    keyId,
    publicKey: Buffer.from(publicKey).toString('base64'),
    signature: Buffer.from(signature).toString('base64'),
  };
}

function randomRegistrationId(): number {
  // Per `Signal-Server/service/src/main/java/.../util/RegistrationIdValidator.java`,
  // valid registration IDs are 1..16383 inclusive.
  return 1 + crypto.randomInt(0, 16383);
}

function randomKeyId(): number {
  return crypto.randomInt(1, 0x7fffffff);
}

function generatePassword(): string {
  return crypto.randomBytes(18).toString('base64url');
}

async function putDeviceLink(
  fixtureUrl: string,
  number: string,
  password: string,
  body: LinkDeviceRequestBody,
  userAgent: string = 'rinq-g2b3/1.0'
): Promise<LinkDeviceResponse> {
  const url = fixtureUrl.replace(/\/+$/, '') + '/v1/devices/link';
  // The `PUT /v1/devices/link` endpoint requires a Basic auth header
  // (`@HeaderParam(HttpHeaders.AUTHORIZATION) @NotNull
  // BasicAuthorizationHeader authorizationHeader`) but performs
  // account lookup via `verificationCode` rather than the auth
  // username (see `DeviceController.linkDevice`). The password
  // becomes the new linked device's auth credential
  // (`new DeviceSpec(deviceAttributes.name(), password, ...)`).
  // Username is documentary; we use the account number for clarity.
  const auth = Buffer.from(`${number}:${password}`, 'utf-8').toString('base64');
  const response = await fetch(url, {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      'user-agent': userAgent,
      authorization: `Basic ${auth}`,
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  if (response.status !== 200) {
    throw new Error(
      `PUT /v1/devices/link returned HTTP ${response.status}; body: ${text}`
    );
  }
  const parsed = JSON.parse(text) as LinkDeviceResponse;
  if (
    typeof parsed.uuid !== 'string' ||
    typeof parsed.pni !== 'string' ||
    typeof parsed.deviceId !== 'number'
  ) {
    throw new Error(
      `PUT /v1/devices/link: malformed response body: ${text}`
    );
  }
  return parsed;
}

// ─────────── CLI entrypoint ───────────

async function cliMain(): Promise<void> {
  const fixtureUrl = process.env.G2B3A_FIXTURE_URL ?? DEFAULT_FIXTURE_URL;
  const number = process.env.G2B3A_NUMBER ?? DEFAULT_TEST_NUMBER;
  try {
    const result = await completeDeviceLinkingFlow({ fixtureUrl, number });
    process.stdout.write(
      `g2b3a-result: ${JSON.stringify({
        primaryAci: result.primary.aci,
        primaryPni: result.primary.pni,
        primaryNumber: result.primary.number,
        destination: result.destination,
        provisioningCode: result.linkDeviceToken.verificationCode,
        linkedAci: result.linkResponse.uuid,
        linkedPni: result.linkResponse.pni,
        linkedDeviceId: result.linkResponse.deviceId,
        postLinkDeviceIds: result.postLinkDevices
          .map(d => d.id)
          .slice()
          .sort((a, b) => a - b),
        postLinkDeviceCount: result.postLinkDevices.length,
      })}\n`
    );
    process.exit(0);
  } catch (err) {
    process.stderr.write(
      `g2b3a-error: ${err instanceof Error ? err.message : String(err)}\n`
    );
    process.exit(1);
  }
}

if (require.main === module) {
  void cliMain();
}
