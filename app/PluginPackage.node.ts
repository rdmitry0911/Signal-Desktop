// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Checks a plugin package before it runs. The developer signs one file that
// names the plugin, its version, the developer key and the hash of every other
// file. A package with a file that is changed, missing or not listed is refused.
//
// The plugin then runs from a private copy made of the very bytes that were
// checked, so replacing the package after the check has no effect. The copy
// belongs to the user: another program of the same user can still change it.

import {
  createHash,
  createPublicKey,
  verify,
  type KeyObject,
} from 'node:crypto';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import semver from 'semver';
import { z } from 'zod';

import {
  PluginProblem,
  type PluginProblemInfo,
} from '../ts/types/PluginSurface.std.ts';
import {
  parsePluginManifest,
  type PluginManifest,
} from './PluginManifest.std.ts';

export const SIGNATURE_FILE = 'signal_plugin.sig';
export const MANIFEST_FILE = 'signal_plugin.json';
const SIGNATURE_TYPE = 'spp-package+v1';
const MAX_FILES = 2000;
const MAX_TOTAL_BYTES = 512 * 1024 * 1024;
const MAX_SIGNATURE_BYTES = 1024 * 1024;
// The Finder adds this file on its own. It is not copied, so it never runs.
const IGNORED_FILES = new Set(['.DS_Store']);

const headerSchema = z.object({
  alg: z.literal('ES256'),
  typ: z.literal(SIGNATURE_TYPE),
});

const claimsSchema = z.object({
  // Also used as a directory name.
  plugin_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
  plugin_version: z
    .string()
    .max(64)
    .refine(version => semver.valid(version) != null),
  developer_key: z.string().max(128),
  files: z.record(z.string(), z.string().regex(/^[0-9a-f]{64}$/)),
});

export class PluginPackageError extends Error {
  readonly info: PluginProblemInfo;

  constructor(problem: PluginProblem, detail: string | null = null) {
    super(detail == null ? problem : `${problem}: ${detail}`);
    this.info = { problem, detail };
  }
}

export type PluginPackage = Readonly<{
  manifest: PluginManifest;
  /** SEC1 bytes of the P-256 key in base64url. */
  developerKey: string;
  /** Names this exact package: it covers the hash of every file. */
  digest: string;
  files: ReadonlyMap<string, Buffer<ArrayBuffer>>;
  /** The content of the signature file. */
  signature: string;
}>;

/** SHA-256 of the developer key, for the user to compare. */
export function getKeyFingerprint(developerKey: string): string {
  return createHash('sha256')
    .update(Buffer.from(developerKey, 'base64url'))
    .digest('hex')
    .toUpperCase()
    .replace(/(.{4})(?=.)/g, '$1 ');
}

function parseKey(developerKey: string): KeyObject {
  const sec1 = Buffer.from(developerKey, 'base64url');
  // Only one spelling, because the consent of the user is stored for the text.
  if (
    sec1.length !== 65 ||
    sec1[0] !== 4 ||
    sec1.toString('base64url') !== developerKey
  ) {
    throw new Error('malformed developer key');
  }
  return createPublicKey({
    format: 'jwk',
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: sec1.subarray(1, 33).toString('base64url'),
      y: sec1.subarray(33).toString('base64url'),
    },
  });
}

/** The claims of a compact JWS that is signed with the key it names. */
function parseSignature(token: string): z.infer<typeof claimsSchema> {
  const [header, body, signature, ...rest] = token.split('.');
  if (!header || !body || !signature || rest.length > 0) {
    throw new Error('malformed signature file');
  }
  const decode = (part: string) =>
    JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  headerSchema.parse(decode(header));
  const claims = claimsSchema.parse(decode(body));
  const isValid = verify(
    'sha256',
    Buffer.from(`${header}.${body}`),
    { key: parseKey(claims.developer_key), dsaEncoding: 'ieee-p1363' },
    Buffer.from(signature, 'base64url')
  );
  if (!isValid) {
    throw new Error('the signature does not fit');
  }
  return claims;
}

