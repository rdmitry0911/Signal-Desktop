// Copyright 2027 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { assert } from 'chai';
import { randomBytes, randomUUID } from 'node:crypto';
import jsQR from 'jsqr';
import { compute } from '../../components/BrandedQRCode.dom.tsx';
import { LinkedDeviceCapabilities } from '../../types/LinkedDevices.std.ts';
import { linkDeviceRoute } from '../../util/signalRoutes.std.ts';

const SCALE = 4;
const QUIET_ZONE = 4;

/** Reads the code as it is drawn, with the hole for the logo. */
function read(link: string): { text: string | undefined; modules: number } {
  const { path, moduleCount } = compute(link);
  const width = (moduleCount + 2 * QUIET_ZONE) * SCALE;
  const image = new Uint8ClampedArray(width * width * 4).fill(255);
  // Each dark module starts at the middle of its left side, in units of a half.
  for (const [, x, y] of path.matchAll(/M(\d+) (\d+)/g)) {
    const left = (Number(x) / 2 + QUIET_ZONE) * SCALE;
    const top = ((Number(y) - 1) / 2 + QUIET_ZONE) * SCALE;
    for (let row = top; row < top + SCALE; row += 1) {
      const start = (row * width + left) * 4;
      for (let pixel = start; pixel < start + SCALE * 4; pixel += 4) {
        image.fill(0, pixel, pixel + 3);
      }
    }
  }
  return { text: jsQR(image, width, width)?.data, modules: moduleCount };
}

describe('BrandedQRCode', () => {
  it('can be read with the logo, whatever its size', () => {
    const sizes = new Set<number>();
    for (let i = 0; i < 60; i += 1) {
      const link = linkDeviceRoute
        .toAppUrl({
          uuid: i % 2 === 0 ? randomUUID() : randomBytes(16).toString('base64'),
          // Every `/` and `+` makes the link longer.
          pubKey: Buffer.concat([
            Buffer.alloc(i % 33, 0xff),
            randomBytes(33 - (i % 33)),
          ]).toString('base64'),
          capabilities: [
            LinkedDeviceCapabilities.nopni,
            LinkedDeviceCapabilities.nopni2,
            LinkedDeviceCapabilities.backup5,
          ],
        })
        .toString();
      const { text, modules } = read(link);
      sizes.add(modules);
      assert.strictEqual(text, link, `${modules} modules`);
    }
    assert.isAtLeast(sizes.size, 2);
  });
});
