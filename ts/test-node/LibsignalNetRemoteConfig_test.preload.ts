// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { assert } from 'chai';
import type { Net } from '@signalapp/libsignal-client/dist/net.js';

import { bindRemoteConfigToLibsignalNet } from '../LibsignalNetRemoteConfig.preload.js';
import { updateRemoteConfig } from '../test-helpers/RemoteConfigStub.dom.js';

const prefixed = (config: Record<string, string>) =>
  Object.entries(config).map(([key, value]) => ({
    name: `desktop.libsignalNet.${key}`,
    value,
  }));

// What the server sent to a real device, and the same for beta versions.
const FOR_H2 = prefixed({
  useH2ForUnauthChat: 'true',
  'useH2ForUnauthChat.beta': 'true',
  'grpc.AccountsAnonymousLookupUsernameHash': 'true',
  'grpc.AccountsAnonymousLookupUsernameHash.beta': 'true',
  'grpc.MessagesAnonymousSendMultiRecipientMessage': 'true',
});

describe('LibsignalNetRemoteConfig', () => {
  const bind = () => {
    const received = new Array<Record<string, string>>();
    bindRemoteConfigToLibsignalNet(
      {
        setRemoteConfig: (config: ReadonlyMap<string, string>) => {
          received.push(Object.fromEntries(config));
        },
      } as unknown as Net,
      '8.5.0-alpha.1'
    );
    return received;
  };
  const settled = () =>
    new Promise(resolve => {
      setImmediate(resolve);
    });

  beforeEach(() => updateRemoteConfig([]));
  afterEach(() => updateRemoteConfig([]));

  it('does not pass on stored flags that need HTTP/2', async () => {
    await updateRemoteConfig([
      ...FOR_H2,
      ...prefixed({ chatRequestConnectionCheckTimeoutMillis: '5000' }),
    ]);
    assert.deepEqual(bind(), [
      { chatRequestConnectionCheckTimeoutMillis: '5000' },
    ]);
  });

  it('does not pass them on when they arrive later', async () => {
    const received = bind();
    await updateRemoteConfig(FOR_H2);
    await settled();
    await updateRemoteConfig([
      ...FOR_H2,
      ...prefixed({ disableNagleAlgorithm: 'true' }),
    ]);
    await settled();
    assert.deepEqual(received, [{}, {}, { disableNagleAlgorithm: 'true' }]);
  });
});