/** Paths of all files below `root`, with `/`. Links are never followed. */
async function listFiles(root: string): Promise<Array<string>> {
  const files: Array<string> = [];
  const directories = [''];
  for (let dir = directories.pop(); dir != null; dir = directories.pop()) {
    // eslint-disable-next-line no-await-in-loop
    for (const entry of await readdir(join(root, dir), {
      withFileTypes: true,
    })) {
      const path = `${dir}${entry.name}`;
      if (entry.isDirectory()) {
        directories.push(`${path}/`);
      } else if (!entry.isFile()) {
        throw new PluginPackageError(PluginProblem.Changed, path);
      } else if (!IGNORED_FILES.has(entry.name)) {
        files.push(path);
      }
      if (files.length + directories.length > MAX_FILES) {
        throw new PluginPackageError(PluginProblem.Invalid, 'too many files');
      }
    }
  }
  return files;
}

/** Reads and checks a whole package; throws `PluginPackageError`. */
export async function readPluginPackage(root: string): Promise<PluginPackage> {
  if (!(await lstat(root)).isDirectory()) {
    throw new PluginPackageError(PluginProblem.Invalid, 'not a directory');
  }
  const paths = await listFiles(root);
  if (!paths.includes(SIGNATURE_FILE)) {
    throw new PluginPackageError(PluginProblem.Unsigned);
  }
  if ((await lstat(join(root, SIGNATURE_FILE))).size > MAX_SIGNATURE_BYTES) {
    throw new PluginPackageError(PluginProblem.Invalid, SIGNATURE_FILE);
  }
  const token = (await readFile(join(root, SIGNATURE_FILE), 'utf8')).trim();
  let claims;
  try {
    claims = parseSignature(token);
  } catch {
    throw new PluginPackageError(PluginProblem.Invalid, SIGNATURE_FILE);
  }

  const expected = new Map(Object.entries(claims.files));
  const files = new Map<string, Buffer<ArrayBuffer>>();
  let total = 0;
  for (const path of paths) {
    if (path === SIGNATURE_FILE) {
      continue;
    }
    const hash = expected.get(path);
    if (hash == null) {
      throw new PluginPackageError(PluginProblem.Changed, path);
    }
    // eslint-disable-next-line no-await-in-loop
    total += (await lstat(join(root, path))).size;
    if (total > MAX_TOTAL_BYTES) {
      throw new PluginPackageError(PluginProblem.Invalid, 'too large');
    }
    // One read: these bytes are checked here and run later.
    // eslint-disable-next-line no-await-in-loop
    const data = await readFile(join(root, path));
    if (createHash('sha256').update(data).digest('hex') !== hash) {
      throw new PluginPackageError(PluginProblem.Changed, path);
    }
    files.set(path, data);
    expected.delete(path);
  }
  const [missing] = expected.keys();
  if (missing != null) {
    throw new PluginPackageError(PluginProblem.Changed, missing);
  }

  const manifest = parsePluginManifest(files.get(MANIFEST_FILE));
  if (
    manifest == null ||
    manifest.plugin.id !== claims.plugin_id ||
    manifest.plugin.version !== claims.plugin_version
  ) {
    throw new PluginPackageError(PluginProblem.Invalid, MANIFEST_FILE);
  }
  return {
    manifest,
    developerKey: claims.developer_key,
    digest: createHash('sha256').update(token).digest('hex'),
    files,
    signature: token,
  };
}

/** Writes the checked bytes and the signature to a new directory below `root`. */
export async function copyPluginPackage(
  { files, manifest, signature }: PluginPackage,
  root: string
): Promise<string> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const copy = await mkdtemp(join(root, `${manifest.plugin.id}-`));
  try {
    for (const [path, data] of [
      ...files,
      [SIGNATURE_FILE, signature] as const,
    ]) {
      const target = join(copy, path);
      // eslint-disable-next-line no-await-in-loop
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      // eslint-disable-next-line no-await-in-loop
      await writeFile(target, data, { flag: 'wx', mode: 0o500 });
    }
  } catch (error) {
    await rm(copy, { recursive: true, force: true });
    throw error;
  }
  return copy;
}
