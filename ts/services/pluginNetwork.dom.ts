// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Asks the user whether a plugin may connect to an address; see
// app/pluginNetworkHandlers.main.ts.

import {
  PluginNetworkScope,
  type PluginWindowRequest,
  type PluginWindowResult,
} from '../types/PluginSurface.std.ts';
import { missingCaseError } from '../util/missingCaseError.std.ts';
import { showConfirmationDialog } from '../util/showConfirmationDialog.dom.tsx';

type PluginNetworkRequest = Extract<PluginWindowRequest, { type: 'network' }>;

export function handlePluginNetworkRequest({
  address,
  scope,
  reason,
  pluginName,
}: PluginNetworkRequest): Promise<PluginWindowResult> {
  const { i18n } = window.SignalContext;
  const texts: Array<string> = [];
  switch (scope) {
    case PluginNetworkScope.Internet:
      break;
    case PluginNetworkScope.Local:
    case PluginNetworkScope.Link:
      texts.push(i18n('icu:PluginNetwork__local'));
      break;
    case PluginNetworkScope.Computer:
      texts.push(i18n('icu:PluginNetwork__computer'));
      break;
    default:
      throw missingCaseError(scope);
  }
  texts.push(i18n('icu:PluginNetwork__body'));
  if (reason) {
    texts.push(i18n('icu:PluginNetwork__reason', { reason }));
  }
  return new Promise(resolve => {
    showConfirmationDialog({
      title: i18n('icu:PluginNetwork__title', { plugin: pluginName, address }),
      description: texts.join(' '),
      okText: i18n('icu:PluginNetwork__confirm'),
      resolve: () => resolve({ ok: true, value: {} }),
      reject: () => resolve({ ok: false, error: 'not allowed' }),
    });
  });
}
