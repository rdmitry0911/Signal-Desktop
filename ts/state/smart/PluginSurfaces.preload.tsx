// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { memo, useCallback, useEffect, useState, type JSX } from 'react';
import { useSelector } from 'react-redux';

import { AxoButton } from '@signalapp/axo/AxoButton';
import { AxoIconButton } from '@signalapp/axo/AxoIconButton';
import { tw } from '@signalapp/axo/tw';
import { NavTabsToggle } from '../../components/NavTabs.dom.tsx';
import { PluginPanel } from '../../components/PluginPanel.dom.tsx';
import {
  PluginSlot,
  type PluginSurface,
  type PluginUiParams,
} from '../../types/PluginSurface.std.ts';
import { drop } from '../../util/drop.std.ts';
import { useItemsActions } from '../ducks/items.preload.ts';
import { getNavTabsCollapsed } from '../selectors/items.dom.ts';
import { getIntl } from '../selectors/user.std.ts';
import { showPlugins, usePluginPackages } from './PluginConsent.dom.tsx';

/** Surfaces of the running plugins for one slot; empty without plugins. */
export function usePluginSurfaces(
  slot: PluginSlot
): ReadonlyArray<PluginSurface> {
  const [surfaces, setSurfaces] = useState<ReadonlyArray<PluginSurface>>([]);
  useEffect(() => {
    let isActive = true;
    const load = async () => {
      const all = await window.IPC.plugins.getSurfaces();
      if (isActive) {
        setSurfaces(all.filter(surface => surface.slot === slot));
      }
    };
    drop(load());
    const unsubscribe = window.IPC.plugins.onChanged(() => drop(load()));
    return () => {
      isActive = false;
      unsubscribe();
    };
  }, [slot]);
  return surfaces;
}

const SmartPluginPanel = memo(function SmartPluginPanel({
  pluginId,
  slot,
}: {
  pluginId: string;
  slot: PluginSlot;
}) {
  const i18n = useSelector(getIntl);
  const render = useCallback(
    () => window.IPC.plugins.render({ pluginId, slot }),
    [pluginId, slot]
  );
  const runAction = useCallback(
    (method: string, params: PluginUiParams) =>
      window.IPC.plugins.runAction({ pluginId, slot, method, params }),
    [pluginId, slot]
  );
  return (
    <PluginPanel
      i18n={i18n}
      render={render}
      runAction={runAction}
      onChanged={window.IPC.plugins.onChanged}
    />
  );
});

export function SmartPluginPanels({
  surfaces,
}: {
  surfaces: ReadonlyArray<PluginSurface>;
}): JSX.Element {
  return (
    <>
      {surfaces.map(({ pluginId, slot }) => (
        <SmartPluginPanel key={pluginId} pluginId={pluginId} slot={slot} />
      ))}
    </>
  );
}

export const SmartPluginTab = memo(function SmartPluginTab({
  surfaces,
}: {
  surfaces: ReadonlyArray<PluginSurface>;
}) {
  const i18n = useSelector(getIntl);
  const navTabsCollapsed = useSelector(getNavTabsCollapsed);
  const { toggleNavTabsCollapse } = useItemsActions();
  return (
    <div className={tw('flex w-full flex-col overflow-y-auto pt-8')}>
      {navTabsCollapsed && (
        <div className={tw('w-12 ps-4')}>
          <NavTabsToggle
            i18n={i18n}
            hasFailedStorySends={false}
            hasPendingUpdate={false}
            navTabsCollapsed={navTabsCollapsed}
            otherTabsUnreadCount={0}
            onToggleNavTabsCollapse={toggleNavTabsCollapse}
          />
        </div>
      )}
      <SmartPluginPanels surfaces={surfaces} />
    </div>
  );
});

/**
 * Keeps plugins reachable while this app is not linked and there are no tabs and
 * no settings, for example to leave a profile that was opened by mistake.
 */
export const SmartPluginLauncher = memo(function SmartPluginLauncher() {
  const i18n = useSelector(getIntl);
  const packages = usePluginPackages();
  const tabs = usePluginSurfaces(PluginSlot.NavigationTab);
  const settings = usePluginSurfaces(PluginSlot.SettingsPage);
  // The settings only of plugins that have no tab, one button for each plugin.
  const surfaces = [
    ...tabs,
    ...settings.filter(
      ({ pluginId }) => !tabs.some(tab => tab.pluginId === pluginId)
    ),
  ];
  const [openId, setOpenId] = useState<string | null>(null);
  if (packages.length === 0) {
    return null;
  }
  const open = surfaces.find(({ pluginId }) => pluginId === openId);
  return (
    <div
      className={tw(
        'fixed inset-s-6 bottom-6 z-10 flex max-h-3/4 max-w-160 flex-col items-start gap-2'
      )}
    >
      {open && (
        <div
          key={openId}
          className={tw(
            'flex min-h-0 min-w-100 flex-col rounded-2xl border border-primary bg-surface-primary'
          )}
        >
          <div
            className={tw(
              'flex shrink-0 items-center justify-between gap-4 border-b border-secondary py-3 ps-6 pe-3'
            )}
          >
            <span
              dir="auto"
              className={tw('truncate type-title-small text-primary')}
            >
              {open.title}
            </span>
            <AxoIconButton.Root
              variant="strong-secondary"
              size="md"
              symbol="x"
              label={i18n('icu:close')}
              onClick={() => setOpenId(null)}
            />
          </div>
          <div className={tw('overflow-y-auto')}>
            <SmartPluginPanels surfaces={[open]} />
          </div>
        </div>
      )}
      <div className={tw('flex gap-2')}>
        {surfaces.map(({ pluginId, title }) => (
          <AxoButton.Root
            key={pluginId}
            variant="strong-secondary"
            size="md"
            onClick={() => setOpenId(id => (id === pluginId ? null : pluginId))}
          >
            {title}
          </AxoButton.Root>
        ))}
        <AxoButton.Root
          variant="implied-secondary"
          size="md"
          onClick={showPlugins}
        >
          {i18n('icu:PluginConsent__title')}
        </AxoButton.Root>
      </div>
    </div>
  );
});
