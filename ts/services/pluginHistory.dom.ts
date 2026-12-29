// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Asks the user whether a plugin may have the messages of the official Signal
// Desktop on this computer; see app/pluginHistoryHandlers.main.ts.

import type {
  PluginWindowRequest,
  PluginWindowResult,
} from '../types/PluginSurface.std.js';
import { showConfirmationDialog } from '../util/showConfirmationDialog.dom.js';

type PluginHistoryRequest = Extract<PluginWindowRequest, { type: 'history' }>;

export function handlePluginHistoryRequest({
  pluginName,
}: PluginHistoryRequest): Promise<PluginWindowResult> {
  const { i18n, OS } = window.SignalContext;
  const texts = [i18n('icu:PluginHistory__body', { plugin: pluginName })];
  if (OS.platform === 'darwin') {
    texts.push(i18n('icu:PluginHistory__keychain'));
  }
  return new Promise(resolve => {
    showConfirmationDialog({
      dialogName: 'PluginHistory.allow',
      title: i18n('icu:PluginHistory__title', { plugin: pluginName }),
      description: texts.join(' '),
      okText: i18n('icu:PluginHistory__confirm'),
      noMouseClose: true,
      onTopOfEverything: true,
      resolve: () => resolve({ ok: true, value: {} }),
      reject: () => resolve({ ok: false, error: 'not allowed' }),
    });
  });
}
