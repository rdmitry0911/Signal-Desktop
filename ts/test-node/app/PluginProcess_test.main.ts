// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { assert } from 'chai';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createFrameDecoder,
  encodeFrame,
} from '../../../app/PluginFrames.std.js';
import { resolveCommand } from '../../../app/PluginProcess.main.js';

describe('PluginProcess', () => {
  describe('createFrameDecoder', () => {
    const messages = [
      { method: 'a', params: { text: 'Привет 👋' } },
      { id: 1, result: null },
      { method: 'b', params: { text: 'x'.repeat(100_000) } },
    ];

    it('decodes messages split at any point', () => {
      const bytes = Buffer.concat(messages.map(encodeFrame));
      for (const step of [1, 7, 4096, bytes.length]) {
        const decode = createFrameDecoder();
        const decoded: Array<unknown> = [];
        // Single bytes only for the short messages; it is slow for the long one.
        const end = step === 1 ? bytes.length - 100_000 : bytes.length;
        for (let i = 0; i < end; i += step) {
          decoded.push(...decode(bytes.subarray(i, Math.min(i + step, end))));
        }
        assert.deepEqual(
          decoded,
          step === 1 ? messages.slice(0, 2) : [...messages]
        );
      }
    });

    it('rejects bad frames', () => {
      for (const bad of [
        'Content-Length: 99999999\r\n\r\n',
        'Content-Length: -1\r\n\r\n',
        'Length: 2\r\n\r\n{}',
        'Content-Length: 4\r\n\r\nnull',
        'Content-Length: 2\r\n\r\n{]',
        'x'.repeat(2000),
      ]) {
        assert.throws(() => createFrameDecoder()(Buffer.from(bad)), Error, '');
      }
    });
  });

  describe('resolveCommand', () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'plugin-process-'));
      mkdirSync(join(dir, 'plugin'));
      for (const name of ['outside', 'plugin/inside']) {
        writeFileSync(join(dir, name), '');
        chmodSync(join(dir, name), 0o755);
      }
    });
    afterEach(() => rmSync(dir, { recursive: true }));

    it('finds a program only in the plugin directory', () => {
      const root = join(dir, 'plugin');
      assert.match(resolveCommand(root, 'inside'), /plugin\/inside$/);
      for (const bad of ['../outside', join(dir, 'outside'), 'node', '.']) {
        assert.throws(() => resolveCommand(root, bad));
      }
    });
  });
});
