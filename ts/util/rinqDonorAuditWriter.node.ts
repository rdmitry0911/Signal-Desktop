// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Rinq Desktop concrete per-profile donor runtime resource — Option β
// (per-profile audit-log writer).
//
// Closure: rinq-desktop-remount-substrate-extension-required v2 (plan §1.5.2).
// Reference doc:
//   Signal-plugin/commit-approval/contracts/CONTRACT_CLOSURE_rinq-desktop-remount-substrate-extension-required.md
//   (C-DESKTOP-REMOUNT-SUBSTRATE-CONCRETE-RESOURCE — Option β).
//
// Pure substrate primitive — NO multi-profile product policy, NO Signal
// chat data, NO SignalStore/SignalDatabase coupling. The resource owns:
//   - One profile id (bound at construction via the factory).
//   - One file path: `<root>/profiles/<profileId>/donor-runtime/donor.log`.
//   - One write stream (opened by open(); closed by close()).
//
// Substrate contract:
//   open()      — mkdir -p the dir; createWriteStream(flags:'a'); waits for
//                 'open' event for deterministic post-state.
//   close()     — best-effort .end(); never throws on already-closed.
//   appendLine  — verifier write_A / write_B proof primitive.
//   readAll     — verifier read_A proof primitive (after-swap read of the
//                 prior A-bound resource handle MUST return pre-swap content).
//   getFilePath — verifier file-stat snapshot scope helper.

import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as path from 'node:path';

import type { ProfileResource } from './rinqMountedRuntime.node.ts';

export class RinqDonorAuditWriter implements ProfileResource {
  private fd: fsSync.WriteStream | null = null;
  private readonly boundFilePath: string;

  constructor(
    private readonly profileId: string,
    private readonly donorRuntimeDir: string
  ) {
    this.boundFilePath = path.join(donorRuntimeDir, 'donor.log');
  }

  async open(): Promise<void> {
    if (this.fd) return; // Idempotent for same profileId.
    await fs.mkdir(this.donorRuntimeDir, { recursive: true });
    this.fd = fsSync.createWriteStream(this.boundFilePath, { flags: 'a' });
    await new Promise<void>((resolve, reject) => {
      this.fd!.once('open', () => resolve());
      this.fd!.once('error', reject);
    });
  }

  async close(): Promise<void> {
    if (!this.fd) return;
    const stream = this.fd;
    this.fd = null;
    await new Promise<void>(resolve => {
      stream.end(() => resolve());
    });
  }

  getMountedProfileId(): string {
    return this.profileId;
  }

  /** Append a line. Used by the verifier write_A / write_B proofs. */
  async appendLine(line: string): Promise<void> {
    if (!this.fd) {
      throw new Error(
        `RinqDonorAuditWriter: not open (profile=${this.profileId})`
      );
    }
    await new Promise<void>((resolve, reject) => {
      this.fd!.write(line + '\n', err => (err ? reject(err) : resolve()));
    });
  }

  /** Read all current content. Used by the verifier read_A proof
   *  (the A-bound handle is held across swap; after swap, readAll
   *  via the bound file path MUST return the pre-swap content). */
  async readAll(): Promise<string> {
    return fs.readFile(this.boundFilePath, 'utf-8').catch(() => '');
  }

  getFilePath(): string {
    return this.boundFilePath;
  }
}

/** Factory binds the resource to a profile id + donor runtime dir resolver. */
export function rinqDonorAuditWriterFactory(
  donorRuntimeDirResolver: (profileId: string) => string
): (profileId: string) => RinqDonorAuditWriter {
  return (profileId: string): RinqDonorAuditWriter =>
    new RinqDonorAuditWriter(profileId, donorRuntimeDirResolver(profileId));
}
