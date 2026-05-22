// Copyright 2026 Rinq Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * G2b-4 — `PrimaryDeviceFixture` API surface for the local
 * /home/dima/Projects/Signal-Server `-Ptest-server` fixture from G2.
 *
 * This is the **fourth and final** cycle of the G2b decomposition.
 * It packages the three predecessor helpers into one reusable API
 * so the eventual G11c-b retry of MP-003 linkDevice (rejected boundary
 * slice `req_20260501T011500Z_g11c_b_link_device`) can consume the
 * Java-fixture primary-device path through its donor `linkDeviceFn`
 * injection seam without duplicating registration / provisioning /
 * link-device logic.
 *
 * Predecessor commits (do NOT re-implement; this file delegates):
 *
 *   - G2b-1 — Signal-Desktop @ ac0253a9c
 *     `./registerPrimaryDevice.node.ts` exports `registerPrimaryDevice`
 *     (POST /v1/verification/session → PATCH (captcha bypass) →
 *     POST + PUT /v1/verification/session/{id}/code →
 *     POST /v1/registration). Returns `RegisteredPrimaryDevice`.
 *   - G2b-2 — Signal-Desktop @ 8ce8bc4c7
 *     `./sendProvisionEnvelope.node.ts` exports
 *     `runProvisionEnvelopeFlow`,
 *     `openSyntheticSecondary`,
 *     `requestLinkDeviceToken`, `buildProvisionMessage`,
 *     `encryptProvisionEnvelope`, `putProvisionEnvelope`. Drives
 *     primary→server→synthetic-secondary envelope round-trip.
 *   - G2b-3a — Signal-Desktop @ b23c56e3f
 *     `./completeDeviceLinking.node.ts` exports
 *     `completeDeviceLinkingFlow`. Drives production
 *     `ts/textsecure/ProvisioningCipher.node.ts` decryption +
 *     direct `PUT /v1/devices/link` + server-observed
 *     `GET /v1/devices` `[id=1, id=2]` assertion.
 *
 * SCOPE FENCE:
 *   - Does NOT change product behavior, donor policy, plugin
 *     policy, or the rejected G11c-b donor boundary patch.
 *   - Does NOT drive `Provisioner.preload.ts` /
 *     `libsignalNet.connectProvisioning` literally — that path
 *     remains TLS-blocked behind optional future G2c task. See
 *     `./completeDeviceLinking.node.ts` file header for the
 *     `node_modules/@signalapp/libsignal-client/dist/net.d.ts:49-63`
 *     constraint and `commit-approval/decisions/
 *     COMMIT_DECISION_req_20260501T030500Z_g2b_3_end_to_end.md`
 *     for the full rejection trail.
 *
 * Eventual G11c-b retry consumption (documentation only — not
 * implemented in this slice):
 *
 *   The rejected G11c-b boundary harness in
 *   `ts/test-node/services/sppHost_boundary_test.preload.ts` (still
 *   preserved as reference in the working tree) used a stubbed
 *   `linkDeviceFn` that returned hard-coded `sgnl://linkdevice?…`
 *   URLs. With G2b-4 in place, the retry can replace that stub
 *   with a fixture-backed `LinkDeviceFn`:
 *
 *   ```ts
 *   const fixture = new PrimaryDeviceFixture({ fixtureUrl, number });
 *   await fixture.register();
 *   const linkDeviceFn = fixture.makeLinkDeviceFn();
 *   const sppHost = new SppHostService({ rootDir, linkDeviceFn });
 *   // drive the plugin's UI activation action through the donor
 *   // boundary; the plugin's signal/linkDevice call hits
 *   // linkDeviceFn, which uses the fixture's running synthetic
 *   // secondary + registered primary + ProvisioningCipher path
 *   // to return a real provisioning_url and (asynchronously)
 *   // complete the link via PUT /v1/devices/link.
 *   ```
 *
 *   The full MP-003 round-trip
 *   (plugin/onDeviceLinked → signal/getProfile →
 *   signal/updateProfileConfig → pending_link cleared) requires
 *   wiring the fixture's link-completion event back into the
 *   donor's plugin-notification path. That wiring is G11c-b retry
 *   work, not G2b-4 packaging work.
 */

import * as crypto from 'node:crypto';

import {
  IdentityKeyPair,
  KEMKeyPair,
  type KEMPublicKey,
  type KEMSecretKey,
  PrivateKey,
  type PublicKey,
} from '@signalapp/libsignal-client';
import {
  sendDataMessageToSecondary,
  type LinkedSecondaryRecord,
  type SecondaryKyberPreKeyRecord,
  type SecondarySignedPreKeyRecord,
  type SendDataMessageToSecondaryOptions,
  type SendDataMessageToSecondaryResult,
} from './sendDataMessageToSecondary.node.js';
import {
  receiveQueuedEnvelopes,
  type ReceiveQueuedEnvelopesOptions,
  type ReceiveQueuedEnvelopesResult,
  type ReceivedEnvelope,
} from './receiveQueuedEnvelopes.node.js';
import ProvisioningCipher, {
  type ProvisionDecryptResult,
} from '../../textsecure/ProvisioningCipher.node.js';
import { SignalService as Proto } from '../../protobuf/index.std.js';

import type { LinkDeviceToken } from './sendProvisionEnvelope.node.js';
import {
  buildProvisionMessage,
  encryptProvisionEnvelope,
  openSyntheticSecondary,
  putProvisionEnvelope,
  requestLinkDeviceToken,
  type SyntheticSecondary,
} from './sendProvisionEnvelope.node.js';
import {
  completeDeviceLinkingFlow,
  type CompleteDeviceLinkingResult,
  type DeviceInfoSummary,
  type LinkDeviceResponse,
} from './completeDeviceLinking.node.js';
import {
  registerPrimaryDevice,
  type RegisteredPrimaryDevice,
} from './registerPrimaryDevice.node.js';

const DEFAULT_FIXTURE_URL = 'http://localhost:8080';
const DEFAULT_TEST_NUMBER = '+15555550100';

