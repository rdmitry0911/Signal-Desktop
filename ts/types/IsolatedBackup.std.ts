// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Between the app and the process without network that writes a backup of a copied
// profile; see app/IsolatedBackupMode.main.ts.

import { z } from 'zod';

export const isolatedBackupJobSchema = z.object({
  /** Opens the database of the copy. */
  key: z.string(),
  /** Empty. Becomes `SignalBackups`. */
  directory: z.string(),
  /** Somebody listens on this port of the computer, and must not be reachable. */
  port: z.number(),
});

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
  z.object({ type: z.literal('failed'), error: z.string() }),
]);

export type IsolatedBackupMessage = z.infer<typeof isolatedBackupMessageSchema>;
