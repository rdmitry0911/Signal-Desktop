// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { assert } from 'chai';

import { GrantStore } from '../../../app/GrantStore.main.js';
import { startGrantRenewal } from '../../../app/PluginLifecycle.main.js';

describe('PluginLifecycle', () => {
  it('lets a plugin sign only if it may export', () => {
    const grants = new GrantStore(Buffer.alloc(32, 1));
    const getTokens = (capabilities: ReadonlyArray<string>) => {
      const renewal = startGrantRenewal({
        grants,
        pluginId: 'test',
        capabilities,
        send: () => undefined,
      });
      renewal.stop();
      return renewal.tokens;
    };
    const sign = 'signal/signBackupStatement';
    const tokens = getTokens(['signal/exportLocalBackup']);
    assert.hasAllKeys(tokens, ['signal/exportLocalBackup', sign]);
    assert.isTrue(grants.validate(tokens[sign], 'test', sign).ok);
    assert.hasAllKeys(getTokens(['signal/openDesktopHistory']), [
      'signal/openDesktopHistory',
      sign,
    ]);
    assert.hasAllKeys(getTokens(['signal/importLocalBackup']), [
      'signal/importLocalBackup',
    ]);
  });
});