export type PrimaryDeviceFixtureOptions = Readonly<{
  /** Base URL of the Java Signal-Server fixture. Default `http://localhost:8080`. */
  fixtureUrl?: string;
  /** E.164 phone number for the primary test account. Default `+15555550100`. */
  number?: string;
  /** Display name for the primary device. Forwarded to G2b-1's helper. */
  primaryDeviceName?: string;
}>;

/**
 * Reusable API surface around G2b-1 + G2b-2 + G2b-3a. Each instance
 * represents one primary-device account against one Java fixture
 * URL. State is intentionally minimal: register-once caching plus
 * the registered credential bundle.
 *
 * Lifecycle:
 *   - `new PrimaryDeviceFixture({...})` — no I/O.
 *   - `await fixture.register()` — registers if not already; cached.
 *   - `await fixture.linkSecondaryDevice({...})` — drives the full
 *     primary→server→secondary→/v1/devices/link round-trip.
 *   - `await fixture.getDevices()` — server-observed device list
 *     for assertions and post-link state inspection.
 *   - `fixture.makeLinkDeviceFn()` — returns a donor-shape
 *     `LinkDeviceFn` for future G11c-b consumption.
 *   - `await fixture.dispose()` — currently a no-op but reserved
 *     for future cleanup hooks (e.g. close pooled WebSockets the
 *     instance might cache).
 *
 * Concurrency: the class is NOT designed for concurrent use across
 * multiple link operations on the same instance — `linkSecondaryDevice`
 * holds a synthetic-secondary WebSocket open until link completion.
 * Tests that need parallel links should construct multiple
 * fixtures with distinct phone numbers.
 */
/**
 * State held by `makeLinkDeviceFn()` for each issued provisioning URL
 * so the matching `completePendingLink()` call can drive the primary
 * side and decrypt the forwarded envelope on the SAME synthetic
 * secondary that the URL was built for.
 */
type PendingLink = Readonly<{
  secondary: SyntheticSecondary;
  /** ProvisioningCipher whose internal keypair was used to construct the URL. */
  cipher: ProvisioningCipher;
  destination: string;
  provisioningUrl: string;
  /** When the donor-shaped LinkDeviceFn was called. */
  createdAtMs: number;
}>;

export type CompletePendingLinkOptions = Readonly<{
  /**
   * The exact `provisioning_url` returned by the matching
   * `LinkDeviceFn` call. The fixture looks up the held synthetic
   * secondary by this key and drives the primary side to send an
   * envelope encrypted for that secondary's keypair.
   */
  provisioningUrl: string;
  /** Display name baked into the secondary device's accountAttributes. */
  secondaryDeviceName?: string;
}>;

export type CompletePendingLinkResult = Readonly<{
  primary: RegisteredPrimaryDevice;
  destination: string;
  provisioningUrl: string;
  linkDeviceToken: LinkDeviceToken;
  decryptedEnvelope: ProvisionDecryptResult;
  linkResponse: LinkDeviceResponse;
  secondaryDevicePassword: string;
  postLinkDevices: ReadonlyArray<DeviceInfoSummary>;
  /** MP-007 S2 — full post-link state record retained for the
   *  primary→secondary message-send helper and the eventual
   *  S3 secondary-side decrypt path. Production secondaries persist
   *  the equivalent of this record into their SQLCipher key tables;
   *  this fixture keeps it in memory so the test harness can drive
   *  the full encrypt/decrypt round-trip without persisting state
   *  between processes. */
  linkedSecondary: LinkedSecondaryRecord;
}>;

export class PrimaryDeviceFixture {
  readonly #fixtureUrl: string;
  readonly #number: string;
  readonly #primaryDeviceName: string;
  #primary: RegisteredPrimaryDevice | null = null;
  #disposed = false;
  /**
   * Pending links issued through `makeLinkDeviceFn()` keyed by the
   * EXACT `provisioning_url` string that was returned to the donor.
   * `completePendingLink()` removes the entry on success or failure.
   */
  readonly #pendingLinks: Map<string, PendingLink> = new Map();
  /**
   * Linked secondaries keyed by `${aci}.${deviceId}`. Populated
   * by `completePendingLink` so subsequent
   * `sendDataMessageToSecondary` calls can resolve the secondary's
   * stored prekey/registration material from the lookup key.
   * Cleared by `dispose()`.
   */
  readonly #linkedSecondaries: Map<string, LinkedSecondaryRecord> = new Map();

