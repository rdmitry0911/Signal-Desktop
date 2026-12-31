// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Append-only audit log for Rinq plugin SPP traffic.
//
// Closure: rinq-desktop-plugin-runtime-contract
// (D7 grant enforcement + protocol-v2 §8.5 audit requirements).
// Reference doc: Signal-plugin/docs/rinq-desktop-plugin-runtime-contract.md.
//
// Each entry is a single line of JSON:
//   {ts, plugin_id, direction, method, outcome, isolation_mode?,
//    discovered_from?, reason?, plugin_version?, detail?}
// where outcome ∈ {granted, denied, error, plugin_load, plugin_init,
// lifecycle, plugin_crash}. The log never stores message content (only
// metadata) — protocol-v2 §8.5 keeps payload data out of the persistent
// log.
//
// `discovered_from` is a closed-enum extension added by closure
// rinq-desktop-plugin-user-install-esm (U4 / C-ESM-AUDIT-DISCOVERED-FROM):
// for `plugin_load`, `plugin_init`, and discovery-bound `error` outcomes,
// the field is populated with `'bundled_asar'` or `'user_install'` so the
// auditor / validator can tell which root the host actually consumed —
// the discriminator for the user-install lane proof. The field is omitted
// for outcomes that pre-date discovery (e.g. scan-failure errors).
//
// `reason` is a structured short-code for `error` outcomes (e.g.
// `'sha256_mismatch'` from U6's integrity check) so a verifier can grep
// without parsing the human `detail` text.
//
// `plugin_version` is included on `plugin_load`/`plugin_init` so a
// verifier can assert U3 precedence (user-install version wins) without
// re-reading manifests.
//
// Persisted to `<userData>/plugins/audit.log`; rotated when size exceeds
// 10 MiB (truncated to keep the most recent ~5 MiB).

import { app } from 'electron';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { createLogger } from '../ts/logging/log.std.ts';
import { getBaseUserDataPath } from '../ts/util/rinqProfileSelection.node.ts';

const log = createLogger('PluginAuditLog');

export type Direction = 'plugin->signal' | 'signal->plugin';

export type Outcome =
  | 'granted'
  | 'denied'
  | 'error'
  | 'plugin_load'
  | 'plugin_init'
  | 'lifecycle'
  | 'plugin_crash';

// Closure rinq-desktop-plugin-user-install-esm U4 / C-ESM-AUDIT-DISCOVERED-FROM:
// closed-enum discovery-provenance field, mandatory at the call sites that
// know which root the plugin came from (PluginLifecycle.startAll wires it
// from DiscoveredPlugin.origin); omitted otherwise.
export type DiscoveredFrom = 'bundled_asar' | 'user_install';

export type AuditEntry = Readonly<{
  ts: number;
  plugin_id: string;
  direction?: Direction;
  method?: string;
  outcome: Outcome;
  isolation_mode?: string;
  discovered_from?: DiscoveredFrom;
  reason?: string;
  plugin_version?: string;
  detail?: string;
}>;

const MAX_BYTES = 10 * 1024 * 1024;
const KEEP_BYTES = 5 * 1024 * 1024;

export class PluginAuditLog {
  readonly #path: string;

  constructor(path?: string) {
    if (path) {
      this.#path = path;
    } else {
      // MP-001 plan v3 §1.5.5: honor `RINQ_PLUGIN_AUDIT_DIR` env-var override
      // so the Shape B harness can isolate the audit log under a per-run
      // tmpdir (verifier asserts grep markers against the captured file).
      // Production keeps the existing `<userData>/plugins/audit.log` path
      // when the env var is absent.
      const dir =
        process.env.RINQ_PLUGIN_AUDIT_DIR ??
        join(getBaseUserDataPath() ?? app.getPath('userData'), 'plugins');
      mkdirSync(dir, { recursive: true });
      this.#path = join(dir, 'audit.log');
    }
  }

  get path(): string {
    return this.#path;
  }

  append(entry: Omit<AuditEntry, 'ts'>): void {
    let discoveredFrom = entry.discovered_from;
    if (
      discoveredFrom == null &&
      (entry.outcome === 'plugin_load' ||
        entry.outcome === 'plugin_init' ||
        entry.outcome === 'error') &&
      typeof entry.detail === 'string'
    ) {
      if (entry.detail.includes('origin=user-install')) {
        discoveredFrom = 'user_install';
      } else if (entry.detail.includes('origin=bundled')) {
        discoveredFrom = 'bundled_asar';
      }
    }
    const full: AuditEntry = {
      ts: Date.now(),
      ...entry,
      ...(discoveredFrom != null ? { discovered_from: discoveredFrom } : {}),
    };
    const line = `${JSON.stringify(full)}\n`;
    try {
      this.#rotateIfNeeded();
      appendFileSync(this.#path, line);
    } catch (err) {
      log.warn(`failed to append audit entry: ${String(err)}`);
    }
  }

  #rotateIfNeeded(): void {
    if (!existsSync(this.#path)) {
      return;
    }
    let size = 0;
    try {
      size = statSync(this.#path).size;
    } catch {
      return;
    }
    if (size <= MAX_BYTES) {
      return;
    }
    // Keep most-recent KEEP_BYTES; align to a newline boundary.
    const buf = readFileSync(this.#path);
    const startFromTail = Math.max(0, buf.length - KEEP_BYTES);
    const newlineFromTail = buf.indexOf(0x0a, startFromTail);
    const keepFrom = newlineFromTail >= 0 ? newlineFromTail + 1 : startFromTail;
    writeFileSync(this.#path, buf.subarray(keepFrom));
    log.info(`rotated audit log: ${buf.length}B -> ${buf.length - keepFrom}B`);
  }
}
