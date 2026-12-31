// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026 Rinq Contributors

/**
 * G2b-1 — Primary-device registration helper against the local
 * /home/dima/Projects/Signal-Server (Java dropwizard `-Ptest-server`)
 * fixture from G2.
 *
 * Per the cycle prompt for `G2b_1_primary_device_registration_helper`,
 * this module implements only **cycle 1** of the 4-step G2b
 * decomposition: register a single primary test account through the
 * real Java fixture HTTP registration flow so that later cycles
 * (`G2b_2_provisioning_send`, `G2b_3_end_to_end`,
 * `G2b_4_api_surface_doc_commit`) can build the rest of the
 * primary-device driver on top.
 *
 * SCOPE FENCE:
 *   - Does NOT build a `ProvisionMessage`, encrypt a `ProvisionEnvelope`,
 *     or call `PUT /v1/provisioning/{destination}` — that is G2b-2.
 *   - Does NOT drive `Provisioner.preload.ts` or any secondary-side
 *     flow — that is G2b-3.
 *   - Does NOT integrate with the rejected G11c-b boundary harness —
 *     that integration is G2b-4 followed by the G11c-b retry.
 *
 * Does NOT use `@signalapp/mock-server` as the verification server.
 * The mock-server reference (`node_modules/@signalapp/mock-server/src/`)
 * was inspected for protocol shape only; the verification server in
 * this slice is the real Java Signal-Server fixture from G2.
 *
 * Wire shape sources of truth (in `/home/dima/Projects/Signal-Server`):
 *   - POST /v1/verification/session
 *     · body: `CreateVerificationSessionRequest { number, +
 *       UpdateVerificationSessionRequest unwrapped }` —
 *       `service/src/main/java/.../entities/CreateVerificationSessionRequest.java`,
 *       `UpdateVerificationSessionRequest.java`.
 *     · response: `VerificationSessionResponse { id, …, verified }` —
 *       `service/src/main/java/.../entities/VerificationSessionResponse.java`.
 *
 *   - PATCH /v1/verification/session/{sessionId}
 *     · body: `UpdateVerificationSessionRequest { captcha, … }`. The
 *       fresh session always lists `captcha` in `requestedInformation`
 *       (controller comment: "unconditionally request a captcha"), so
 *       `POST .../code` returns 409 until a captcha token is accepted.
 *       The default no-op `CaptchaClient`
 *       (`service/src/main/java/.../captcha/CaptchaClient.java#noop`)
 *       always returns `AssessmentResult.alwaysValid()` (score 1.0)
 *       and `validSiteKeys = {"noop"}`. The CaptchaChecker requires
 *       the input shape `prefix.siteKey.action.token`, so
 *       `"noop.noop.registration.<anything>"` clears the requirement.
 *
 *   - POST /v1/verification/session/{sessionId}/code
 *     · body: `VerificationCodeRequest { transport, client }` —
 *       `service/src/main/java/.../entities/VerificationCodeRequest.java`.
 *     · No-op against the test-server stub
 *       (`StubRegistrationServiceClientFactory.sendVerificationCode`
 *       returns the same session unchanged).
 *
 *   - PUT /v1/verification/session/{sessionId}/code
 *     · body: `SubmitVerificationCodeRequest { code }` —
 *       `service/src/main/java/.../entities/SubmitVerificationCodeRequest.java`.
 *     · `StubRegistrationServiceClientFactory.checkVerificationCode`
 *       accepts ANY non-blank code and returns the session with
 *       `verified=true`.
 *
 *   - POST /v1/registration  (HTTP Basic auth: number:password)
 *     · body: `RegistrationRequest { sessionId, accountAttributes,
 *       skipDeviceTransfer, aciIdentityKey, pniIdentityKey,
 *       deviceActivationRequest @JsonUnwrapped }` —
 *       `service/src/main/java/.../entities/RegistrationRequest.java`.
 *     · response: `AccountCreationResponse {
 *         identityResponse @JsonUnwrapped, reregistration }` where
 *       identityResponse is `AccountIdentityResponse { uuid, number, pni,
 *       usernameHash, usernameLinkHandle, storageCapable, entitlements }`
 *       — `service/src/main/java/.../entities/AccountIdentityResponse.java`,
 *       `AccountCreationResponse.java`.
 *
 * libsignal compatibility:
 *   - `aciIdentityKey` / `pniIdentityKey` JSON wire format: base64 of
 *     `IdentityKey.serialize()` (33-byte Curve25519 form, prefix 0x05),
 *     per `service/src/main/java/.../util/IdentityKeyAdapter.java`.
 *   - `aciSignedPreKey` / `pniSignedPreKey`: base64 of
 *     `ECPublicKey.serialize()` (33-byte Curve25519 form) with
 *     `signature` = `identityPrivateKey.sign(serializedPublicKey)`,
 *     verified by `service/src/main/java/.../entities/SignedPreKey.java`
 *     (`identityKey.getPublicKey().verifySignature(serializedPublicKey,
 *     signature)`).
 *   - `aciPqLastResortPreKey` / `pniPqLastResortPreKey`: base64 of
 *     `KEMPublicKey.serialize()` (Kyber-1024 form) with `signature` =
 *     `identityPrivateKey.sign(serializedPublicKey)`, verified the same
 *     way through the polymorphic `SignedPreKey<K>` interface.
 *   - `capabilities` JSON wire format: object `{ "spqr": true }` with
 *     short capability names per `service/src/main/java/.../util/
 *     DeviceCapabilityAdapter.java` and required-for-new-devices set
 *     per `service/src/main/java/.../storage/DeviceCapability.java:14-44`
 *     (only `SPARSE_POST_QUANTUM_RATCHET` -> `"spqr"` has
 *     `requireForNewDevices=true`).
 */