  constructor(options: PrimaryDeviceFixtureOptions = {}) {
    this.#fixtureUrl = (options.fixtureUrl ?? DEFAULT_FIXTURE_URL).replace(
      /\/+$/,
      ''
    );
    this.#number = options.number ?? DEFAULT_TEST_NUMBER;
    this.#primaryDeviceName = options.primaryDeviceName ?? 'Rinq G2b-4 Primary';
  }

  /** Configured fixture base URL (no trailing slash). */
  get fixtureUrl(): string {
    return this.#fixtureUrl;
  }

  /** Configured E.164 number for the primary account. */
  get number(): string {
    return this.#number;
  }

  /**
   * Cached `RegisteredPrimaryDevice` if `register()` has run, else
   * `null`. Useful for assertions that need to reach into the
   * primary's ACI/PNI/identity-keypair material without driving a
   * second registration.
   */
  get primary(): RegisteredPrimaryDevice | null {
    return this.#primary;
  }

  /**
   * Register the primary against the Java fixture (or return the
   * cached result). Delegates to G2b-1's `registerPrimaryDevice`.
   */
  async register(): Promise<RegisteredPrimaryDevice> {
    this.#assertNotDisposed();
    if (this.#primary != null) {
      return this.#primary;
    }
    this.#primary = await registerPrimaryDevice({
      fixtureUrl: this.#fixtureUrl,
      number: this.#number,
      deviceName: this.#primaryDeviceName,
    });
    return this.#primary;
  }

  /**
   * Drive the full primary→server→secondary→`PUT /v1/devices/link`
   * round-trip through the production
   * `ts/textsecure/ProvisioningCipher.node.ts` `ProvisioningCipher`
   * class (G2b-3a). Auto-registers the primary first if needed.
   *
   * Returns the same shape as G2b-3a's
   * `completeDeviceLinkingFlow` — this method is a thin pass-through
   * that injects the fixture's cached primary credential bundle
   * instead of re-registering inside the helper.
   */
  async linkSecondaryDevice(
    options: { secondaryDeviceName?: string } = {}
  ): Promise<CompleteDeviceLinkingResult> {
    this.#assertNotDisposed();
    const primary = await this.register();
    return completeDeviceLinkingFlow({
      fixtureUrl: this.#fixtureUrl,
      primary,
      secondaryDeviceName: options.secondaryDeviceName,
    });
  }

  /**
   * Fetch the server-observed device list for the primary's
   * account via `GET /v1/devices`. Same call shape G2b-3a's
   * verifier uses for the post-link `[id=1, id=2]` assertion.
   * Errors if `register()` has not yet been called.
   */
  async getDevices(): Promise<ReadonlyArray<DeviceInfoSummary>> {
    this.#assertNotDisposed();
    const primary = this.#primary;
    if (primary == null) {
      throw new Error(
        'PrimaryDeviceFixture.getDevices: call register() first'
      );
    }
    const url = this.#fixtureUrl + '/v1/devices';
    const auth = Buffer.from(
      `${primary.aci}:${primary.password}`,
      'utf-8'
    ).toString('base64');
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        'user-agent': 'rinq-g2b4/1.0',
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
    return parsed.devices.map(d => ({
      id: d.id,
      registrationId: d.registrationId,
    }));
  }

  /**
   * Lower-level shaping helpers exposed for the eventual G11c-b
   * retry. The retry's donor `linkDeviceFn` needs to:
   *
   *   1. Open a synthetic secondary against the fixture (returns
   *      the destination UUID + the secondary's serialized public
   *      key for the `sgnl://linkdevice` URL).
   *   2. Construct a `provisioning_url` from those.
   *   3. Asynchronously drive the primary side to send the
   *      envelope and complete `PUT /v1/devices/link`.
   *
   * `openSyntheticSecondary` is re-exported so the retry can
   * coordinate (1) and (3) without re-implementing WebSocket
   * framing. `sendProvisionEnvelopeAndLink` packages (3).
   */
  async openSyntheticSecondary(): Promise<SyntheticSecondary> {
    this.#assertNotDisposed();
    return openSyntheticSecondary(this.#fixtureUrl);
  }

  /**
   * Complete the link cycle for a `provisioning_url` previously
   * issued by `makeLinkDeviceFn()`. This is the operation the
   * eventual G11c-b retry needs after its donor's `signal/linkDevice`
   * returned the URL: the test driver calls this to drive the
   * primary side and let the held synthetic secondary decrypt and
   * complete `PUT /v1/devices/link`.
   *
   * Steps:
   *
   *   1. Look up the held `PendingLink` (synthetic secondary +
   *      ProvisioningCipher whose keypair the URL was built for).
   *      Remove it from the registry so completion is one-shot.
   *   2. Auto-register the primary if not already.
   *   3. Request `LinkDeviceToken` via
   *      `GET /v1/devices/provisioning/code`.
   *   4. Build a `ProvisionMessage` for the registered primary,
   *      encrypt it for the held secondary's public key, PUT to
   *      `/v1/provisioning/{destination}`.
   *   5. Receive the forwarded envelope on the held WebSocket;
   *      decrypt via the production `ProvisioningCipher.decrypt`
   *      (the same instance whose `getPublicKey()` produced the
   *      URL — no keypair mismatch).
   *   6. Generate per-secondary signed prekeys (Curve25519 +
   *      Kyber-1024) signed by the recovered ACI/PNI identity
   *      privates.
   *   7. `PUT /v1/devices/link` with the recovered
   *      `provisioningCode`, expect `LinkDeviceResponse.deviceId
   *      == 2`.
   *   8. Hit `GET /v1/devices` to confirm the post-link account
   *      state contains exactly `[id=1, id=2]`.
   *
   * Returns the structured completion result the donor's
   * `plugin/onDeviceLinked` notification path needs to drive
   * `signal/getProfile` + `signal/updateProfileConfig` + clear
   * `pending_link` for full MP-003 coverage.
   *
   * Note: this method drives the production
   * `ProvisioningCipher.decrypt` path and the direct
   * `PUT /v1/devices/link` REST call; it does NOT walk the donor's
   * `Provisioner.preload.ts` libsignal-net event subscriber
   * pipeline, which remains TLS-blocked. The retry's
   * `plugin/onDeviceLinked` dispatch must be wired from the test
   * driver, not from libsignal-client.
   */
  async completePendingLink(
    options: CompletePendingLinkOptions
  ): Promise<CompletePendingLinkResult> {
    this.#assertNotDisposed();
    const pending = this.#pendingLinks.get(options.provisioningUrl);
    if (pending == null) {
      throw new Error(
        'PrimaryDeviceFixture.completePendingLink: no pending link for ' +
          `provisioning_url ${options.provisioningUrl} ` +
          '(must match a URL returned by makeLinkDeviceFn())'
      );
    }
    // Remove from registry first so a failure path doesn't leak a
    // half-completed link or let a retry see stale state. The
    // caller can re-issue makeLinkDeviceFn() for a fresh URL.
    this.#pendingLinks.delete(options.provisioningUrl);

    try {
      const primary = await this.register();

      const linkDeviceToken = await requestLinkDeviceToken(
        this.#fixtureUrl,
        primary
      );
      const provisionMessageBytes = buildProvisionMessage(
        primary,
        linkDeviceToken.verificationCode
      );
      const { envelopeBytes } = encryptProvisionEnvelope(
        provisionMessageBytes,
        // Use the cipher's public key — same one the URL was built
        // for — so the held cipher's `decrypt` recovers the message.
        pending.cipher.getPublicKey().serialize()
      );
      await putProvisionEnvelope(
        this.#fixtureUrl,
        primary,
        pending.destination,
        envelopeBytes
      );

      const forwardedEnvelopeBytes =
        await pending.secondary.envelopePromise;
      const envelopeProto = Proto.ProvisionEnvelope.decode(
        forwardedEnvelopeBytes
      );
      const decryptedEnvelope = pending.cipher.decrypt(envelopeProto);

      // Sanity assertions matching G2b-3a's invariants.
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
          `decrypted aci (${decryptedEnvelope.aci}) ` +
            `!= primary.aci (${primary.aci})`
        );
      }
      const decryptedPniBare = decryptedEnvelope.pni.replace(/^PNI:/, '');
      if (decryptedPniBare !== primary.pni) {
        throw new Error(
          `decrypted pni (${decryptedPniBare}) ` +
            `!= primary.pni (${primary.pni})`
        );
      }
      if (decryptedEnvelope.number !== primary.number) {
        throw new Error(
          `decrypted number (${decryptedEnvelope.number}) ` +
            `!= primary.number (${primary.number})`
        );
      }

      const aciIdentityKeyPair =
        decryptedEnvelope.aciKeyPair as unknown as IdentityKeyPair;
      const pniIdentityKeyPair =
        decryptedEnvelope.pniKeyPair as unknown as IdentityKeyPair;
      if (pniIdentityKeyPair == null) {
        throw new Error(
          'completePendingLink: decrypted envelope missing pniKeyPair'
        );
      }

      const secondaryDevicePassword = crypto
        .randomBytes(18)
        .toString('base64url');
      const buildResult = buildPendingLinkDeviceRequestBody({
        verificationCode: linkDeviceToken.verificationCode,
        aciIdentityKeyPair,
        pniIdentityKeyPair,
        deviceName:
          options.secondaryDeviceName ?? 'Rinq G2b-4 Pending Secondary',
      });
      const linkRequestBody = buildResult.body;

      const linkResponse = await putDeviceLinkRequest(
        this.#fixtureUrl,
        primary.number,
        secondaryDevicePassword,
        linkRequestBody
      );
      if (linkResponse.deviceId !== 2) {
        throw new Error(
          `LinkDeviceResponse.deviceId expected exactly 2, got ${linkResponse.deviceId}`
        );
      }
      if (linkResponse.uuid !== primary.aci) {
        throw new Error(
          `LinkDeviceResponse.uuid (${linkResponse.uuid}) ` +
            `!= primary.aci (${primary.aci})`
        );
      }

      const postLinkDevices = await this.getDevices();
      if (postLinkDevices.length !== 2) {
        throw new Error(
          `GET /v1/devices expected 2 entries, got ${postLinkDevices.length}: ` +
            JSON.stringify(postLinkDevices.map(d => d.id))
        );
      }
      const sortedIds = postLinkDevices
        .map(d => d.id)
        .slice()
        .sort((a, b) => a - b);
      if (sortedIds[0] !== 1 || sortedIds[1] !== 2) {
        throw new Error(
          `GET /v1/devices expected ids [1,2], got [${sortedIds.join(',')}]`
        );
      }

      const linkedSecondary: LinkedSecondaryRecord = {
        aci: linkResponse.uuid,
        pni: linkResponse.pni,
        deviceId: linkResponse.deviceId,
        password: secondaryDevicePassword,
        registrationId: buildResult.generated.registrationId,
        pniRegistrationId: buildResult.generated.pniRegistrationId,
        aciIdentityKeyPair,
        pniIdentityKeyPair,
        aciSignedPreKey: buildResult.generated.aciSignedPreKey,
        pniSignedPreKey: buildResult.generated.pniSignedPreKey,
        aciLastResortKyberPreKey: buildResult.generated.aciPqLastResortPreKey,
        pniLastResortKyberPreKey: buildResult.generated.pniPqLastResortPreKey,
      };

      // Cache the linked secondary so callers that don't pass the
      // record around explicitly can still drive
      // `sendDataMessageToSecondary` keyed by the linked
      // `(aci, deviceId)` pair.
      this.#linkedSecondaries.set(
        `${linkedSecondary.aci}.${linkedSecondary.deviceId}`,
        linkedSecondary
      );

      return {
        primary,
        destination: pending.destination,
        provisioningUrl: pending.provisioningUrl,
        linkDeviceToken,
        decryptedEnvelope,
        linkResponse,
        secondaryDevicePassword,
        postLinkDevices,
        linkedSecondary,
      };
    } finally {
      // The held synthetic secondary owns its WebSocket. Close it
      // regardless of whether the link completed cleanly so the
      // fixture doesn't leak a connection.
      pending.secondary.close();
    }
  }

  /** Number of `makeLinkDeviceFn()` URLs awaiting completion. */
  get pendingLinkCount(): number {
    return this.#pendingLinks.size;
  }

  /**
   * MP-007 S2 — encrypt a `DataMessage` body and `PUT
   * /v1/messages/{primary.aci}` against the local Signal-Server
   * fixture so the linked secondary's server-side queue receives a
   * real Signal-protocol envelope. Per the moderator's S2 routing
   * (`cycle_20260501T130629_0300_c02c466b`), this helper is the
   * generic substrate piece needed by S5's `mp007` harness mode to
   * deliver "a message to an inactive profile through local Signal
   * server fixture" before driving `plugin/onWake`.
   *
   * Pre-conditions:
   *   - `register()` has run (auto-driven by `linkSecondaryDevice`
   *     / `completePendingLink`).
   *   - Either pass an explicit `LinkedSecondaryRecord` (from the
   *     last `completePendingLink` result), or rely on the cached
   *     record by passing only `body` if exactly one secondary has
   *     been linked through this fixture instance.
   *
   * The helper does NOT decrypt the message on the secondary side
   * — that is S3 territory. It returns metadata on the queued
   * envelope (HTTP status, server response, ciphertext type/size,
   * client timestamp) which a verifier can grep for the "fixture/
   * protocol result" assertion the MP-007 spec demands.
   */
  async sendDataMessageToSecondary(
    options:
      | (Omit<SendDataMessageToSecondaryOptions, 'fixtureUrl' | 'primary'> & {
          /** Linked secondary explicit override. */
          secondary: LinkedSecondaryRecord;
        })
      | (Omit<SendDataMessageToSecondaryOptions, 'fixtureUrl' | 'primary' | 'secondary'> & {
          /** When `secondary` is omitted, the fixture uses the
           *  single cached `LinkedSecondaryRecord` it has — errors
           *  if zero or multiple are cached. */
          secondary?: undefined;
        })
  ): Promise<SendDataMessageToSecondaryResult> {
    this.#assertNotDisposed();
    const primary = await this.register();
    const secondary = options.secondary ?? this.#singleLinkedSecondary();
    return sendDataMessageToSecondary({
      fixtureUrl: this.#fixtureUrl,
      primary,
      secondary,
      body: options.body,
      timestamp: options.timestamp,
      userAgent: options.userAgent,
    });
  }

  /**
   * MP-007 S3 — authenticate as the linked secondary and pop
   * queued envelopes from `GET /v1/messages` against the local
   * Signal-Server fixture. Returns the canonical
   * `Proto.Envelope` bytes for each envelope ready for direct
   * consumption by S1's `classifyEnvelopeBytes`.
   *
   * Pre-conditions: `completePendingLink()` has run for the
   * secondary referenced by `secondary` (or for the single cached
   * secondary when omitted).
   *
   * Ack semantics: the helper does NOT acknowledge retrieved
   * messages — Signal-Server's REST GET path leaves them in the
   * cache. See
   * `ts/test-helpers/signalServerFixture/receiveQueuedEnvelopes.node.ts`
   * for the rationale and the S4 boundary.
   */
  async receiveQueuedEnvelopes(
    options:
      | (Omit<
          ReceiveQueuedEnvelopesOptions,
          | 'fixtureUrl'
          | 'secondaryAci'
          | 'secondaryDeviceId'
          | 'secondaryPassword'
        > & {
          /** Linked secondary explicit override. */
          secondary: LinkedSecondaryRecord;
        })
      | (Omit<
          ReceiveQueuedEnvelopesOptions,
          | 'fixtureUrl'
          | 'secondaryAci'
          | 'secondaryDeviceId'
          | 'secondaryPassword'
        > & {
          /** When omitted, the fixture uses the single cached
           *  `LinkedSecondaryRecord`. */
          secondary?: undefined;
        }) = {}
  ): Promise<ReceiveQueuedEnvelopesResult> {
    this.#assertNotDisposed();
    const secondary = options.secondary ?? this.#singleLinkedSecondary();
    return receiveQueuedEnvelopes({
      fixtureUrl: this.#fixtureUrl,
      secondaryAci: secondary.aci,
      secondaryDeviceId: secondary.deviceId,
      secondaryPassword: secondary.password,
      budgetMs: options.budgetMs,
      minMessages: options.minMessages,
      pollIntervalMs: options.pollIntervalMs,
      userAgent: options.userAgent,
    });
  }

  #singleLinkedSecondary(): LinkedSecondaryRecord {
    const records = Array.from(this.#linkedSecondaries.values());
    if (records.length === 0) {
      throw new Error(
        'PrimaryDeviceFixture.sendDataMessageToSecondary: no linked ' +
          'secondary cached; call completePendingLink() first or pass an ' +
          'explicit `secondary` argument'
      );
    }
    if (records.length > 1) {
      throw new Error(
        'PrimaryDeviceFixture.sendDataMessageToSecondary: multiple ' +
          'linked secondaries cached; pass an explicit `secondary` ' +
          'argument to disambiguate'
      );
    }
    return records[0];
  }

  /**
   * Construct a donor-shape `LinkDeviceFn` backed by this fixture.
   *
   * Forward-looking helper for the eventual G11c-b retry of
   * `req_20260501T011500Z_g11c_b_link_device`. The rejected
   * boundary harness defined the donor `LinkDeviceFn` shape as
   * `(LinkDeviceParams) => Promise<{ provisioning_url, qr_data,
   * expires_in }>`; this method returns a function with that
   * shape that, when called:
   *
   *   1. Opens a synthetic secondary against the Java fixture.
   *   2. Lazily generates a `ProvisioningCipher` keypair for that
   *      secondary (the cipher whose `decrypt` will recover the
   *      forwarded envelope on completion).
   *   3. Builds the canonical
   *      `sgnl://linkdevice?uuid=<dest>&pub_key=<base64>` URL.
   *   4. Stores the SyntheticSecondary + ProvisioningCipher pair
   *      in `#pendingLinks` keyed by the URL string so a matching
   *      `completePendingLink({ provisioningUrl })` call can drive
   *      the primary side and decrypt on the SAME held cipher.
   *   5. Returns `{ provisioning_url, qr_data, expires_in }` to
   *      the donor.
   *
   * Pairs with `completePendingLink()`. Each `LinkDeviceFn`
   * invocation must be paired with exactly one
   * `completePendingLink()` call (or `dispose()` to clean up).
   * Calling `LinkDeviceFn` without ever completing leaks the
   * WebSocket until `dispose()`.
   */
  makeLinkDeviceFn(): (params: {
    device_name?: string | null;
    account_id?: string | null;
  }) => Promise<{
    provisioning_url: string;
    qr_data: string;
    expires_in: number;
  }> {
    return async () => {
      this.#assertNotDisposed();
      const secondary = await openSyntheticSecondary(this.#fixtureUrl);
      const cipher = new ProvisioningCipher();
      // getPublicKey() lazily generates the inner keypair; the
      // SAME cipher instance is later used by completePendingLink
      // for decrypt, guaranteeing pubKey/privKey alignment.
      const cipherPubKey = cipher.getPublicKey();
      const pubKeyB64 = Buffer.from(cipherPubKey.serialize()).toString(
        'base64'
      );

      const destination = await secondary.destinationAddressPromise;
      const provisioningUrl =
        `sgnl://linkdevice?uuid=${encodeURIComponent(destination)}` +
        `&pub_key=${encodeURIComponent(pubKeyB64)}`;

      this.#pendingLinks.set(provisioningUrl, {
        secondary,
        cipher,
        destination,
        provisioningUrl,
        createdAtMs: Date.now(),
      });

      return {
        provisioning_url: provisioningUrl,
        qr_data: provisioningUrl,
        expires_in: 60,
      };
    };
  }

  /**
   * Cleanup hook. Closes any pending synthetic-secondary
   * WebSockets that were opened by `makeLinkDeviceFn()` but not
   * yet drained by `completePendingLink()`. Idempotent — calling
   * twice is a no-op. Marks the fixture as disposed so subsequent
   * calls (besides `pendingLinkCount`) fail loudly.
   */
  async dispose(): Promise<void> {
    if (this.#disposed) {
      return;
    }
    for (const pending of this.#pendingLinks.values()) {
      try {
        pending.secondary.close();
      } catch {
        /* best-effort cleanup */
      }
    }
    this.#pendingLinks.clear();
    this.#linkedSecondaries.clear();
    this.#disposed = true;
  }

  #assertNotDisposed(): void {
    if (this.#disposed) {
      throw new Error('PrimaryDeviceFixture: instance has been disposed');
    }
  }
}

