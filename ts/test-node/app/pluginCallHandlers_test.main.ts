// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { assert } from 'chai';

import { PluginCalls } from '../../../app/pluginCallHandlers.main.ts';
import type { JsonValue } from '../../../app/SPPDispatcher.main.ts';
import type { PluginWindowRequest } from '../../types/PluginSurface.std.ts';

const ACI = '11111111-1111-4111-8111-111111111111';
const CALL = {
  callId: '18446744073709551615',
  caller: ACI,
  hasVideo: false,
  opaqueData: 'e30=',
};

function setup(answers: Record<string, () => Promise<JsonValue>>) {
  const sent: Array<[string, string, JsonValue]> = [];
  const asked: Array<PluginWindowRequest> = [];
  const calls = new PluginCalls({
    getHost: () => ({
      getProviders: () =>
        Object.keys(answers).map(id => ({ pluginId: id, name: `Name ${id}` })),
      callPlugin: async (id, method, params) => {
        sent.push([id, method, params]);
        return method === 'plugin/onCallIncoming'
          ? (answers[id]?.() ?? null)
          : null;
      },
    }),
    askWindow: async request => {
      asked.push(request);
      return { ok: true, value: { call_id: '7' } };
    },
  });
  return { calls, sent, asked };
}

describe('PluginCalls', () => {
  it('gives the call to the first plugin that answers modify', async () => {
    const { calls, sent } = setup({
      a: async () => ({ action: 'pass' }),
      b: async () => ({
        action: 'modify',
        enriched_name: 'Alice\u202e\n Smith ',
        enriched_number: '',
      }),
      c: async () => ({ action: 'modify' }),
    });
    assert.deepEqual(await calls.announce(CALL), {
      pluginId: 'b',
      pluginName: 'Name b',
      name: 'Alice Smith',
      number: null,
      subtitle: null,
    });
    assert.deepEqual(
      sent.map(([id]) => id),
      ['a', 'b'],
      'a plugin with a lower priority must not learn of the call'
    );
  });

  it('tells a plugin that failed that the call is over for it', async () => {
    const { calls, sent } = setup({
      a: async () => Promise.reject(new Error('timed out')),
    });
    assert.isNull(await calls.announce(CALL));
    assert.deepEqual(sent.at(-1), [
      'a',
      'plugin/onCallStateChanged',
      { call_id: CALL.callId, state: 'ended', reason: 'timeout' },
    ]);
  });

  it('asks only the plugin of the contact about a call of the user', async () => {
    const answers = { a: 'abort', b: 'pass', c: 'broken' };
    const sent: Array<string> = [];
    const calls = new PluginCalls({
      getHost: () => ({
        getProviders: () =>
          Object.keys(answers).map(id => ({ pluginId: id, name: id })),
        callPlugin: async (id, method, params) => {
          sent.push(`${id} ${method} ${JSON.stringify(params)}`);
          if (id === 'c') {
            throw new Error('timed out');
          }
          return { action: id === 'a' ? 'abort' : 'pass' };
        },
      }),
      askWindow: async () => ({ ok: true, value: {} }),
    });
    const ask = async (pluginId: string) =>
      calls.takesOver({ pluginId, recipient: ACI });
    assert.isTrue(await ask('a'));
    assert.deepEqual(sent, [
      `a plugin/onCallOutgoing {"call_id":"","recipient":"${ACI}","has_video":false}`,
    ]);
    assert.isFalse(await ask('b'));
    assert.isFalse(await ask('c'), 'the call goes on without the plugin');
    assert.isFalse(await ask('gone'));
  });

  it('starts only audio calls to an account id', async () => {
    const { calls, asked } = setup({ a: async () => null });
    const start = calls.signalHandlers['signal/initiateCall'];
    assert.isDefined(start);
    const refused = async (pluginId: string, params: JsonValue) => {
      try {
        await start?.(pluginId, params);
      } catch (error) {
        return true;
      }
      return false;
    };
    const good = { recipient: ACI, has_video: false, display_name: 'Desk' };
    assert.isTrue(await refused('a', { ...good, recipient: '+15550001111' }));
    assert.isTrue(await refused('a', { ...good, has_video: true }));
    assert.isTrue(await refused('a', { ...good, opaque_data: 'not base64' }));
    assert.isTrue(await refused('unknown', good));
    assert.isEmpty(asked);
    assert.deepEqual(await start?.('a', good), { call_id: '7' });
    assert.strictEqual(asked.length, 1);
  });
});
