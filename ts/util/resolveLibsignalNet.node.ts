// Copyright 2025 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { Net } from '@signalapp/libsignal-client';

import { createLogger } from '../logging/log.std.ts';
import { strictAssert } from './assert.std.ts';
import { getUserAgent } from './getUserAgent.node.ts';
import { pemToDer } from './pemToDer.std.ts';

const log = createLogger('resolveLibsignalNet');

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
const PRODUCTION_ORIGIN = 'https://chat.signal.org';
const STAGING_ORIGIN = 'https://chat.staging.signal.org';

type ServerOptions = Readonly<{
  url: string;
  certificateAuthority?: string;
  isStaging: boolean;
}>;

/**
 * Libsignal has the addresses of Signal's servers built in and takes no other
 * address, except one on this computer. So with any other server in the
 * configuration it would send the users of that server to Signal. Throws then.
 */
export function getLibsignalServer({
  url,
  certificateAuthority,
  isStaging,
}: ServerOptions): 'production' | 'staging' | 'local' {
  const { hostname, origin } = new URL(url);
  if (LOOPBACK_HOSTS.includes(hostname) && certificateAuthority !== undefined) {
    return 'local';
  }
  if (origin === STAGING_ORIGIN) {
    return 'staging';
  }
  if (origin === PRODUCTION_ORIGIN) {
    return isStaging ? 'staging' : 'production';
  }
  throw new Error(
    `This app cannot use the server ${origin}: its network library knows only ` +
      "Signal's own servers and a server on this computer (localhost, with " +
      'certificateAuthority). It has not connected to any server.'
  );
}

export function resolveLibsignalNet({
  url,
  version,
  certificateAuthority,
  isStaging,
}: ServerOptions & Readonly<{ version: string }>): Net.Net {
  const userAgent = getUserAgent(version);
  log.info(`libsignal net url: ${url}`);
  const server = getLibsignalServer({ url, certificateAuthority, isStaging });
  log.info(`libsignal net environment resolved to ${server}`);

  if (server === 'local') {
    strictAssert(certificateAuthority, 'checked by getLibsignalServer');
    const DISCARD_PORT = 9; // Reserved by RFC 863.
    return new Net.Net({
      localTestServer: true,
      userAgent,
      TESTING_localServer_chatPort: parseInt(new URL(url).port, 10),
      TESTING_localServer_cdsiPort: DISCARD_PORT,
      TESTING_localServer_svr2Port: DISCARD_PORT,
      TESTING_localServer_svrBPort: DISCARD_PORT,
      TESTING_localServer_rootCertificateDer: pemToDer(certificateAuthority),
      TESTING_localServer_httpVersion: 2,
    });
  }

  return new Net.Net({
    env:
      server === 'staging'
        ? Net.Environment.Staging
        : Net.Environment.Production,
    userAgent,
  });
}