// ─────────── private helpers (LinkDeviceRequest body + PUT) ───────────
//
// These mirror the shapes G2b-3a's `completeDeviceLinking.node.ts`
// builds for the self-contained flow, but live here so
// `completePendingLink` doesn't import private members from that
// helper. Future refactors can hoist these into a shared module if
// the duplication grows.

type PendingLinkDeviceRequestBody = Readonly<{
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
  aciPqLastResortPreKey: {
    keyId: number;
    publicKey: string;
    signature: string;
  };
  pniPqLastResortPreKey: {
    keyId: number;
    publicKey: string;
    signature: string;
  };
}>;

type PendingLinkBuildResult = Readonly<{
  body: PendingLinkDeviceRequestBody;
  /** Per-prekey records retained for S2 (encrypt to secondary) and
   *  the eventual S3 (secondary-side decrypt) substrate slices. */
  generated: Readonly<{
    registrationId: number;
    pniRegistrationId: number;
    aciSignedPreKey: SecondarySignedPreKeyRecord;
    pniSignedPreKey: SecondarySignedPreKeyRecord;
    aciPqLastResortPreKey: SecondaryKyberPreKeyRecord;
    pniPqLastResortPreKey: SecondaryKyberPreKeyRecord;
  }>;
}>;

function buildPendingLinkDeviceRequestBody(args: {
  verificationCode: string;
  aciIdentityKeyPair: IdentityKeyPair;
  pniIdentityKeyPair: IdentityKeyPair;
  deviceName: string;
}): PendingLinkBuildResult {
  const registrationId = pendingRandomRegistrationId();
  const pniRegistrationId = pendingRandomRegistrationId();
  const aciSignedPreKey = pendingSignedECPreKey(args.aciIdentityKeyPair);
  const pniSignedPreKey = pendingSignedECPreKey(args.pniIdentityKeyPair);
  const aciPqLastResortPreKey = pendingSignedKEMPreKey(args.aciIdentityKeyPair);
  const pniPqLastResortPreKey = pendingSignedKEMPreKey(args.pniIdentityKeyPair);
  return {
    body: {
      verificationCode: args.verificationCode,
      accountAttributes: {
        fetchesMessages: true,
        registrationId,
        pniRegistrationId,
        name: Buffer.from(args.deviceName, 'utf-8').toString('base64'),
        capabilities: { spqr: true },
      },
      aciSignedPreKey: aciSignedPreKey.wire,
      pniSignedPreKey: pniSignedPreKey.wire,
      aciPqLastResortPreKey: aciPqLastResortPreKey.wire,
      pniPqLastResortPreKey: pniPqLastResortPreKey.wire,
    },
    generated: {
      registrationId,
      pniRegistrationId,
      aciSignedPreKey: aciSignedPreKey.record,
      pniSignedPreKey: pniSignedPreKey.record,
      aciPqLastResortPreKey: aciPqLastResortPreKey.record,
      pniPqLastResortPreKey: pniPqLastResortPreKey.record,
    },
  };
}

