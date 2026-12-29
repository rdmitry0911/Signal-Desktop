// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// `signal/requestNetworkAccess`: a plugin asks for an address that the user has
// entered in it, such as the server of their company. The user decides about
// exactly this host and port.

import {
  PluginNetworkScope,
  type PluginWindowRequest,
  type PluginWindowResult,
} from '../ts/types/PluginSurface.std.js';
import type { PluginDialogs } from './PluginDialogs.main.js';
import {
  filterResolved,
  formatAddress,
  getScope,
  getStatedScope,
  parseAddress,
  type NetworkAddress,
} from './PluginNetwork.node.js';
import { resolve } from './PluginProxy.node.js';
import type { PluginRegistry } from './PluginRegistry.node.js';
import {
  ERR_INTERNAL,
  ERR_INVALID_PARAMS,
  RpcError,
  type SignalHandlerMap,
} from './SPPDispatcher.main.js';

const MAX_REASON_LENGTH = 200;

export function createNetworkHandlers({
  registry,
  dialogs,
  askWindow,
  resolveHost = resolve,
}: Readonly<{
  registry: Pick<
    PluginRegistry,
    'allowNetwork' | 'getApprovedNetwork' | 'getName'
  >;
  dialogs: PluginDialogs;
  askWindow: (request: PluginWindowRequest) => Promise<PluginWindowResult>;
  resolveHost?: (host: string) => Promise<Array<string>>;
}>): SignalHandlerMap {
  return {
    'signal/requestNetworkAccess': async (pluginId, params) => {
      const { host, port, reason } = params as Record<string, unknown>;
      let address: NetworkAddress;
      try {
        address = parseAddress(host, port);
      } catch {
        throw new RpcError(ERR_INVALID_PARAMS, 'host, port: not an address');
      }
      let resolved: Array<string>;
      try {
        resolved = await resolveHost(address.host);
      } catch {
        throw new RpcError(ERR_INTERNAL, 'the address was not found');
      }
      const isAllowed = () =>
        filterResolved(address, resolved, registry.getApprovedNetwork(pluginId))
          .length > 0;
      if (isAllowed()) {
        return { allowed: true };
      }

      let scope = getStatedScope(address.host);
      if (scope === PluginNetworkScope.Internet) {
        const scopes = resolved.map(getScope);
        if (scopes.includes(PluginNetworkScope.Local)) {
          scope = PluginNetworkScope.Local;
        } else if (!scopes.includes(PluginNetworkScope.Internet)) {
          // Never by a name: whoever owns it could lead anywhere.
          throw new RpcError(
            ERR_INTERNAL,
            'this name leads to your own computer; enter its address instead'
          );
        }
      }
      const answer = await dialogs.open(pluginId, () =>
        askWindow({
          type: 'network',
          address: formatAddress(address),
          scope,
          reason:
            typeof reason === 'string'
              ? reason
                  .replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ')
                  .slice(0, MAX_REASON_LENGTH)
              : null,
          pluginName: registry.getName(pluginId),
        })
      );
      if (!answer.ok) {
        return { allowed: false };
      }
      registry.allowNetwork(pluginId, address, scope);
      return { allowed: isAllowed() };
    },
  };
}
