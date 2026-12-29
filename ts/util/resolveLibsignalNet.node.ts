// Copyright 2025 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { Net } from '@signalapp/libsignal-client';

import { createLogger } from '../logging/log.std.js';
import { getUserAgent } from './getUserAgent.node.js';
import { pemToDer } from './pemToDer.std.js';

const log = createLogger('resolveLibsignalNet');

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

// Libsignal has internally configured values for domain names
// (and other connectivity params) of the services.
export function resolveLibsignalNet({
  url,
  version,
  certificateAuthority,
  isStaging,
}: Readonly<{
  url: string;
  version: string;
  certificateAuthority?: string;
  isStaging: boolean;
}>): Net.Net {
  const userAgent = getUserAgent(version);
  log.info(`libsignal net url: ${url}`);
  if (isStaging) {
    log.info('libsignal net environment resolved to staging');
    return new Net.Net({
      env: Net.Environment.Staging,
      userAgent,
    });
  }

  const { hostname, port } = new URL(url);
  if (LOOPBACK_HOSTS.includes(hostname) && certificateAuthority !== undefined) {
    const DISCARD_PORT = 9; // Reserved by RFC 863.
    log.info('libsignal net environment resolved to mock');
    return new Net.Net({
      localTestServer: true,
      userAgent,
      TESTING_localServer_chatPort: parseInt(port, 10),
      TESTING_localServer_cdsiPort: DISCARD_PORT,
      TESTING_localServer_svr2Port: DISCARD_PORT,
      TESTING_localServer_svrBPort: DISCARD_PORT,
      TESTING_localServer_rootCertificateDer: pemToDer(certificateAuthority),
    });
  }

  log.info('libsignal net environment resolved to prod');
  return new Net.Net({
    env: Net.Environment.Production,
    userAgent,
  });
}
