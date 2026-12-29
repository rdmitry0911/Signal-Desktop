// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import React, {
  memo,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useSelector } from 'react-redux';

import { PluginConsentDialog } from '../../components/PluginConsentDialog.dom.js';
import {
  PluginConsentState,
  type PluginPackageInfo,
} from '../../types/PluginSurface.std.js';
import { drop } from '../../util/drop.std.js';
import { getIntl } from '../selectors/user.std.js';

type OpenState = 'closed' | 'list' | 'asking';

// The dialog also works before there is an account, so it is not in the store.
let openState: OpenState = 'closed';
const listeners = new Set<() => void>();
function setOpenState(next: OpenState): void {
  openState = next;
  listeners.forEach(listener => listener());
}
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function showPlugins(): void {
  setOpenState('list');
}

/** All plugin packages, also those that do not run; empty without plugins. */
export function usePluginPackages(): ReadonlyArray<PluginPackageInfo> {
  const [packages, setPackages] = useState<ReadonlyArray<PluginPackageInfo>>(
    []
  );
  useEffect(() => {
    let isActive = true;
    const load = async () => {
      const next = await window.IPC.plugins.getPackages();
      if (isActive) {
        setPackages(next);
      }
    };
    drop(load());
    const unsubscribe = window.IPC.plugins.onChanged(() => drop(load()));
    return () => {
      isActive = false;
      unsubscribe();
    };
  }, []);
  return packages;
}

export const SmartPluginConsent = memo(function SmartPluginConsent() {
  const i18n = useSelector(getIntl);
  const packages = usePluginPackages();
  const state = useSyncExternalStore(subscribe, () => openState);

  // Once per start: the user installed something that does not run yet.
  const hasAskedRef = useRef(false);
  useEffect(() => {
    if (packages.length === 0 || hasAskedRef.current) {
      return;
    }
    hasAskedRef.current = true;
    if (
      packages.some(
        it =>
          it.state === 'blocked' ||
          it.state === PluginConsentState.Waiting ||
          (it.state === PluginConsentState.Allowed && it.sandboxProblem)
      )
    ) {
      setOpenState('asking');
    }
  }, [packages]);

  if (state === 'closed' || packages.length === 0) {
    return null;
  }
  return (
    <PluginConsentDialog
      i18n={i18n}
      packages={packages}
      isAsking={state === 'asking'}
      sendConsent={window.IPC.plugins.sendConsent}
      onClose={() => setOpenState('closed')}
    />
  );
});
