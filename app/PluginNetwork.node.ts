// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Network addresses that the user allows to a plugin: exact host and port. They
// are stored like capabilities, as `network/<scope>/<host>:<port>`.

import { BlockList, isIP, isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';

import { PluginNetworkScope } from '../ts/types/PluginSurface.std.ts';

export type NetworkAddress = Readonly<{ host: string; port: number }>;

const PREFIX = 'network/';

function createList(...subnets: Array<[string, number]>): BlockList {
  const list = new BlockList();
  for (const [address, bits] of subnets) {
    list.addSubnet(address, bits, isIPv4(address) ? 'ipv4' : 'ipv6');
  }
  return list;
}

// IPv4 rules also match `::ffff:a.b.c.d`.
const LOOPBACK = createList(
  ['0.0.0.0', 8],
  ['127.0.0.0', 8],
  ['::', 128],
  ['::1', 128]
);
const LINK_LOCAL = createList(['169.254.0.0', 16], ['fe80::', 10]);
const PRIVATE = createList(
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['fc00::', 7]
);

function includes(list: BlockList, ip: string): boolean {
  return list.check(ip, isIPv4(ip) ? 'ipv4' : 'ipv6');
}

/** Throws unless it is one host name or IP address and a port. */
export function parseAddress(host: unknown, port: unknown): NetworkAddress {
  if (typeof host !== 'string' || typeof port !== 'number') {
    throw new Error('not a network address');
  }
  const name = host.toLowerCase().replace(/^\[(.*)\]$/, '$1');
  if (
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    // No zone (`fe80::1%eth0`), no user name, no path.
    (!isIP(name) && !/^(?=.{1,253}$)[a-z0-9_-]+(\.[a-z0-9_-]+)*$/.test(name)) ||
    name.includes('%')
  ) {
    throw new Error('not a network address');
  }
  return { host: name, port };
}

export function formatAddress({ host, port }: NetworkAddress): string {
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
}

/** Where an IP address leads. This computer has more than the loopback. */
export function getScope(ip: string): PluginNetworkScope {
  const own = Object.values(networkInterfaces()).flatMap(
    list => list?.map(it => it.address.split('%')[0]) ?? []
  );
  if (includes(LOOPBACK, ip) || own.includes(ip)) {
    return PluginNetworkScope.Computer;
  }
  if (includes(LINK_LOCAL, ip)) {
    return PluginNetworkScope.Link;
  }
  return includes(PRIVATE, ip)
    ? PluginNetworkScope.Local
    : PluginNetworkScope.Internet;
}

/** The scope that the text itself tells, before any name is resolved. */
export function getStatedScope(host: string): PluginNetworkScope {
  if (host === 'localhost') {
    return PluginNetworkScope.Computer;
  }
  return isIP(host) ? getScope(host) : PluginNetworkScope.Internet;
}

export function toCapability(
  address: NetworkAddress,
  scope: PluginNetworkScope
): string {
  return `${PREFIX}${scope}/${formatAddress(address)}`;
}

export function isNetworkCapability(name: string): boolean {
  return name.startsWith(PREFIX);
}

export function parseCapability(
  name: string
): Readonly<{ scope: PluginNetworkScope; address: string }> | null {
  const [, scope, address] = /^network\/([a-z]+)\/([^/]+)$/.exec(name) ?? [];
  const known = Object.values(PluginNetworkScope).find(it => it === scope);
  return known && address ? { scope: known, address } : null;
}

/**
 * The addresses to which a connection may go. A name never leads to this
 * computer or to the link, and into the local network only if the user was told
 * so. Only `localhost` and an address that the user has seen as such may.
 */
export function filterResolved(
  { host, port }: NetworkAddress,
  resolved: ReadonlyArray<string>,
  approved: ReadonlyArray<string>
): Array<string> {
  const has = (scope: PluginNetworkScope) =>
    approved.includes(toCapability({ host, port }, scope));
  if (isIP(host)) {
    // Its scope may have changed: a laptop gets other addresses.
    return Object.values(PluginNetworkScope).some(has) ? [host] : [];
  }
  return resolved.filter(ip => {
    const scope = getScope(ip);
    switch (scope) {
      case PluginNetworkScope.Internet:
        return has(scope) || has(PluginNetworkScope.Local);
      case PluginNetworkScope.Local:
        return has(scope);
      default:
        return (
          host === 'localhost' &&
          includes(LOOPBACK, ip) &&
          has(PluginNetworkScope.Computer)
        );
    }
  });
}
