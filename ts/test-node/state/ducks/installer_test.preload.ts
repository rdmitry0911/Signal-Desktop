// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { assert } from 'chai';
import * as sinon from 'sinon';

import { actions, reducer } from '../../../state/ducks/installer.preload.ts';
import type {
  InstallerActionType,
  InstallerStateType,
} from '../../../state/ducks/installer.preload.ts';
import {
  EventKind,
  Provisioner,
} from '../../../textsecure/Provisioner.preload.ts';
import type { EventType } from '../../../textsecure/Provisioner.preload.ts';
import { accountManager } from '../../../textsecure/AccountManager.preload.ts';
import { backupsService } from '../../../services/backups/index.preload.ts';
import {
  InstallScreenBackupStep,
  InstallScreenError,
  InstallScreenStep,
} from '../../../types/InstallScreen.std.ts';
import { HTTPError } from '../../../types/HTTPError.std.ts';
import { explodePromise } from '../../../util/explodePromise.std.ts';
import { LoadingState } from '../../../util/loadable.std.ts';
import { getEmptyState as getEmptyNavState } from '../../../state/ducks/nav.std.ts';

const NAV = getEmptyNavState();

describe('installer duck', () => {
  let sandbox: sinon.SinonSandbox;
  let installer: InstallerStateType;
  let steps: Array<InstallScreenStep>;
  let onEvent: (event: EventType) => void;
  let subscribed: number;

  const dispatch = (action: unknown): unknown => {
    if (typeof action === 'function') {
      return action(dispatch, () => ({ installer, nav: NAV }));
    }
    installer = reducer(installer, action as InstallerActionType);
    steps.push(installer.step);
    return action;
  };
  const settled = () =>
    new Promise(resolve => {
      setImmediate(resolve);
    });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    installer = reducer(undefined, { type: 'none' } as never);
    steps = [];
    subscribed = 0;
    window.IPC = {
      ...window.IPC,
      addSetupMenuItems: sandbox.stub(),
      removeSetupMenuItems: sandbox.stub(),
    };
    sandbox.stub(Provisioner, 'prepareLinkData').returns({} as never);
    sandbox.stub(Provisioner.prototype, 'subscribe').callsFake(callback => {
      subscribed += 1;
      onEvent = callback;
      return async () => undefined;
    });
  });
  afterEach(() => sandbox.restore());

  const scan = async (isLinkAndSync: boolean) => {
    onEvent({ kind: EventKind.URL, url: 'sgnl://linkdevice' });
    onEvent({
      kind: EventKind.Envelope,
      envelope: {} as never,
      isLinkAndSync,
    });
    await settled();
  };

  const itOffersNewCode = (isLinkAndSync: boolean) => {
    const step = isLinkAndSync
      ? InstallScreenStep.BackupImport
      : InstallScreenStep.LinkInProgress;

    it(`shows an error and then a new QR code when linking fails in ${step}`, async () => {
      sandbox
        .stub(accountManager, 'registerAsLinkedDevice')
        .rejects(new HTTPError('no connection', { code: -1, headers: {} }));
      await dispatch(actions.startInstaller());
      await scan(isLinkAndSync);

      assert.deepEqual(installer, {
        step: InstallScreenStep.Error,
        error: InstallScreenError.LinkFailed,
      });
      assert.include(steps, step);

      // The button on that screen.
      await dispatch(actions.startInstaller());
      assert.strictEqual(subscribed, 2);
      onEvent({ kind: EventKind.URL, url: 'sgnl://linkdevice?again' });
      assert(installer.step === InstallScreenStep.QrCodeNotScanned);
      assert.deepEqual(installer.provisioningUrl, {
        loadingState: LoadingState.Loaded,
        value: 'sgnl://linkdevice?again',
      });
    });
  };
  itOffersNewCode(false);
  itOffersNewCode(true);

  it('shows the import of a backup on this device, and goes back if there is none', async () => {
    sandbox.stub(backupsService, 'isLocalBackupStaged').returns(true);
    const linked = explodePromise<never>();
    sandbox
      .stub(accountManager, 'registerAsLinkedDevice')
      .returns(linked.promise);
    await dispatch(actions.startInstaller());
    await scan(false);
    assert.deepEqual(installer, {
      step: InstallScreenStep.BackupImport,
      backupStep: InstallScreenBackupStep.Local,
      currentBytes: 0,
      totalBytes: 0,
    });
    assert.notInclude(steps, InstallScreenStep.LinkInProgress);

    await dispatch(actions.handleMissingBackup());
    assert.deepEqual(installer, { step: InstallScreenStep.LinkInProgress });
    linked.resolve(undefined as never);
  });
});
