// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// What `signal/signBackupStatement` signs. A signature says that the account made exactly
// this backup, so everything that can be compared with the last export is compared.

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

import { z } from 'zod';

const MAX_STATEMENT_BYTES = 16 * 1024;
const FILES_AT_ONCE = 4;
const CHUNK_BYTES = 1024 * 1024;

export type ExportedBackup = Readonly<{
  account: { aci: string; identity_key: string };
  snapshot: string;
  contentsSha256: string;
}>;

const statementSchema = z.object({
  type: z.literal('rinq-backup-statement'),
  version: z.literal(1),
  account: z.object({ aci: z.string(), identity_key: z.string() }),
  snapshot: z.string(),
  contents_sha256: z.string(),
});

async function hashFile(
  path: string,
  onRead: (bytes: number) => void
): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, {
    highWaterMark: CHUNK_BYTES,
  })) {
    hash.update(chunk);
    onRead(chunk.length);
  }
  return hash.digest('hex');
}

/**
 * The sum of the list of all files, which the statement has. `directory` is what the
 * plugin gets as `SignalBackups`; the list has the format of sha256sum and the order of
 * the bytes of the paths.
 */
export async function hashContents(
  directory: string,
  onProgress: (done: number, total: number) => void
): Promise<string> {
  const entries = await readdir(directory, {
    withFileTypes: true,
    recursive: true,
  });
  const paths = entries
    .filter(entry => !entry.isDirectory())
    .map(entry => join(entry.parentPath, entry.name));
  const sizes = await Promise.all(paths.map(async it => (await stat(it)).size));
  const total = sizes.reduce((sum, size) => sum + size, 0);

  let done = 0;
  const onRead = (bytes: number) => {
    done += bytes;
    onProgress(done, total);
  };
  const lines = new Array<{ name: Buffer<ArrayBuffer>; line: string }>();
  const queue = paths.values();
  const work = async () => {
    for (const path of queue) {
      const name = ['SignalBackups', ...relative(directory, path).split(sep)];
      // eslint-disable-next-line no-await-in-loop
      const sum = await hashFile(path, onRead);
      const text = name.join('/');
      lines.push({ name: Buffer.from(text), line: `${sum}  ${text}\n` });
    }
  };
  await Promise.all(Array.from({ length: FILES_AT_ONCE }, work));
  lines.sort((a, b) => Buffer.compare(a.name, b.name));
  return createHash('sha256')
    .update(lines.map(it => it.line).join(''))
    .digest('hex');
}

/** Returns why the statement is not about `backup`, or null. */
export function getStatementProblem(
  statement: string,
  { account, snapshot, contentsSha256 }: ExportedBackup
): string | null {
  if (Buffer.byteLength(statement) > MAX_STATEMENT_BYTES) {
    return 'too long';
  }
  let json: unknown;
  try {
    json = JSON.parse(statement);
  } catch {
    return 'not JSON';
  }
  const parsed = statementSchema.safeParse(json);
  if (!parsed.success) {
    return 'not a statement about a backup';
  }
  const { data } = parsed;
  if (
    data.account.aci !== account.aci ||
    data.account.identity_key !== account.identity_key
  ) {
    return 'about another account';
  }
  if (data.snapshot !== snapshot) {
    return 'about another backup';
  }
  return data.contents_sha256 === contentsSha256 ? null : 'about other files';
}
