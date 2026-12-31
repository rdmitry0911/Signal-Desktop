// Copyright 2021 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import type { ReactElement } from 'react';
import { tw } from '@signalapp/axo/tw';

/** The logo of this app: Rinq is not Signal, and must not look like it. */
export function InstallScreenSignalLogo(): ReactElement {
  return (
    <div
      className={tw(
        'absolute inset-s-8 top-[calc(35px+var(--title-bar-drag-area-height))]'
      )}
    >
      <div className="InstallScreenLogo" />
    </div>
  );
}
