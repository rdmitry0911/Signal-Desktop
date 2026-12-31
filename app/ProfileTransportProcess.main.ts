// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Entry point of the utility process that receives for the profiles that are
// not open. See ProfileTransportHost.main.ts, which starts it.
//
// It is a process of its own because libsignal reports finished network requests
// to Node from its own threads. Electron ends Node before the main process
// exits, so with such a thread there the app would now and then crash while
// quitting. This process is killed instead.

import type { Net } from '@signalapp/libsignal-client';

import { type Environment, setEnvironment } from '../ts/environment.std.ts';
import {
  createLogger,
  setOnLogCallback,
  setPinoDestination,
} from '../ts/logging/log.std.ts';
import * as Errors from '../ts/types/errors.std.ts';
import { drop } from '../ts/util/drop.std.ts';
import { resolveLibsignalNet } from '../ts/util/resolveLibsignalNet.node.ts';
import type { ProfileAccount } from './ProfileDecryptor.main.ts';
import {
  ProfileTransport,
  type DrainOptions,
  type DrainResult,
  type WakeReason,
} from './ProfileTransport.main.ts';

export type TransportSettings = Readonly<{
  appPath: string;
  appVersion: string;
  cdn0Url: string;
  certificateAuthority: string;
  environment: Environment;
  isIpv6Disabled: boolean;
  isPackaged: boolean;
  isStaging: boolean;
  proxyUrl: string | undefined;
  serverUrl: string;
  trustRoots: ReadonlyArray<string>;
}>;

export type TransportCall =
  | Readonly<{ method: 'getAccount' | 'check' | 'close' }>
  | Readonly<{ method: 'drain'; options: DrainOptions }>;

export type TransportRequest = TransportCall &
  Readonly<{
    seq: number;
    profileId: string;
    userDataPath: string;
    databaseKey: string;
  }>;

export type TransportMessage =
  | Readonly<{
      type: 'response';
      seq: number;
      error?: string;
      result?: ProfileAccount | DrainResult;
    }>
  | Readonly<{ type: 'wake'; profileId: string; reason: WakeReason }>
  | Readonly<{
      type: 'log';
      level: number;
      line: string;
      prefix: string | undefined;
    }>;

const log = createLogger('ProfileTransportProcess');

function send(message: TransportMessage): void {
  process.parentPort.postMessage(message);
}

function createNet(settings: TransportSettings): Net.Net {
  const net = resolveLibsignalNet({
    url: settings.serverUrl,
    version: settings.appVersion,
    certificateAuthority: settings.certificateAuthority,
    isStaging: settings.isStaging,
  });
  net.setIpv6Enabled(!settings.isIpv6Disabled);
  if (settings.proxyUrl) {
    try {
      net.setProxyFromUrl(settings.proxyUrl);
    } catch (error) {
      // The window reports the same mistake.
      log.error('Failed to set proxy', Errors.toLogFormat(error));
      net.clearProxy();
    }
  }
  return net;
}

function start(settings: TransportSettings): void {
  setEnvironment(settings.environment, false);
  // The main process writes the log.
  setPinoDestination({ write: () => undefined }, value => value);
  setOnLogCallback((level, line, prefix) =>
    send({ type: 'log', level, line, prefix })
  );

  const net = createNet(settings);
  const transports = new Map<string, ProfileTransport>();

  async function run(
    request: TransportRequest
  ): Promise<ProfileAccount | DrainResult | undefined> {
    const { profileId, userDataPath, databaseKey } = request;
    let transport = transports.get(profileId);
    if (request.method === 'close') {
      transports.delete(profileId);
      await transport?.close();
      return undefined;
    }
    if (request.method === 'check') {
      await transport?.check();
      return undefined;
    }
    if (!transport) {
      transport = new ProfileTransport(profileId, {
        appPath: settings.appPath,
        appVersion: settings.appVersion,
        cdn0Url: settings.cdn0Url,
        databaseKey,
        isPackaged: settings.isPackaged,
        net,
        onWake: reason => send({ type: 'wake', profileId, reason }),
        trustRoots: settings.trustRoots,
        userDataPath,
      });
      transports.set(profileId, transport);
    }
    return request.method === 'drain'
      ? transport.drain(request.options)
      : transport.getAccount();
  }

  process.parentPort.on('message', ({ data }) => {
    const request: TransportRequest = data;
    const { seq } = request;
    const answer = async () => {
      try {
        send({ type: 'response', seq, result: await run(request) });
      } catch (error) {
        send({ type: 'response', seq, error: error?.message ?? 'failed' });
      }
    };
    drop(answer());
  });
}

process.parentPort.once('message', ({ data }) => start(data));