import * as crypto from 'node:crypto';

import {
  IdentityKeyPair,
  KEMKeyPair,
  PrivateKey,
} from '@signalapp/libsignal-client';

const DEFAULT_FIXTURE_URL = 'http://localhost:8080';
const DEFAULT_TEST_NUMBER = '+15555550100';
const VERIFICATION_CODE = '550100';

export type RegisterPrimaryDeviceOptions = Readonly<{
  /** Base URL of the local Java Signal-Server fixture (no trailing slash). */
  fixtureUrl?: string;
  /** E.164 phone number for the test primary device. */
  number?: string;
  /**
   * HTTP Basic-auth password to register and later authenticate with.
   * The Java AccountAuthenticator stores the bcrypt(password) verifier
   * in the device record; subsequent calls must reuse this exact value.
   */
  password?: string;
  /** Display name for the primary device. */
  deviceName?: string;
  /** Override the user-agent string sent on each request. */
  userAgent?: string;
}>;

export type AccountIdentityResponse = Readonly<{
  uuid: string;
  number: string;
  pni: string;
  storageCapable?: boolean;
}>;

export type RegisteredPrimaryDevice = Readonly<{
  /** Server-issued ACI UUID. Non-empty after a successful registration. */
  aci: string;
  /** Server-issued PNI UUID. */
  pni: string;
  /** E.164 number the account was registered against. */
  number: string;
  /** HTTP Basic-auth password the caller can reuse against the fixture. */
  password: string;
  /** Registration ID baked into the account-attributes block. */
  registrationId: number;
  /** PNI registration ID baked into the account-attributes block. */
  pniRegistrationId: number;
  /** Serialized ACI identity keypair so cycle 2 can sign provisioning data. */
  aciIdentityKeyPairSerialized: Uint8Array<ArrayBuffer>;
  /** Serialized PNI identity keypair so cycle 2 can sign provisioning data. */
  pniIdentityKeyPairSerialized: Uint8Array<ArrayBuffer>;
  /** 32-byte profile key used to derive the unidentified-access key. */
  profileKey: Uint8Array<ArrayBuffer>;
  /** Raw response so callers can read entitlements / storageCapable / etc. */
  identityResponse: AccountIdentityResponse;
}>;

/**
 * Register a single primary test account against the local Java
 * Signal-Server fixture. Returns the credential bundle later G2b-2 /
 * G2b-3 cycles need to build a ProvisionEnvelope and PUT /v1/provisioning.
 *
 * Throws on any non-2xx response, surfacing the HTTP status and body so
 * the marker-driven verifier can record a precise failing-command
 * payload.
 */
