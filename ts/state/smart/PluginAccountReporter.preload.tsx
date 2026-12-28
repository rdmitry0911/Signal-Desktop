// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import lodash from 'lodash';
import { memo, useEffect } from 'react';
import { useSelector } from 'react-redux';

import { InstallScreenStep } from '../../types/InstallScreen.std.js';
import {
  LinkState,
  type PluginAccountStatus,
} from '../../types/PluginSurface.std.js';
import { drop } from '../../util/drop.std.js';
import { LoadingState } from '../../util/loadable.std.js';
import { AppViewType } from '../ducks/app.preload.js';
import { useInstallerActions } from '../ducks/installer.preload.js';
import type { StateType } from '../reducer.preload.js';
import { getMe } from '../selectors/conversations.dom.js';
import { getInstallerState } from '../selectors/installer.std.js';
import { getUserDeviceId, getUserNumber } from '../selectors/user.std.js';

function getAccountStatus(state: StateType): PluginAccountStatus | null {
  if (state.app.appView === AppViewType.Inbox) {
    const number = getUserNumber(state);
    const deviceId = getUserDeviceId(state);
    return number == null || deviceId == null
      ? null
      : {
          state: LinkState.Linked,
          number,
          deviceId,
          profileName: getMe(state).profileName ?? null,
        };
  }
  if (state.app.appView !== AppViewType.Installer) {
    return null;
  }
  const installer = getInstallerState(state);
  switch (installer.step) {
    case InstallScreenStep.QrCodeNotScanned: {
      const { loadingState, value, error } = installer.provisioningUrl;
      if (loadingState === LoadingState.Loaded) {
        return { state: LinkState.Ready, url: value };
      }
      return loadingState === LoadingState.LoadFailed
        ? { state: LinkState.Failed, error }
        : { state: LinkState.Waiting };
    }
    case InstallScreenStep.Error:
      return { state: LinkState.Failed, error: installer.error };
    case InstallScreenStep.LinkInProgress:
    case InstallScreenStep.BackupImport:
      return { state: LinkState.InProgress };
    default:
      return null;
  }
}

/**
 * Tells the main process which account is open and how linking goes. It is
 * passed on to plugins only; without one the main process ignores it.
 */
export const SmartPluginAccountReporter = memo(
  function SmartPluginAccountReporter() {
    const status = useSelector(getAccountStatus, lodash.isEqual);
    const { startInstaller } = useInstallerActions();
    useEffect(() => {
      if (status != null) {
        drop(window.IPC.plugins.reportAccount(status));
      }
    }, [status]);

    const hasFailed = status?.state === LinkState.Failed;
    useEffect(() => {
      // Starting it from any other state would interrupt a working account.
      return hasFailed
        ? window.IPC.plugins.onStartLinking(startInstaller)
        : undefined;
    }, [hasFailed, startInstaller]);
    return null;
  }
);
