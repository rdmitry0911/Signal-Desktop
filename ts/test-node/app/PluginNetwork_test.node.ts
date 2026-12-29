// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { assert } from 'chai';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  filterResolved,
  formatAddress,
  getScope,
  parseAddress,
  parseCapability,
  toCapability,
} from '../../../app/PluginNetwork.node.js';
import {
  startPluginProxy,
  type PluginProxy,
} from '../../../app/PluginProxy.node.js';
import { PluginNetworkScope } from '../../types/PluginSurface.std.js';

const { Computer, Internet, Link, Local } = PluginNetworkScope;

describe('PluginNetwork', () => {
  it('takes one host and one port, nothing else', () => {
    assert.deepEqual(parseAddress('Example.COM', 443), {
      host: 'example.com',
      port: 443,
    });
    assert.strictEqual(formatAddress(parseAddress('[::1]', 1)), '[::1]:1');
    for (const [host, port] of [
      ['', 443],
      ['*.example.com', 443],
      ['example.com/path', 443],
      ['user@example.com', 443],
      ['example.com:80', 443],
      ['fe80::1%eth0', 443],
      ['a b', 443],
      ['a\r\nHost: b', 443],
      ['example.com', 0],
      ['example.com', 65536],
      ['example.com', '443'],
      [undefined, 443],
    ]) {
      assert.throws(() => parseAddress(host, port), /address/, String(host));
    }
  });

  it('knows where an IP address leads', () => {
    for (const [ip, scope] of [
      ['127.0.0.1', Computer],
      ['127.9.9.9', Computer],
      ['0.0.0.0', Computer],
      ['::1', Computer],
      ['::', Computer],
      ['::ffff:127.0.0.1', Computer],
      ['169.254.169.254', Link],
      ['fe80::1', Link],
      ['10.1.2.3', Local],
      ['172.31.0.1', Local],
      ['192.168.77.7', Local],
      ['100.64.0.1', Local],
      ['fd00::1', Local],
      ['::ffff:10.0.0.1', Local],
      ['172.32.0.1', Internet],
      ['198.51.100.1', Internet],
      ['2001:db8::1', Internet],
    ] as const) {
      assert.strictEqual(getScope(ip), scope, ip);
    }
  });

  it('stores an approval as a capability', () => {
    const name = toCapability(parseAddress('::1', 443), Computer);
    assert.strictEqual(name, 'network/computer/[::1]:443');
    assert.deepEqual(parseCapability(name), {
      scope: Computer,
      address: '[::1]:443',
    });
    assert.isNull(parseCapability('signal/getProfile'));
    assert.isNull(parseCapability('network/other/a:1'));
  });

  it('does not let a name lead to where the user has not agreed', () => {
    const address = parseAddress('example.com', 443);
    const all = ['127.0.0.1', '169.254.1.1', '10.0.0.1', '198.51.100.1', '::1'];
    const filter = (scope: PluginNetworkScope) =>
      filterResolved(address, all, [toCapability(address, scope)]);
    assert.deepEqual(filter(Internet), ['198.51.100.1']);
    assert.deepEqual(filter(Local), ['10.0.0.1', '198.51.100.1']);
    // Not even with an approval that no dialog gives.
    assert.deepEqual(filter(Computer), []);
    assert.deepEqual(filterResolved(address, all, []), []);
    assert.deepEqual(
      filterResolved({ ...address, port: 80 }, all, [
        toCapability(address, Internet),
      ]),
      []
    );
  });

  it('lets localhost lead only to this computer', () => {
    const address = parseAddress('localhost', 80);
    assert.deepEqual(
      filterResolved(
        address,
        ['127.0.0.1', '198.51.100.1'],
        [toCapability(address, Computer)]
      ),
      ['127.0.0.1']
    );
  });
});