export async function registerPrimaryDevice(
  options: RegisterPrimaryDeviceOptions = {}
): Promise<RegisteredPrimaryDevice> {
  const fixtureUrl = (options.fixtureUrl ?? DEFAULT_FIXTURE_URL).replace(
    /\/+$/,
    ''
  );
  const number = options.number ?? DEFAULT_TEST_NUMBER;
  const password = options.password ?? generatePassword();
  const deviceName = options.deviceName ?? 'Rinq G2b-1 Primary';
  const userAgent = options.userAgent ?? 'rinq-g2b1/1.0';

  // ── Step 1: create verification session ────────────────────────────
  const session = await postJson<{ id: string; verified: boolean }>({
    fixtureUrl,
    path: '/v1/verification/session',
    body: { number },
    userAgent,
    expectedStatus: 200,
  });
  const sessionId = session.id;

  // ── Step 2a: clear the captcha requirement ────────────────────────
  // A fresh verification session always lists `captcha` in
  // `requestedInformation`, so `POST .../code` returns 409 until a
  // captcha is accepted. The default no-op CaptchaClient returns
  // `AssessmentResult.alwaysValid()` for any token whose `prefix` /
  // `siteKey` / `action` shape matches; we use the canonical
  // `noop.noop.registration.<token>` form.
  await patchJson<{ verified: boolean }>({
    fixtureUrl,
    path: `/v1/verification/session/${encodeURIComponent(sessionId)}`,
    body: {
      captcha: 'noop.noop.registration.g2b1-fixture-bypass',
    },
    userAgent,
    expectedStatus: 200,
  });

  // ── Step 2b: request a verification code ──────────────────────────
  // The stub `StubRegistrationServiceClientFactory.sendVerificationCode`
  // is a no-op against the test-server, but the controller flow
  // requires this step before `PUT /code` will accept the submission
  // (rate limiter records the request).
  await postJson<unknown>({
    fixtureUrl,
    path: `/v1/verification/session/${encodeURIComponent(sessionId)}/code`,
    body: { transport: 'sms', client: 'android' },
    userAgent,
    expectedStatus: 200,
  });

  // ── Step 3: submit any verification code ──────────────────────────
  // Stub accepts any non-blank code and marks `verified=true`.
  const verified = await putJson<{ verified: boolean }>({
    fixtureUrl,
    path: `/v1/verification/session/${encodeURIComponent(sessionId)}/code`,
    body: { code: VERIFICATION_CODE },
    userAgent,
    expectedStatus: 200,
  });
  if (!verified.verified) {
    throw new Error(
      `verification session ${sessionId} did not flip to verified=true ` +
        `after submitting code; stub may be misconfigured`
    );
  }

  // ── Step 4: generate libsignal key material ───────────────────────
  const aciIdentityKeyPair = IdentityKeyPair.generate();
  const pniIdentityKeyPair = IdentityKeyPair.generate();

  const aciSignedPreKey = generateSignedECPreKey(aciIdentityKeyPair);
  const pniSignedPreKey = generateSignedECPreKey(pniIdentityKeyPair);
  const aciPqLastResortPreKey = generateSignedKEMPreKey(aciIdentityKeyPair);
  const pniPqLastResortPreKey = generateSignedKEMPreKey(pniIdentityKeyPair);

  const registrationId = randomRegistrationId();
  // The two registration IDs intentionally differ; reusing one risks
  // the rare-but-possible Java validator path where a fresh PNI session
  // is mistaken for an idempotent retry.
  let pniRegistrationId = randomRegistrationId();
  while (pniRegistrationId === registrationId) {
    pniRegistrationId = randomRegistrationId();
  }

  const profileKey = crypto.randomBytes(32);
  const unidentifiedAccessKey = deriveAccessKey(profileKey);

  // ── Step 5: register the account ──────────────────────────────────
  const registrationBody = {
    sessionId,
    accountAttributes: {
      // DeviceAttributes is @JsonUnwrapped into AccountAttributes so
      // these fields appear at the top level of accountAttributes.
      fetchesMessages: true,
      registrationId,
      pniRegistrationId,
      name: base64(Buffer.from(deviceName, 'utf-8')),
      capabilities: { spqr: true },
      // AccountAttributes own fields:
      registrationLock: '',
      unidentifiedAccessKey: base64(unidentifiedAccessKey),
      unrestrictedUnidentifiedAccess: false,
      discoverableByPhoneNumber: true,
    },
    skipDeviceTransfer: true,
    aciIdentityKey: base64(aciIdentityKeyPair.publicKey.serialize()),
    pniIdentityKey: base64(pniIdentityKeyPair.publicKey.serialize()),
    // DeviceActivationRequest is @JsonUnwrapped into RegistrationRequest
    // so its four signed-prekey fields appear at the top level too.
    aciSignedPreKey,
    pniSignedPreKey,
    aciPqLastResortPreKey,
    pniPqLastResortPreKey,
  };

  const accountResponse = await postJson<AccountIdentityResponse>({
    fixtureUrl,
    path: '/v1/registration',
    body: registrationBody,
    userAgent,
    basicAuth: { username: number, password },
    expectedStatus: 200,
  });

  if (!accountResponse.uuid) {
    throw new Error(
      `register: AccountIdentityResponse.uuid is empty after 200 OK; ` +
        `body=${JSON.stringify(accountResponse)}`
    );
  }

  return {
    aci: accountResponse.uuid,
    pni: accountResponse.pni,
    number: accountResponse.number,
    password,
    registrationId,
    pniRegistrationId,
    aciIdentityKeyPairSerialized: aciIdentityKeyPair.serialize(),
    pniIdentityKeyPairSerialized: pniIdentityKeyPair.serialize(),
    profileKey,
    identityResponse: accountResponse,
  };
}

// ─────────── private helpers ───────────

function generateSignedECPreKey(identityKeyPair: IdentityKeyPair): {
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
    publicKey: base64(publicKey),
    signature: base64(signature),
  };
}