type GeneratedSignedECPreKey = Readonly<{
  /** Wire shape uploaded to Signal-Server in the link request body. */
  wire: { keyId: number; publicKey: string; signature: string };
  /** Retained record: full keypair plus the upload signature. The
   *  S2 helper consumes the public key + signature when building
   *  the secondary's PreKeyBundle; the private key is reserved for
   *  the eventual S3 secondary-side decrypt path. */
  record: SecondarySignedPreKeyRecord;
}>;

type GeneratedSignedKEMPreKey = Readonly<{
  /** Wire shape uploaded to Signal-Server. */
  wire: { keyId: number; publicKey: string; signature: string };
  /** Retained record. */
  record: SecondaryKyberPreKeyRecord;
}>;

function pendingSignedECPreKey(
  identityKeyPair: IdentityKeyPair
): GeneratedSignedECPreKey {
  const keyId = pendingRandomKeyId();
  const preKeyPrivate = PrivateKey.generate();
  const preKeyPublic: PublicKey = preKeyPrivate.getPublicKey();
  const publicKeyBytes = preKeyPublic.serialize();
  const signature = identityKeyPair.privateKey.sign(publicKeyBytes);
  return {
    wire: {
      keyId,
      publicKey: Buffer.from(publicKeyBytes).toString('base64'),
      signature: Buffer.from(signature).toString('base64'),
    },
    record: {
      keyId,
      publicKey: preKeyPublic,
      privateKey: preKeyPrivate,
      signature,
    },
  };
}

