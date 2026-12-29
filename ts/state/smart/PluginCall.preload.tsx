// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import React, { memo, useState, useSyncExternalStore } from 'react';
import { useSelector } from 'react-redux';

import { AxoButton } from '../../axo/AxoButton.dom.js';
import { tw } from '../../axo/tw.dom.js';
import { pluginCalls } from '../../services/pluginCalls.preload.js';
import {
  PluginSlot,
  type PluginCallInfo,
} from '../../types/PluginSurface.std.js';
import { getActiveCallState } from '../selectors/calling.std.js';
import { getIntl } from '../selectors/user.std.js';
import {
  SmartPluginPanels,
  usePluginSurfaces,
} from './PluginSurfaces.preload.js';

function usePluginCall(
  conversationId: string | undefined
): PluginCallInfo | undefined {
  const calls = useSyncExternalStore(
    pluginCalls.subscribe,
    pluginCalls.getCalls
  );
  return conversationId == null ? undefined : calls.get(conversationId);
}

/**
 * What a plugin says about the other side. It always names the plugin and never
 * replaces the name of the contact, so a plugin cannot pretend to be somebody.
 */
export const SmartPluginCallInfo = memo(function SmartPluginCallInfo({
  conversationId,
}: {
  conversationId: string;
}) {
  const i18n = useSelector(getIntl);
  const info = usePluginCall(conversationId);
  const details = [info?.name, info?.number, info?.subtitle]
    .filter(Boolean)
    .join(' · ');
  if (info == null || details === '') {
    return null;
  }
  return (
    <div
      dir="auto"
      data-testid="PluginCallInfo"
      className={tw('truncate type-body-medium text-label-primary-on-color')}
    >
      {i18n('icu:PluginCall__from', { plugin: info.pluginName, details })}
    </div>
  );
});

/** The controls of the plugin that takes part in the active call. */
export const SmartPluginCallPanel = memo(function SmartPluginCallPanel() {
  const activeCall = useSelector(getActiveCallState);
  const conversationId = activeCall?.conversationId;
  const info = usePluginCall(conversationId);
  const surfaces = usePluginSurfaces(PluginSlot.CallScreenControls);
  const [isOpen, setIsOpen] = useState(true);
  // In the small window of the call Signal hides its controls, too. The panel would
  // cover the navigation of the app there.
  const isSmall = activeCall?.pip === true;
  if (conversationId == null || info == null || isSmall) {
    return null;
  }
  const own = surfaces.filter(({ pluginId }) => pluginId === info.pluginId);
  return (
    <div
      data-testid="PluginCallPanel"
      // Above the call screen.
      className={`dark-theme ${tw('fixed start-4 top-14 z-[105] flex max-h-3/4 max-w-90 flex-col items-start gap-2')}`}
    >
      <SmartPluginCallInfo conversationId={conversationId} />
      {own.length > 0 && (
        <>
          <AxoButton.Root
            variant="secondary"
            size="md"
            aria-expanded={isOpen}
            onClick={() => setIsOpen(value => !value)}
          >
            {info.pluginName}
          </AxoButton.Root>
          {isOpen && (
            <div
              className={tw(
                'overflow-y-auto rounded-2xl border border-border-primary bg-background-primary'
              )}
            >
              <SmartPluginPanels surfaces={own} />
            </div>
          )}
        </>
      )}
    </div>
  );
});