function generateSignedKEMPreKey(identityKeyPair: IdentityKeyPair): {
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
    publicKey: base64(publicKey),
    signature: base64(signature),
  };
}

function deriveAccessKey(profileKey: Buffer<ArrayBuffer>): Buffer<ArrayBuffer> {
  // AES-256-GCM with zero-IV and 16-byte zero plaintext, per
  // `@signalapp/mock-server/src/crypto.js#deriveAccessKey` and the
  // matching libsignal-protocol-java reference. The plaintext+IV pair
  // is fixed by the protocol; only the profileKey varies.
  const cipher = crypto.createCipheriv(
    'aes-256-gcm',
    profileKey,
    Buffer.alloc(12)
  );
  return Buffer.concat([cipher.update(Buffer.alloc(16)), cipher.final()]);
}

function randomRegistrationId(): number {
  // Per `service/src/main/java/.../util/RegistrationIdValidator.java`,
  // valid registration IDs are 1..16383 inclusive (14-bit Signal
  // protocol field). Avoid 0 because the validator rejects it.
  return 1 + crypto.randomInt(0, 16383);
}

function randomKeyId(): number {
  // Per `service/src/main/java/.../storage/KeyIdUtil.java`, keyId is in
  // [MIN_KEY_ID, MAX_KEY_ID]; safest 31-bit positive choice.
  return crypto.randomInt(1, 0x7fffffff);
}

function generatePassword(): string {
  // 18 random bytes -> 24-char URL-safe base64 (without padding) is
  // plenty for HTTP Basic auth and avoids '+' / '/' characters that
  // confuse some auth header parsers.
  return crypto.randomBytes(18).toString('base64url');
}

function base64(bytes: Uint8Array<ArrayBuffer> | Buffer<ArrayBuffer>): string {
  return Buffer.from(bytes).toString('base64');
}

type HttpRequestOptions = Readonly<{
  fixtureUrl: string;
  path: string;
  body: unknown;
  userAgent: string;
  basicAuth?: { username: string; password: string };
  expectedStatus: number;
}>;

async function postJson<T>(options: HttpRequestOptions): Promise<T> {
  return jsonRequest<T>('POST', options);
}

async function putJson<T>(options: HttpRequestOptions): Promise<T> {
  return jsonRequest<T>('PUT', options);
}

async function patchJson<T>(options: HttpRequestOptions): Promise<T> {
  return jsonRequest<T>('PATCH', options);
}

async function jsonRequest<T>(
  method: 'POST' | 'PUT' | 'PATCH',
  options: HttpRequestOptions
): Promise<T> {
  const url = `${options.fixtureUrl}${options.path}`;
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
    'user-agent': options.userAgent,
  };
  if (options.basicAuth != null) {
    const token = Buffer.from(
      `${options.basicAuth.username}:${options.basicAuth.password}`,
      'utf-8'
    ).toString('base64');
    headers.authorization = `Basic ${token}`;
  }

  const response = await fetch(url, {
    method,
    headers,
    body: JSON.stringify(options.body),
  });
  const text = await response.text();
  if (response.status !== options.expectedStatus) {
    throw new Error(
      `${method} ${options.path} returned HTTP ${response.status} ` +
        `(expected ${options.expectedStatus}); body: ${text}`
    );
  }
  if (text === '') {
    return undefined as unknown as T;
  }
  try {
    return JSON.parse(text) as T;
  } catch (err) {
    throw new Error(
      `${method} ${options.path}: response body is not valid JSON: ` + text
    );
  }
}

// ─────────── CLI entrypoint ───────────
//
// When invoked directly via `node registerPrimaryDevice.node.js`, run
// the registration flow once and print the resulting AccountIdentityResponse
// as JSON on stdout. The shell verifier
// (`Signal-Server/service/scripts/verify-g2b-1-registration.sh`) consumes
// that JSON line to assert `uuid` is non-empty.

async function cliMain(): Promise<void> {
  const fixtureUrl = process.env.G2B1_FIXTURE_URL ?? DEFAULT_FIXTURE_URL;
  const number = process.env.G2B1_NUMBER ?? DEFAULT_TEST_NUMBER;
  try {
    const result = await registerPrimaryDevice({ fixtureUrl, number });
    // Emit a single line of stable JSON so the shell verifier can grep
    // for the `g2b1-result:` marker without parsing log noise.
    process.stdout.write(
      `g2b1-result: ${JSON.stringify({
        uuid: result.aci,
        pni: result.pni,
        number: result.number,
        registrationId: result.registrationId,
        pniRegistrationId: result.pniRegistrationId,
      })}\n`
    );
    process.exit(0);
  } catch (err) {
    process.stderr.write(
      `g2b1-error: ${err instanceof Error ? err.message : String(err)}\n`
    );
    process.exit(1);
  }
}

if (require.main === module) {
  void cliMain();
}
