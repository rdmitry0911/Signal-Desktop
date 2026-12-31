// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { z } from 'zod';

import { createLogger } from '../ts/logging/log.std.ts';

const log = createLogger('PluginManifest');

// Schema mirrors the protocol-v2 `PluginManifest` shape + the new
// `transport.desktop.{linux,macos}` block enumerated by
// Signal-plugin/scripts/verify-manifest-api-consistency.py (Slice 6).
const PluginMetaSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  version: z.string().min(1),
  spp_version: z.string().optional(),
  type: z.string().optional(),
  description: z.string().optional(),
  author: z.string().optional(),
  icon: z.string().optional(),
});

const RequestSchema = z
  .object({
    description: z.string().optional(),
    reason: z.string().optional(),
    required: z.boolean().optional(),
  })
  .passthrough();

// An address that the plugin always needs. One that the user enters is asked for
// with `signal/requestNetworkAccess`.
const NetworkSchema = z.object({
  host: z.string().max(253),
  port: z.number().int().min(1).max(65535),
  reason: z.string().optional(),
  required: z.boolean().optional(),
});

const ProvideSchema = z
  .object({
    method: z.string().min(1),
    description: z.string().optional(),
    slot: z.string().optional(),
    title: z.string().optional(),
    priority: z.number().optional(),
  })
  .passthrough();

const LifecycleSchema = z
  .object({
    start_on: z.array(z.string()).optional(),
    keep_alive: z.boolean().optional(),
    restart_on_crash: z.boolean().optional(),
    max_restart_attempts: z.number().int().nonnegative().optional(),
  })
  .passthrough();

const DesktopPlatformSchema = z
  .object({
    in_process_module: z.string().endsWith('.mjs').optional(),
    socket: z.string().optional(),
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
  })
  .refine(
    v => v.in_process_module != null || v.socket != null || v.command != null,
    {
      message:
        'must declare at least one of in_process_module / socket / command',
    }
  );

const TransportSchema = z
  .object({
    desktop: z
      .object({
        linux: DesktopPlatformSchema.optional(),
        macos: DesktopPlatformSchema.optional(),
      })
      .optional(),
  })
  .optional();

const PluginManifestSchema = z.object({
  plugin: PluginMetaSchema,
  requests: z.record(z.string(), RequestSchema).optional().default({}),
  network: z.array(NetworkSchema).max(50).optional().default([]),
  provides: z.record(z.string(), ProvideSchema).optional().default({}),
  lifecycle: LifecycleSchema.optional().default({}),
  transport: TransportSchema,
});

export type PluginManifest = z.infer<typeof PluginManifestSchema>;

/** Returns null when the file is missing or does not fit the schema. */
export function parsePluginManifest(
  data: Buffer<ArrayBuffer> | undefined
): PluginManifest | null {
  if (data == null) {
    return null;
  }
  let json: unknown;
  try {
    json = JSON.parse(data.toString('utf8'));
  } catch (error) {
    log.warn(`invalid JSON: ${String(error)}`);
    return null;
  }
  const result = PluginManifestSchema.safeParse(json);
  if (!result.success) {
    const issues = result.error.issues.map(
      issue => `${issue.path.join('.')}: ${issue.message}`
    );
    log.warn(`schema violation: ${issues.join('; ')}`);
    return null;
  }
  return result.data;
}
