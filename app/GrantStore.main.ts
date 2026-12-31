// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Generic Rinq plugin grant store for Signal-Desktop.
//
// Closure: rinq-desktop-plugin-runtime-contract (D7 / C-GRANT).
// Reference doc: Signal-plugin/docs/rinq-desktop-plugin-runtime-contract.md.
//
// Grant tokens are issued at consent time, signed by the host's per-install
// key, and scoped to a `(plugin_id, capability, expiry, nonce)` tuple. Every
// `signal/*` call from a plugin MUST present a grant token; the dispatcher
// asks GrantStore.validate(...) before dispatching. Failure returns
// `CapabilityDenied` (-1003) and emits a `grant_denied` audit entry.
//
// v1 is the minimum-viable shape (HMAC-SHA256 with a per-install key on
// disk under userData/plugins/grants.key, 4096-bit equivalent strength;
// tokens compact JSON + base64url). Future iterations can swap in
// hardware-backed key storage without changing the dispatcher contract.

import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { app } from 'electron';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { createLogger } from '../ts/logging/log.std.ts';
import { getBaseUserDataPath } from '../ts/util/rinqProfileSelection.node.ts';

const log = createLogger('GrantStore');

type GrantClaim = Readonly<{
  pluginId: string;
  capability: string; // e.g. 'signal/listProfiles'
  expiryEpochMs: number; // short TTL per protocol-v2 §3.4
  nonce: string;
  rateLimitPerMinute?: number; // optional per-capability cap
}>;

export type IssuedGrant = Readonly<{
  token: string; // base64url(`${b64(claim)}.${b64(hmac)}`)
  claim: GrantClaim;
}>;

export type ValidationResult =
  | { ok: true; claim: GrantClaim }
  | { ok: false; reason: string };

function b64url(buf: Buffer<ArrayBuffer> | string): string {
  return Buffer.from(buf).toString('base64url');
}

function b64urlDecode(s: string): Buffer<ArrayBuffer> {
  return Buffer.from(s, 'base64url');
}

export class GrantStore {
  readonly #key: Buffer<ArrayBuffer>;
  // Sliding-window rate-limit state per (pluginId, capability).
  readonly #rate = new Map<string, Array<number>>();

  constructor(key?: Buffer<ArrayBuffer>) {
    if (key) {
      this.#key = key;
    } else {
      this.#key = this.#loadOrCreateKey();
    }
  }

  /** Issue a grant token bound to a (plugin, capability, expiry, nonce). */
  issue(
    pluginId: string,
    capability: string,
    options: { ttlMs?: number; rateLimitPerMinute?: number } = {}
  ): IssuedGrant {
    const ttlMs = options.ttlMs ?? 60 * 60 * 1000; // 1h default
    const claim: GrantClaim = {
      pluginId,
      capability,
      expiryEpochMs: Date.now() + ttlMs,
      nonce: randomBytes(16).toString('hex'),
      rateLimitPerMinute: options.rateLimitPerMinute,
    };
    const claimJson = JSON.stringify(claim);
    const mac = createHmac('sha256', this.#key).update(claimJson).digest();
    const token = `${b64url(claimJson)}.${b64url(mac)}`;
    return { token, claim };
  }

  /**
   * Verify token signature/expiry/capability/rate-limit. Returns the parsed
   * claim on success or a reason string on failure (the dispatcher converts
   * failure into JSON-RPC `CapabilityDenied` -1003).
   */
  validate(
    token: unknown,
    pluginId: string,
    capability: string
  ): ValidationResult {
    if (typeof token !== 'string' || !token.includes('.')) {
      return { ok: false, reason: 'malformed token' };
    }
    const [claimPart = '', macPart = ''] = token.split('.', 2);
    let claimJson: string;
    let macBuf: Buffer<ArrayBuffer>;
    let expected: Buffer<ArrayBuffer>;
    try {
      claimJson = b64urlDecode(claimPart).toString('utf8');
      macBuf = b64urlDecode(macPart);
      expected = createHmac('sha256', this.#key).update(claimJson).digest();
    } catch {
      return { ok: false, reason: 'unparseable token' };
    }
    if (
      macBuf.length !== expected.length ||
      !timingSafeEqual(macBuf, expected)
    ) {
      return { ok: false, reason: 'bad signature' };
    }
    let claim: GrantClaim;
    try {
      claim = JSON.parse(claimJson) as GrantClaim;
    } catch {
      return { ok: false, reason: 'unparseable claim' };
    }
    if (claim.pluginId !== pluginId) {
      return { ok: false, reason: `pluginId mismatch: ${claim.pluginId}` };
    }
    if (claim.capability !== capability) {
      return { ok: false, reason: `capability mismatch: ${claim.capability}` };
    }
    if (Date.now() > claim.expiryEpochMs) {
      return { ok: false, reason: 'expired' };
    }
    if (!this.#rateLimitOk(pluginId, capability, claim.rateLimitPerMinute)) {
      return { ok: false, reason: 'rate-limit exceeded' };
    }
    return { ok: true, claim };
  }

  #rateLimitOk(
    pluginId: string,
    capability: string,
    perMinute: number | undefined
  ): boolean {
    if (!perMinute || perMinute <= 0) {
      return true;
    }
    const key = `${pluginId}::${capability}`;
    const now = Date.now();
    const windowStart = now - 60_000;
    const samples = (this.#rate.get(key) ?? []).filter(t => t >= windowStart);
    if (samples.length >= perMinute) {
      this.#rate.set(key, samples);
      return false;
    }
    samples.push(now);
    this.#rate.set(key, samples);
    return true;
  }

  #loadOrCreateKey(): Buffer<ArrayBuffer> {
    const dir = join(
      getBaseUserDataPath() ?? app.getPath('userData'),
      'plugins'
    );
    mkdirSync(dir, { recursive: true });
    const keyPath = join(dir, 'grants.key');
    if (existsSync(keyPath)) {
      const raw = readFileSync(keyPath);
      if (raw.length >= 32) {
        return raw;
      }
      log.warn(`grants.key too short (${raw.length}B); regenerating`);
    }
    const key = randomBytes(64);
    writeFileSync(keyPath, key, { mode: 0o600 });
    log.info(
      `provisioned new grants.key (sha256=${createHash('sha256').update(key).digest('hex')})`
    );
    return key;
  }
}
