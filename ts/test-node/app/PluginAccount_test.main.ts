// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { assert } from 'chai';

import { PluginAccount } from '../../../app/PluginAccount.main.js';
import { LinkState } from '../../types/PluginSurface.std.js';

const url = 'sgnl://linkdevice?uuid=1';

describe('PluginAccount', () => {
  let starts: number;
  let account: PluginAccount;

  beforeEach(() => {
    starts = 0;
    account = new PluginAccount({
      startLinking: () => {
        starts += 1;
      },
    });
  });

  async function getError(promise: Promise<unknown>): Promise<string> {
    try {
      await promise;
      return 'no error';
    } catch (error) {
      return error.message;
    }
  }

  it('waits for the address without starting linking', async () => {
    const result = account.link();
    account.update({ state: LinkState.Waiting });
    account.update({ state: LinkState.Ready, url });
    assert.strictEqual((await result).url, url);
    assert.strictEqual((await account.link()).url, url);
    assert.strictEqual(starts, 0);
  });

  it('starts once more after a failure', async () => {
    account.update({ state: LinkState.Failed, error: 'Timeout' });
    const failed = getError(account.link());
    account.update({ state: LinkState.Waiting });
    account.update({ state: LinkState.Failed, error: 'Timeout' });
    assert.strictEqual(await failed, 'linking failed');
    assert.strictEqual(starts, 1);

    const result = account.link();
    account.update({ state: LinkState.Ready, url });
    assert.strictEqual((await result).url, url);
    assert.strictEqual(starts, 2);
  });

  it('refuses to link a linked account', async () => {
    account.update({
      state: LinkState.Linked,
      number: '+15550100',
      deviceId: 2,
      profileName: null,
    });
    assert.strictEqual(await getError(account.link()), 'cannot link: linked');
    assert.strictEqual(starts, 0);
  });
});
