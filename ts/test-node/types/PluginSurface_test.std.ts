// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { assert } from 'chai';

import { isErrorText, parsePluginUi } from '../../types/PluginSurface.std.ts';

describe('parsePluginUi', () => {
  const text = { type: 'text', value: '<b>hi</b>' };

  it('keeps known components and drops unknown fields', () => {
    const button = {
      type: 'button',
      title: 'Go',
      action: { type: 'plugin_call', method: 'go', params: { id: 'a', n: 1 } },
    };
    const bar = { type: 'indicator', color: 'gray', label: 'a', progress: 40 };
    const children = [text, button, bar, { type: 'divider' }];
    assert.deepEqual(
      parsePluginUi({
        title: 'Title',
        root: {
          type: 'vstack',
          onclick: 'evil()',
          children: [{ ...text, html: '<script>' }, ...children.slice(1)],
        },
      }),
      { title: 'Title', root: { type: 'vstack', children } } as never
    );
  });

  it('rejects everything else', () => {
    const action = { type: 'plugin_call', method: 'go' };
    for (const root of [
      undefined,
      null,
      'text',
      { type: 'html', value: '<b>' },
      { type: 'image', src: 'https://example.org/x.png' },
      { type: 'text', value: { toString: 'x' } },
      { type: 'text', value: 'x'.repeat(5000) },
      { type: 'indicator', color: 'red; background: url(x)' },
      { type: 'indicator', color: 'gray', progress: 101 },
      { type: 'indicator', color: 'gray', progress: '50%' },
      { type: 'grid', columns: 1e9, children: [] },
      { type: 'button', title: 'x', action: { type: 'open_url', url: 'x' } },
      { type: 'button', title: 'x', action: { ...action, method: 'a/b' } },
      { type: 'button', title: 'x', action: { ...action, params: { a: {} } } },
      { type: 'vstack', children: Array(6000).fill(text) },
    ]) {
      assert.isNull(
        parsePluginUi({ root }),
        JSON.stringify(root)?.slice(0, 80)
      );
    }
  });

  it('rejects deep nesting without overflowing the stack', () => {
    let root: object = text;
    for (let i = 0; i < 100_000; i += 1) {
      root = { type: 'vstack', children: [root] };
    }
    assert.isNull(parsePluginUi({ root }));
  });

  it('keeps the color of a text, and ignores one that is not valid', () => {
    const parse = (color: unknown) =>
      parsePluginUi({ root: { ...text, color } })?.root;
    assert.deepEqual(parse('#C62828'), { ...text, color: '#C62828' } as never);
    for (const color of [1, {}, 'x'.repeat(33)]) {
      assert.deepEqual(parse(color), { ...text, color: undefined } as never);
    }
  });

  it('takes a red text for an error', () => {
    for (const color of ['red', '#C62828', '#ff0000']) {
      assert.isTrue(isErrorText(color), color);
    }
    for (const color of [
      undefined,
      '',
      'gray',
      '#808080',
      '#ffa500',
      '#200000',
      '#C62828; x',
    ]) {
      assert.isFalse(isErrorText(color), color);
    }
  });
});