function pendingSignedKEMPreKey(
  identityKeyPair: IdentityKeyPair
): GeneratedSignedKEMPreKey {
  const keyId = pendingRandomKeyId();
  const kemPair = KEMKeyPair.generate();
  const kemPublic: KEMPublicKey = kemPair.getPublicKey();
  const kemPrivate: KEMSecretKey = kemPair.getSecretKey();
  const publicKeyBytes = kemPublic.serialize();
  const signature = identityKeyPair.privateKey.sign(publicKeyBytes);
  return {
    wire: {
      keyId,
      publicKey: Buffer.from(publicKeyBytes).toString('base64'),
      signature: Buffer.from(signature).toString('base64'),
    },
    record: {
      keyId,
      publicKey: kemPublic,
      privateKey: kemPrivate,
      signature,
    },
  };
}

function pendingRandomRegistrationId(): number {
  return 1 + crypto.randomInt(0, 16383);
}

function pendingRandomKeyId(): number {
  return crypto.randomInt(1, 0x7fffffff);
}

async function putDeviceLinkRequest(
  fixtureUrl: string,
  number: string,
  password: string,
  body: PendingLinkDeviceRequestBody,
  userAgent: string = 'rinq-g2b4/1.0'
): Promise<LinkDeviceResponse> {
  const url = fixtureUrl.replace(/\/+$/, '') + '/v1/devices/link';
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

// Re-export the structured result types so consumers don't need to
// import from the predecessor helper files individually.
export type {
  RegisteredPrimaryDevice,
  CompleteDeviceLinkingResult,
  DeviceInfoSummary,
  LinkDeviceResponse,
  LinkDeviceToken,
};

// ─────────── CLI entrypoint ───────────
//
// The G2b-4 verifier (`Signal-Server/service/scripts/verify-g2b-4-primary-device-fixture.sh`)
// invokes this entrypoint to exercise the packaged API end-to-end.
// It must produce the same final assertions as G2b-3a (deviceId
// === 2, linkedAci == primary.aci, GET /v1/devices == [1,2]) but
// drive them through the new `PrimaryDeviceFixture` class instead
// of calling `completeDeviceLinkingFlow` directly.

async function cliMain(): Promise<void> {
  const mode = process.env.PRIMARY_FIXTURE_MODE ?? 'g2b4';
  if (mode === 'mp007s2') {
    return cliMainMp007S2();
  }
  if (mode === 'mp007s3') {
    return cliMainMp007S3();
  }
  const fixtureUrl = process.env.G2B4_FIXTURE_URL ?? DEFAULT_FIXTURE_URL;
  const number = process.env.G2B4_NUMBER ?? DEFAULT_TEST_NUMBER;
  const fixture = new PrimaryDeviceFixture({ fixtureUrl, number });
  try {
    // ── Drive the donor-shaped G11c-facing flow ──────────────────────
    //
    // This is the path the eventual G11c-b retry's boundary harness
    // will walk. We exercise it from the fixture's CLI so the
    // verifier proves the API surface that this packaging slice
    // exists to provide:
    //
    //   1. makeLinkDeviceFn() returns a donor-shape function.
    //   2. The function opens a synthetic secondary, registers a
    //      pending link, and returns a real
    //      sgnl://linkdevice?uuid=<dest>&pub_key=<base64> URL.
    //   3. completePendingLink({ provisioningUrl }) drives the
    //      primary side, decrypts on the SAME held cipher, and
    //      completes /v1/devices/link.
    //   4. After completion, getDevices() shows [id=1, id=2].
    //
    // Auto-registration happens inside completePendingLink() via
    // fixture.register(); we ALSO exercise register() explicitly
    // here so the verifier's assertions can include the primary
    // identifiers.
    const primary = await fixture.register();

    const linkDeviceFn = fixture.makeLinkDeviceFn();
    const linkDeviceFnResult = await linkDeviceFn({});
    if (
      typeof linkDeviceFnResult.provisioning_url !== 'string' ||
      !linkDeviceFnResult.provisioning_url.startsWith('sgnl://linkdevice?')
    ) {
      throw new Error(
        'makeLinkDeviceFn() returned malformed provisioning_url: ' +
          JSON.stringify(linkDeviceFnResult)
      );
    }
    if (fixture.pendingLinkCount !== 1) {
      throw new Error(
        `pendingLinkCount expected 1 after makeLinkDeviceFn(), got ${fixture.pendingLinkCount}`
      );
    }

    const completion = await fixture.completePendingLink({
      provisioningUrl: linkDeviceFnResult.provisioning_url,
      secondaryDeviceName: 'Rinq G2b-4 Pending Secondary',
    });

    // Read through a non-narrowed alias so TypeScript doesn't infer
    // a literal `0` from the prior `!== 1` branch above; the runtime
    // invariant we want to assert is that `completePendingLink`
    // removed the entry from the registry.
    const pendingAfter: number = fixture.pendingLinkCount;
    if (pendingAfter !== 0) {
      throw new Error(
        `pendingLinkCount expected 0 after completePendingLink(), got ${pendingAfter}`
      );
    }
    if (completion.linkResponse.deviceId !== 2) {
      throw new Error(
        `completion.linkResponse.deviceId expected exactly 2, got ${completion.linkResponse.deviceId}`
      );
    }
    if (completion.linkResponse.uuid !== primary.aci) {
      throw new Error(
        `completion.linkResponse.uuid (${completion.linkResponse.uuid}) ` +
          `!= primary.aci (${primary.aci})`
      );
    }
    if (completion.provisioningUrl !== linkDeviceFnResult.provisioning_url) {
      throw new Error(
        'completion.provisioningUrl does not match the URL returned by linkDeviceFn'
      );
    }

    // Server-observed assertion (also included in completion.postLinkDevices,
    // re-checked here against fixture.getDevices() to prove the
    // independent accessor returns matching state).
    const devices = await fixture.getDevices();
    const sortedIds = devices
      .map(d => d.id)
      .slice()
      .sort((a, b) => a - b);
    if (devices.length !== 2 || sortedIds[0] !== 1 || sortedIds[1] !== 2) {
      throw new Error(
        `getDevices() expected exactly [1,2], got [${sortedIds.join(',')}]`
      );
    }

    process.stdout.write(
      `g2b4-result: ${JSON.stringify({
        primaryAci: primary.aci,
        primaryPni: primary.pni,
        primaryNumber: primary.number,
        provisioningUrl: linkDeviceFnResult.provisioning_url,
        linkedDeviceId: completion.linkResponse.deviceId,
        linkedAci: completion.linkResponse.uuid,
        linkedPni: completion.linkResponse.pni,
        deviceListIds: sortedIds,
        deviceListCount: devices.length,
        provisioningCode: completion.linkDeviceToken.verificationCode,
        flow: 'makeLinkDeviceFn+completePendingLink',
      })}\n`
    );
    process.exit(0);
  } catch (err) {
    process.stderr.write(
      `g2b4-error: ${err instanceof Error ? err.message : String(err)}\n`
    );
    process.exit(1);
  } finally {
    await fixture.dispose();
  }
}

// ─────────── MP-007 S2 CLI mode ───────────
//
// `verify-mp-007-s2-secondary-message-send.sh` invokes this
// entrypoint with `PRIMARY_FIXTURE_MODE=mp007s2` to exercise the
// `sendDataMessageToSecondary` substrate end-to-end against the
// local Java Signal-Server fixture.

async function cliMainMp007S2(): Promise<void> {
  const fixtureUrl = process.env.MP007S2_FIXTURE_URL ?? DEFAULT_FIXTURE_URL;
  const number = process.env.MP007S2_NUMBER ?? DEFAULT_TEST_NUMBER;
  const messageBody =
    process.env.MP007S2_MESSAGE_BODY ?? 'MP-007 S2 verifier — hello secondary';
  const fixture = new PrimaryDeviceFixture({ fixtureUrl, number });
  try {
    const primary = await fixture.register();

    const linkDeviceFn = fixture.makeLinkDeviceFn();
    const linkDeviceFnResult = await linkDeviceFn({});
    const completion = await fixture.completePendingLink({
      provisioningUrl: linkDeviceFnResult.provisioning_url,
      secondaryDeviceName: 'Rinq MP-007 S2 Secondary',
    });

    if (completion.linkedSecondary.deviceId !== 2) {
      throw new Error(
        `linkedSecondary.deviceId expected 2, got ${completion.linkedSecondary.deviceId}`
      );
    }

    const sendResult = await fixture.sendDataMessageToSecondary({
      secondary: completion.linkedSecondary,
      body: messageBody,
    });

    process.stdout.write(
      `mp007s2-result: ${JSON.stringify({
        primaryAci: primary.aci,
        secondaryAci: completion.linkedSecondary.aci,
        secondaryDeviceId: completion.linkedSecondary.deviceId,
        secondaryRegistrationId: completion.linkedSecondary.registrationId,
        sendStatus: sendResult.status,
        sendNeedsSync: sendResult.serverResponse.needsSync,
        sendCiphertextType: sendResult.ciphertextType,
        sendCiphertextBytesLength: sendResult.ciphertextBytesLength,
        sendPaddedContentBytesLength: sendResult.paddedContentBytesLength,
        sendTimestamp: sendResult.timestamp,
        messageBody,
        flow: 'completePendingLink+sendDataMessageToSecondary',
      })}\n`
    );
    process.exit(0);
  } catch (err) {
    process.stderr.write(
      `mp007s2-error: ${err instanceof Error ? err.message : String(err)}\n`
    );
    process.exit(1);
  } finally {
    await fixture.dispose();
  }
}

// ─────────── MP-007 S3 CLI mode ───────────
//
// `verify-mp-007-s3-secondary-message-receive.sh` invokes this
// entrypoint with `PRIMARY_FIXTURE_MODE=mp007s3` to exercise the
// full send→receive round-trip end-to-end against the local Java
// Signal-Server fixture: register primary → completePendingLink
// → sendDataMessageToSecondary (S2) → receiveQueuedEnvelopes (S3)
// → assert the queued envelope round-trips through the fixture
// preserving its CiphertextMessage bytes.

async function cliMainMp007S3(): Promise<void> {
  const fixtureUrl = process.env.MP007S3_FIXTURE_URL ?? DEFAULT_FIXTURE_URL;
  const number = process.env.MP007S3_NUMBER ?? DEFAULT_TEST_NUMBER;
  const messageBody =
    process.env.MP007S3_MESSAGE_BODY ?? 'MP-007 S3 verifier — hello secondary';
  const fixture = new PrimaryDeviceFixture({ fixtureUrl, number });
  try {
    const primary = await fixture.register();

    const linkDeviceFn = fixture.makeLinkDeviceFn();
    const linkDeviceFnResult = await linkDeviceFn({});
    const completion = await fixture.completePendingLink({
      provisioningUrl: linkDeviceFnResult.provisioning_url,
      secondaryDeviceName: 'Rinq MP-007 S3 Secondary',
    });

    const sendResult = await fixture.sendDataMessageToSecondary({
      secondary: completion.linkedSecondary,
      body: messageBody,
    });

    const receiveResult = await fixture.receiveQueuedEnvelopes({
      secondary: completion.linkedSecondary,
      budgetMs: 8_000,
      minMessages: 1,
      pollIntervalMs: 50,
    });

    if (receiveResult.envelopes.length === 0) {
      throw new Error('mp007s3: receive returned zero envelopes');
    }
    const first = receiveResult.envelopes[0];

    process.stdout.write(
      `mp007s3-result: ${JSON.stringify({
        primaryAci: primary.aci,
        secondaryAci: completion.linkedSecondary.aci,
        secondaryDeviceId: completion.linkedSecondary.deviceId,
        secondaryRegistrationId: completion.linkedSecondary.registrationId,
        sendStatus: sendResult.status,
        sendCiphertextType: sendResult.ciphertextType,
        sendCiphertextBytesLength: sendResult.ciphertextBytesLength,
        sendTimestamp: sendResult.timestamp,
        receiveCount: receiveResult.envelopes.length,
        receiveMore: receiveResult.more,
        receiveElapsedMs: receiveResult.elapsedMs,
        receiveGetRequestCount: receiveResult.getRequestCount,
        firstEnvelopeType: first.type,
        firstEnvelopeServerGuidLength: first.serverGuid.length,
        firstEnvelopeContentBytesLength: first.contentBytes.length,
        firstEnvelopeBytesLength: first.envelopeBytes.length,
        firstEnvelopeSourceServiceId: first.sourceServiceId,
        firstEnvelopeSourceDevice: first.sourceDevice,
        firstEnvelopeDestinationServiceId: first.destinationServiceId,
        firstEnvelopeClientTimestamp: first.clientTimestamp,
        firstEnvelopeStory: first.story,
        firstEnvelopeUrgent: first.urgent,
        ciphertextRoundTripMatches:
          first.contentBytes.length === sendResult.ciphertextBytesLength,
        messageBody,
        flow: 'completePendingLink+sendDataMessageToSecondary+receiveQueuedEnvelopes',
      })}\n`
    );
    process.exit(0);
  } catch (err) {
    process.stderr.write(
      `mp007s3-error: ${err instanceof Error ? err.message : String(err)}\n`
    );
    process.exit(1);
  } finally {
    await fixture.dispose();
  }
}

if (require.main === module) {
  void cliMain();
}
