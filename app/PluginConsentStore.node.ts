// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// What the user allowed, by plugin id and developer key. Another key is another
// plugin. The file is protected like the rest of the user's files: a program of
// the same user can change it.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import semver from 'semver';
import { z } from 'zod';

import { createLogger } from '../ts/logging/log.std.ts';

const log = createLogger('PluginConsentStore');

const recordSchema = z.object({
  pluginId: z.string(),
  developerKey: z.string(),
  isAllowed: z.boolean(),
  /** Capabilities that the user allowed and switched off. */
  approved: z.array(z.string()),
  denied: z.array(z.string()),
  /** An older version never starts again. Kept when consent is withdrawn. */
  highestVersion: z.string().nullable(),
});
const fileSchema = z.object({
  version: z.literal(1),
  plugins: z.array(recordSchema),
});

export type ConsentRecord = Readonly<z.infer<typeof recordSchema>>;

export class PluginConsentStore {
  readonly #path: string;
  #records: ReadonlyArray<ConsentRecord>;

  constructor(path: string) {
    this.#path = path;
    this.#records = this.#read();
  }

  #read(): ReadonlyArray<ConsentRecord> {
    try {
      return fileSchema.parse(JSON.parse(readFileSync(this.#path, 'utf8')))
        .plugins;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        // The user is asked again for every plugin.
        log.warn(`cannot use the stored answers: ${String(error)}`);
      }
      return [];
    }
  }

  get(pluginId: string, developerKey: string): ConsentRecord | undefined {
    return this.#records.find(
      it => it.pluginId === pluginId && it.developerKey === developerKey
    );
  }

  /** The key of this plugin that the user allowed, if any. */
  getAllowedKey(pluginId: string): string | undefined {
    return this.#records.find(it => it.pluginId === pluginId && it.isAllowed)
      ?.developerKey;
  }

  set(
    pluginId: string,
    developerKey: string,
    answer: Pick<ConsentRecord, 'isAllowed' | 'approved' | 'denied'>
  ): void {
    const highestVersion =
      this.get(pluginId, developerKey)?.highestVersion ?? null;
    this.#write({ pluginId, developerKey, ...answer, highestVersion });
  }

  /** Remember a version that is about to run. */
  raiseVersion(pluginId: string, developerKey: string, version: string): void {
    const record = this.get(pluginId, developerKey);
    if (record == null) {
      throw new Error('no answer for this plugin');
    }
    const { highestVersion } = record;
    if (highestVersion == null || semver.gt(version, highestVersion)) {
      this.#write({ ...record, highestVersion: version });
    }
  }

  #write(record: ConsentRecord): void {
    const { pluginId, developerKey } = record;
    // Another process may have written in the meantime.
    this.#records = this.#read();
    const records = [
      ...this.#records.filter(it => it !== this.get(pluginId, developerKey)),
      record,
    ];
    mkdirSync(dirname(this.#path), { recursive: true, mode: 0o700 });
    const temporary = `${this.#path}.tmp`;
    writeFileSync(
      temporary,
      JSON.stringify({ version: 1, plugins: records }, null, 2),
      { mode: 0o600 }
    );
    renameSync(temporary, this.#path);
    this.#records = records;
  }
}
