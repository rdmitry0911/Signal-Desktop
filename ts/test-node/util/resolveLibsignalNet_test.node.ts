// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { assert } from 'chai';

import {
  getLibsignalServer,
  resolveLibsignalNet,
} from '../../util/resolveLibsignalNet.node.ts';

describe('resolveLibsignalNet', () => {
  const certificateAuthority = 'PEM';
  const get = (url: string, isStaging = false) =>
    getLibsignalServer({ url, certificateAuthority, isStaging });

  it("knows Signal's servers", () => {
    assert.strictEqual(get('https://chat.signal.org'), 'production');
    assert.strictEqual(get('https://chat.signal.org/'), 'production');
    assert.strictEqual(get('https://chat.staging.signal.org'), 'staging');
    // A staging build or environment.
    assert.strictEqual(get('https://chat.signal.org', true), 'staging');
  });

  it('takes a server on this computer only with a certificate', () => {
    for (const host of ['localhost', '127.0.0.1', '[::1]']) {
      const url = `https://${host}:4443`;
      assert.strictEqual(get(url), 'local');
      assert.strictEqual(get(url, true), 'local');
      assert.throws(
        () => getLibsignalServer({ url, isStaging: false }),
        'cannot use the server'
      );
    }
  });

  for (const url of [
    'https://signal.example.com',
    'https://staging.example.com',
    'https://chat.signal.org.example.com',
    'https://chat.staging.signal.org.example.com',
    'https://chat.signal.org@example.com',
    'https://example.com/chat.signal.org',
    'https://chat.signal.org:4443',
    'http://chat.signal.org',
    'https://192.168.1.10:4443',
  ]) {
    it(`never goes to Signal instead of ${url}`, () => {
      for (const isStaging of [false, true]) {
        assert.throws(() => get(url, isStaging), 'cannot use the server');
        assert.throws(
          () =>
            resolveLibsignalNet({
              url,
              version: '1.2.3',
              certificateAuthority,
              isStaging,
            }),
          'cannot use the server'
        );
      }
    });
  }
});