describe('PluginProxy', () => {
  let dir: string;
  let proxy: PluginProxy;
  let server: Server;
  let port: number;
  let approved: Array<string>;
  let refused: Array<string>;
  // What a name server says, one answer after the other.
  let answers: Array<Array<string>>;
  let lookups: number;

  beforeEach(async () => {
    answers = [];
    lookups = 0;
    dir = mkdtempSync(join(tmpdir(), 'spp-'));
    server = createServer(socket => socket.pipe(socket));
    await new Promise<void>(done => {
      server.listen(0, '127.0.0.1', done);
    });
    ({ port } = server.address() as AddressInfo);
    approved = [];
    refused = [];
    proxy = await startPluginProxy({
      socketPath: join(dir, 'proxy.sock'),
      getApproved: () => approved,
      onRefused: address => refused.push(address),
      resolveHost: async host => {
        lookups += 1;
        return answers.shift() ?? [host];
      },
    });
  });
  afterEach(() => {
    proxy.close();
    server.close();
    rmSync(dir, { recursive: true });
  });

  /** The status, or what comes back through the tunnel. */
  function send(method: string, path: string): Promise<string> {
    return new Promise((done, fail) => {
      const outgoing = request({
        socketPath: join(dir, 'proxy.sock'),
        method,
        path,
      });
      outgoing.on('error', fail);
      outgoing.on('response', response => {
        response.resume();
        done(String(response.statusCode));
      });
      outgoing.on('connect', ({ statusCode }, socket) => {
        if (statusCode !== 200) {
          done(String(statusCode));
          return;
        }
        socket.once('data', data => {
          socket.destroy();
          done(data.toString());
        });
        socket.write('echo');
      });
      outgoing.end();
    });
  }

  it('opens a tunnel only to an allowed host and port', async () => {
    const target = `127.0.0.1:${port}`;
    assert.strictEqual(await send('CONNECT', target), '403');
    assert.deepEqual(refused, [target]);
    approved = [toCapability({ host: '127.0.0.1', port }, Computer)];
    assert.strictEqual(await send('CONNECT', target), 'echo');
    assert.strictEqual(await send('CONNECT', `127.0.0.1:${port + 1}`), '403');
    assert.strictEqual(await send('CONNECT', `127.0.0.2:${port}`), '403');
    assert.lengthOf(refused, 3);
    // A plugin tries again on its own; that is not worth another entry.
    assert.strictEqual(await send('CONNECT', `127.0.0.2:${port}`), '403');
    assert.lengthOf(refused, 3);
  });

  it('does not follow a public name to this computer or its link', async () => {
    const target = `example.com:${port}`;
    for (const scope of [Internet, Local]) {
      approved = [toCapability({ host: 'example.com', port }, scope)];
      for (const ip of [
        '127.0.0.1',
        '127.1.2.3',
        '0.0.0.0',
        '169.254.169.254',
        '::',
        '::1',
        '::ffff:127.0.0.1',
        '::ffff:7f00:1',
        '::ffff:0.0.0.0',
        '::ffff:169.254.169.254',
        'fe80::1',
      ]) {
        answers = [[ip]];
        // eslint-disable-next-line no-await-in-loop
        assert.strictEqual(await send('CONNECT', target), '403', ip);
      }
    }
    approved = [toCapability({ host: 'example.com', port }, Internet)];
    answers = [['10.0.0.1'], ['::ffff:10.0.0.1']];
    assert.strictEqual(await send('CONNECT', target), '403');
    assert.strictEqual(await send('CONNECT', target), '403');
    assert.deepEqual(refused, [target]);
  });

  it('looks a name up once and connects to what it has checked', async () => {
    // Only 127.0.0.1 has a server. A second lookup would lead there.
    approved = [toCapability({ host: 'localhost', port }, Computer)];
    answers = [['127.0.0.2'], ['127.0.0.1']];
    assert.strictEqual(await send('CONNECT', `localhost:${port}`), '502');
    assert.strictEqual(lookups, 1);
    assert.strictEqual(await send('CONNECT', `localhost:${port}`), 'echo');
    assert.strictEqual(lookups, 2);

    // Of several addresses only the allowed ones are tried.
    approved = [toCapability({ host: 'example.com', port }, Internet)];
    answers = [['198.51.100.1', '127.0.0.1']];
    const result = await Promise.race([
      send('CONNECT', `example.com:${port}`),
      new Promise<string>(done => {
        setTimeout(() => done('waits'), 1000);
      }),
    ]);
    assert.include(['502', 'waits'], result);
    assert.strictEqual(lookups, 3);
  });

  it('does not look up a name that is not allowed', async () => {
    assert.strictEqual(await send('CONNECT', 'secret.example.com:443'), '403');
    assert.strictEqual(lookups, 0);
  });

  it('is not a proxy for ordinary requests', async () => {
    assert.strictEqual(await send('GET', `http://127.0.0.1:${port}/`), '405');
    assert.strictEqual(await send('CONNECT', 'example.com'), '400');
  });

  it('says that nobody answers', async () => {
    approved = [toCapability({ host: '127.0.0.1', port }, Computer)];
    server.close();
    assert.strictEqual(await send('CONNECT', `127.0.0.1:${port}`), '502');
  });
});
