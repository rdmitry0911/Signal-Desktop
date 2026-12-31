// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// The only way of a sandboxed plugin to the network: a Unix socket that opens
// tunnels (`CONNECT host:port`) to the addresses that the user has allowed. TLS
// ends in the plugin, so the host sees none of its data. The proxy resolves the
// names itself; the plugin has no DNS.

import { lookup } from 'node:dns/promises';
import { createServer } from 'node:http';
import { connect, isIP, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';

import {
  filterResolved,
  formatAddress,
  parseAddress,
  type NetworkAddress,
} from './PluginNetwork.node.ts';

const CONNECT_TIMEOUT_MS = 15_000;
const MAX_CONNECTIONS = 64;
const MAX_REPORTS = 100;

export type PluginProxy = Readonly<{ close: () => void }>;

function parseTarget(target: string | undefined): NetworkAddress {
  const [, host, port] = /^(.*):(\d{1,5})$/.exec(target ?? '') ?? [];
  return parseAddress(host, Number(port));
}

export async function resolve(host: string): Promise<Array<string>> {
  if (isIP(host)) {
    return [host];
  }
  const found = await lookup(host, { all: true, verbatim: true });
  return found.map(it => it.address);
}

export async function startPluginProxy({
  socketPath,
  getApproved,
  onRefused,
  resolveHost = resolve,
}: Readonly<{
  socketPath: string;
  /** Asked for every connection, so an answer of the user counts at once. */
  getApproved: () => ReadonlyArray<string>;
  /** Only the host and the port, and once for each: plugins try again. */
  onRefused: (address: string) => void;
  /** For the test. */
  resolveHost?: (host: string) => Promise<Array<string>>;
}>): Promise<PluginProxy> {
  const sockets = new Set<Duplex>();
  const reported = new Set<string>();
  const track = (socket: Duplex) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
  };

  const refuse = (client: Duplex, status: string) => {
    client.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\n\r\n`);
  };

  const open = async (target: string | undefined, client: Duplex) => {
    let address: NetworkAddress;
    try {
      address = parseTarget(target);
    } catch {
      refuse(client, '400 Bad Request');
      return;
    }
    const approved = getApproved();
    // First without a lookup: a name that is not allowed must not leave.
    const isKnown = approved.some(it =>
      it.endsWith(`/${formatAddress(address)}`)
    );
    let resolved: Array<string> = [];
    if (isKnown) {
      try {
        // Once: the connection below goes to exactly what is checked here.
        resolved = await resolveHost(address.host);
      } catch {
        refuse(client, '502 Bad Gateway');
        return;
      }
    }
    const allowed = filterResolved(address, resolved, approved);
    if (allowed.length === 0) {
      const text = formatAddress(address);
      if (!reported.has(text) && reported.size < MAX_REPORTS) {
        reported.add(text);
        onRefused(text);
      }
      refuse(client, '403 Forbidden');
      return;
    }
    if (client.destroyed) {
      return;
    }

    const upstream: Socket = connect({
      host: address.host,
      port: address.port,
      autoSelectFamily: true,
      // Exactly the addresses that were checked; no second lookup.
      lookup: (_host, _options, callback) =>
        callback(
          null,
          allowed.map(ip => ({ address: ip, family: isIP(ip) }))
        ),
    });
    track(upstream);
    const timer = setTimeout(() => upstream.destroy(), CONNECT_TIMEOUT_MS);
    let isOpen = false;
    upstream.once('connect', () => {
      clearTimeout(timer);
      isOpen = true;
      client.write('HTTP/1.1 200 Connection established\r\n\r\n');
      client.pipe(upstream).pipe(client);
    });
    upstream.once('close', () => {
      clearTimeout(timer);
      if (isOpen) {
        client.destroy();
      } else {
        refuse(client, '502 Bad Gateway');
      }
    });
    client.once('close', () => upstream.destroy());
  };

  const server = createServer((_request, response) => {
    response.writeHead(405).end();
  });
  server.maxConnections = MAX_CONNECTIONS;
  server.on('connect', (request, client, head) => {
    track(client);
    if (head.length > 0) {
      client.unshift(head);
    }
    open(request.url, client).catch(() => client.destroy());
  });
  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(socketPath, done);
  });
  server.on('error', () => undefined);
  return {
    close: () => {
      server.close();
      server.closeAllConnections();
      sockets.forEach(it => it.destroy());
    },
  };
}
