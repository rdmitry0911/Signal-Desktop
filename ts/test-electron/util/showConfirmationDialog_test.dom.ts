// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { assert } from 'chai';

import { showConfirmationDialog } from '../../util/showConfirmationDialog.dom.tsx';
import { sleep } from '../../util/sleep.std.ts';

describe('showConfirmationDialog', () => {
  const getButton = (text: string) =>
    [...document.querySelectorAll('button')].find(
      button => button.textContent === text
    );

  const waitFor = async (isDone: () => boolean) => {
    while (!isDone()) {
      // eslint-disable-next-line no-await-in-loop
      await sleep(10);
    }
  };

  const show = (okText: string) =>
    new Promise<string>((resolve, reject) => {
      showConfirmationDialog({
        title: 'Question',
        description: 'Why it is asked',
        okText,
        resolve: () => resolve(okText),
        reject,
      });
    });

  // The first dialog closes with an animation, and says at its end that it is closed.
  // Meanwhile the next question may be there, and must stay.
  for (const delay of [0, 80, 100, 120]) {
    it(`keeps a dialog that opens ${delay} ms after the last answer`, async () => {
      const first = show('First');
      await waitFor(() => getButton('First') != null);
      await sleep(300);
      getButton('First')?.click();
      assert.strictEqual(await first, 'First');
      await sleep(delay);

      const second = show('Second');
      await waitFor(() => getButton('Second') != null);
      await sleep(700);
      assert.isDefined(getButton('Second'));
      getButton('Second')?.click();
      assert.strictEqual(await second, 'Second');
      await waitFor(() => getButton('Second') == null);
    });
  }
});
