// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Asks the user whether a plugin may have the messages of the official Signal
// Desktop on this computer; see app/pluginHistoryHandlers.main.ts.

import { showConfirmationDialog } from '../util/showConfirmationDialog.dom.js';

export function askForHistory(
  pluginName: string,
  isForImport: boolean
): Promise<boolean> {
  const { i18n, OS } = window.SignalContext;
  const texts = [i18n('icu:PluginHistory__body', { plugin: pluginName })];
  if (!isForImport) {
    texts.push(i18n('icu:PluginHistory__signs'));
  }
  texts.push(i18n('icu:PluginHistory__continue'));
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
      resolve: () => resolve(true),
      reject: () => resolve(false),
    });
  });
}
