// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Between the app and the process without network that writes a backup of a copied
// profile, or reads one into a database of its own; see app/IsolatedBackupMode.main.ts.

import { z } from 'zod';

/** Whose backup it is, and what opens it: values of `items`. */
export const backupAccountSchema = z.object({
  uuid_id: z.string(),
  number_id: z.string(),
  pni: z.string(),
  accountEntropyPool: z.string(),
});

export type BackupAccount = z.infer<typeof backupAccountSchema>;

export const isolatedBackupJobSchema = z
  .object({
    /** Opens the database of the profile. */
    key: z.string(),
    /** An older database needs it to be brought up to date. Nothing connects to it. */
    cdn0Url: z.string(),
    /** Somebody listens on this port of the computer, and must not be reachable. */
    port: z.number(),
  })
  .and(
    z.discriminatedUnion('type', [
      z.object({
        type: z.literal('export'),
        /** Empty. Becomes `SignalBackups`. */
        directory: z.string(),
      }),
      z.object({
        type: z.literal('import'),
        /** `signal-backup-<date>` */
        snapshotDir: z.string(),
        account: backupAccountSchema,
      }),
    ])
  );

export type IsolatedBackupJob = z.infer<typeof isolatedBackupJobSchema>;

export const isolatedBackupMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('isolated') }),
  z.object({
    type: z.literal('progress'),
    done: z.number(),
    total: z.number(),
  }),
  z.object({
    type: z.literal('done'),
    snapshotDir: z.string(),
    /** How many messages the backup has. */
    messages: z.number(),
  }),
  z.object({ type: z.literal('imported') }),
  z.object({ type: z.literal('failed'), error: z.string() }),
]);

export type IsolatedBackupMessage = z.infer<typeof isolatedBackupMessageSchema>;
