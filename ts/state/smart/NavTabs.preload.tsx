// Copyright 2023 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { memo, useCallback } from 'react';
import type { ReactNode, JSX } from 'react';
import { useSelector } from 'react-redux';
import { NavTabs } from '../../components/NavTabs.dom.tsx';
import { getIntl } from '../selectors/user.std.ts';
import {
  getAllConversationsUnreadStats,
  getCallHistoryUnreadCount,
} from '../selectors/conversations.dom.ts';
import {
  getHasAnyFailedStorySends,
  getStoriesNotificationCount,
} from '../selectors/stories.preload.ts';
import {
  getStoriesEnabled,
  getUnreadCountBadgeType,
} from '../selectors/items.dom.ts';
import { getSelectedNavTab } from '../selectors/nav.std.ts';
import { useNavActions } from '../ducks/nav.std.ts';
import { getHasPendingUpdate } from '../selectors/updates.std.ts';

import type { Location } from '../../types/Nav.std.ts';
import { PluginSlot } from '../../types/PluginSurface.std.ts';
import {
  SmartPluginTab,
  usePluginSurfaces,
} from './PluginSurfaces.preload.tsx';

export type SmartNavTabsProps = Readonly<{
  navTabsCollapsed: boolean;
  onToggleNavTabsCollapse: (navTabsCollapsed: boolean) => void;
  renderCallsTab: () => ReactNode;
  renderChatsTab: () => ReactNode;
  renderStoriesTab: () => ReactNode;
  renderSettingsTab: () => ReactNode;
}>;

export const SmartNavTabs = memo(function SmartNavTabs({
  navTabsCollapsed,
  onToggleNavTabsCollapse,
  renderCallsTab,
  renderChatsTab,
  renderStoriesTab,
  renderSettingsTab,
}: SmartNavTabsProps): JSX.Element {
  const i18n = useSelector(getIntl);
  const selectedNavTab = useSelector(getSelectedNavTab);
  const unreadCountBadgeType = useSelector(getUnreadCountBadgeType);
  const storiesEnabled = useSelector(getStoriesEnabled);
  const unreadConversationsStats = useSelector(getAllConversationsUnreadStats);
  const unreadStoriesCount = useSelector(getStoriesNotificationCount);
  const unreadCallsCount = useSelector(getCallHistoryUnreadCount);
  const hasFailedStorySends = useSelector(getHasAnyFailedStorySends);
  const hasPendingUpdate = useSelector(getHasPendingUpdate);
  const pluginSurfaces = usePluginSurfaces(PluginSlot.NavigationTab);

  const { changeLocation } = useNavActions();

  const onChangeLocation = useCallback(
    (location: Location) => {
      // For some reason react-aria will call this more often than the tab
      // actually changing.
      if (location.tab !== selectedNavTab) {
        void changeLocation(location);
      }
    },
    [changeLocation, selectedNavTab]
  );

  const renderPluginTab = useCallback(
    () => <SmartPluginTab surfaces={pluginSurfaces} />,
    [pluginSurfaces]
  );

  return (
    <NavTabs
      pluginUnreadCount={pluginSurfaces.reduce(
        (sum, { unreadCount }) => sum + unreadCount,
        0
      )}
      pluginTabLabel={
        pluginSurfaces.length > 0
          ? pluginSurfaces.map(({ title }) => title).join(', ')
          : null
      }
      renderPluginTab={renderPluginTab}
      unreadCountBadgeType={unreadCountBadgeType}
      hasFailedStorySends={hasFailedStorySends}
      hasPendingUpdate={hasPendingUpdate}
      i18n={i18n}
      navTabsCollapsed={navTabsCollapsed}
      onChangeLocation={onChangeLocation}
      onToggleNavTabsCollapse={onToggleNavTabsCollapse}
      renderCallsTab={renderCallsTab}
      renderChatsTab={renderChatsTab}
      renderStoriesTab={renderStoriesTab}
      renderSettingsTab={renderSettingsTab}
      selectedNavTab={selectedNavTab}
      storiesEnabled={storiesEnabled}
      unreadCallsCount={unreadCallsCount}
      unreadConversationsStats={unreadConversationsStats}
      unreadStoriesCount={unreadStoriesCount}
    />
  );
});
