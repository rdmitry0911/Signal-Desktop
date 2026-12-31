// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Receives messages for a linked profile that is not open.
//
// Every envelope is saved, still encrypted, in the `unprocessed` table of the
// database of that profile, and only then acknowledged to the server. The app
// processes this table whenever it starts, also after a crash, so opening the
// profile imports the messages in order and exactly once. Nothing is sent, and
// nothing else in the database changes.
//
// Never use this for the profile that is open. It runs in a process of its own,
// see ProfileTransportProcess.main.ts.

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import PQueue from 'p-queue';
import {
  ReceivedTimestampMs,
  SentTimestampMs,
  ServerTimestampMs,
} from '@signalapp/types';
import {
  ErrorCode as LibSignalErrorCode,
  LibSignalErrorBase,
  type Net,
} from '@signalapp/libsignal-client';
import type {
  AuthenticatedChatConnection,
  ChatServerMessageAck,
} from '@signalapp/libsignal-client/dist/net/Chat.js';

import * as Bytes from '../ts/Bytes.std.ts';
import { sha256 } from '../ts/Crypto.node.ts';
import { createLogger } from '../ts/logging/log.std.ts';
import { SignalService as Proto } from '../ts/protobuf/index.std.ts';
import type { UnprocessedType } from '../ts/sql/Interface.std.ts';
import { MainSQL } from '../ts/sql/main.main.ts';
import type { ServiceIdString } from '../ts/types/ServiceId.std.ts';
import { isKnownProtoEnumMember } from '../ts/util/isKnownProtoEnumMember.std.ts';
import { strictAssert } from '../ts/util/assert.std.ts';
import { drop } from '../ts/util/drop.std.ts';
import { explodePromise } from '../ts/util/explodePromise.std.ts';
import {
  fromPniUuidBytesOrUntaggedString,
  fromServiceIdBinaryOrString,
} from '../ts/util/ServiceId.node.ts';
import { bytesToUuid } from '../ts/util/uuidToBytes.std.ts';
import {
  ProfileDecryptor,
  loadProfileAccount,
  type ProfileAccount,
  type ProfileEvent,
} from './ProfileDecryptor.main.ts';

const log = createLogger('ProfileTransport');

const BATCH_SIZE = 100;
const KEEPALIVE_INTERVAL_MS = 30_000;
const KEEPALIVE_TIMEOUT_MS = 30_000;
const MIN_RETRY_MS = 1000;
const MAX_RETRY_MS = 60_000;
const WAKE_DELAY_MS = 200;

export type WakeReason = 'push' | 'call_push' | 'network_online';

export type ProfileTransportOptions = Readonly<{
  appPath: string;
  appVersion: string;
  /** The database needs it when it is brought up to date. */
  cdn0Url: string;
  databaseKey: string;
  isPackaged: boolean;
  net: Net.Net;
  /** Something new has been received while no `drain` was running. */
  onWake: (reason: WakeReason) => void;
  trustRoots: ReadonlyArray<string>;
  userDataPath: string;
}>;

export type DrainOptions = Readonly<{
  budgetMs: number;
  /** Stay connected after the queue is empty. */
  keepOpen: boolean;
  /** Return everything that waits for the import, not only what is new. */
  replay: boolean;
}>;

export type DrainError =
  /** No connection; it is tried again if it has to stay open. */
  | 'offline'
  /** The account was unlinked. The user has to open the profile. */
  | 'not_authorized';

export type DrainResult = Readonly<{
  events: ReadonlyArray<ProfileEvent>;
  timedOut: boolean;
  error: DrainError | undefined;
}>;

type Incoming = Readonly<{
  bytes: Uint8Array<ArrayBuffer>;
  timestamp: number;
  ack: ChatServerMessageAck;
}>;

type Storage = {
  account: ProfileAccount;
  counter: number;
  decryptor: ProfileDecryptor;
  /** Of all stored envelopes, to recognize one that is delivered again. */
  ids: Set<string>;
  sql: MainSQL;
};

type Connection = {
  chat: AuthenticatedChatConnection;
  keepalive: NodeJS.Timeout;
};

function toUnprocessed(
  { bytes, timestamp }: Incoming,
  ourAci: string
): Omit<UnprocessedType, 'receivedAtCounter'> {
  const envelope = Proto.Envelope.decode(bytes);
  const serverTimestamp = ServerTimestampMs.fromBigInt(
    envelope.serverTimestamp ?? 0n
  );
  // Always the same for the same message, unlike the id of a message that the
  // open app receives: this is how a second delivery is recognized.
  const serverGuid =
    (Bytes.isNotEmpty(envelope.serverGuidBinary)
      ? bytesToUuid(envelope.serverGuidBinary)
      : undefined) ??
    envelope.serverGuid ??
    Bytes.toHex(sha256(bytes));
  return {
    id: serverGuid.replace(/[^0-9A-Za-z]/g, '.'),
    type: isKnownProtoEnumMember(Proto.Envelope.Type, envelope.type)
      ? envelope.type
      : Proto.Envelope.Type.UNKNOWN,
    source: undefined,
    sourceServiceId: fromServiceIdBinaryOrString(
      envelope.sourceServiceIdBinary,
      envelope.sourceServiceId,
      'ProfileTransport.sourceServiceId'
    ),
    sourceDevice: envelope.sourceDeviceId ?? 1,
    destinationServiceId:
      fromServiceIdBinaryOrString(
        envelope.destinationServiceIdBinary,
        envelope.destinationServiceId,
        'ProfileTransport.destinationServiceId'
      ) || (ourAci as ServiceIdString),
    updatedPni: fromPniUuidBytesOrUntaggedString(
      envelope.updatedPniBinary,
      envelope.updatedPni,
      'ProfileTransport.updatedPni'
    ),
    timestamp: SentTimestampMs.fromBigInt(envelope.clientTimestamp ?? 0n),
    receivedAtDate: ReceivedTimestampMs.now(),
    attempts: 0,
    isEncrypted: true,
    content: envelope.content ?? new Uint8Array(0),
    messageAgeSec:
      serverTimestamp && timestamp > serverTimestamp
        ? Math.floor((timestamp - serverTimestamp) / 1000)
        : 0,
    serverGuid,
    serverTimestamp,
    urgent: envelope.urgent ?? true,
    story: envelope.story ?? false,
    reportingToken: Bytes.isNotEmpty(envelope.reportSpamToken)
      ? envelope.reportSpamToken
      : undefined,
    groupId: undefined,
  };
}

export class ProfileTransport {
  readonly #profileId: string;
  readonly #options: ProfileTransportOptions;

  #storage: Promise<Storage> | undefined;
  #connecting: Promise<void> | undefined;
  #connection: Connection | undefined;
  #abort = new AbortController();
  #error: DrainError | undefined;
  #isClosed = false;
  #keepOpen = false;

  #incoming: Array<Incoming> = [];
  #processing: Promise<void> | undefined;
  #onEmpty = explodePromise<void>();

  #events: Array<ProfileEvent> = [];
  #reportedCount = 0;
  #drainCount = 0;
  readonly #drainQueue = new PQueue({ concurrency: 1 });

  #retryDelay = MIN_RETRY_MS;
  #retryTimer: NodeJS.Timeout | undefined;
  #wakeTimer: NodeJS.Timeout | undefined;

  constructor(profileId: string, options: ProfileTransportOptions) {
    this.#profileId = profileId;
    this.#options = options;
  }

  async getAccount(): Promise<ProfileAccount> {
    return (await this.#open()).account;
  }

  /**
   * Receives what is waiting on the server. Returns the events since the last
   * call.
   */
  async drain(options: DrainOptions): Promise<DrainResult> {
    return this.#drainQueue.add(() => this.#drain(options));
  }

  async #drain({
    budgetMs,
    keepOpen,
    replay,
  }: DrainOptions): Promise<DrainResult> {
    this.#keepOpen = keepOpen;
    this.#drainCount += 1;
    let timedOut = false;
    try {
      await this.#open();
      const timeout = explodePromise<void>();
      const timer = setTimeout(() => {
        timedOut = true;
        timeout.resolve();
      }, budgetMs);
      await Promise.race([this.#connectAndEmpty(), timeout.promise]).catch(
        () => undefined
      ); // see #error
      clearTimeout(timer);
    } finally {
      this.#drainCount -= 1;
    }
    const events = this.#events.slice(replay ? 0 : this.#reportedCount);
    this.#reportedCount = this.#events.length;
    if (!keepOpen) {
      await this.#disconnect();
    }
    return { events, timedOut, error: this.#error };
  }

  /** The computer was asleep, so the connection may be dead. */
  async check(): Promise<void> {
    if (this.#connection) {
      await this.#sendKeepalive(this.#connection, 5000);
    } else if (this.#retryTimer) {
      this.#scheduleRetry(0);
    }
  }

  async close(): Promise<void> {
    this.#isClosed = true;
    clearTimeout(this.#wakeTimer);
    await this.#disconnect();
    // The rest stays on the server.
    this.#incoming = [];
    await this.#processing;
    const storage = await this.#storage?.catch(() => undefined);
    await storage?.sql.close();
  }

  #open(): Promise<Storage> {
    if (this.#isClosed) {
      return Promise.reject(new Error('closed'));
    }
    this.#storage ??= this.#openStorage().catch(error => {
      this.#storage = undefined;
      throw error;
    });
    return this.#storage;
  }

  async #openStorage(): Promise<Storage> {
    // Do not let a mistake create an empty database.
    strictAssert(
      existsSync(join(this.#options.userDataPath, 'sql', 'db.sqlite')),
      'no database'
    );
    const { appPath, databaseKey, isPackaged, userDataPath } = this.#options;
    const sql = new MainSQL({ workerCount: 1, appPath, isPackaged });
    try {
      await sql.initialize({
        appVersion: this.#options.appVersion,
        cdn0Url: this.#options.cdn0Url,
        configDir: userDataPath,
        key: databaseKey,
        logger: log,
      });
      const account = await loadProfileAccount(sql);
      strictAssert(account != null, 'not linked');
      const decryptor = await ProfileDecryptor.load(
        sql,
        account,
        this.#options.trustRoots
      );
      const stored = await sql.sqlRead('peekUnprocessed');
      const counter = await sql.sqlRead('getMaxMessageCounter');

      // Continue where the last start ended.
      this.#events = [];
      this.#reportedCount = 0;
      for (const envelope of stored.filter(it => it.isEncrypted)) {
        // eslint-disable-next-line no-await-in-loop
        const { event } = await decryptor.classify(envelope);
        if (event) {
          this.#events.push(event);
        }
      }
      log.info(`${this.#profileId}: opened, ${stored.length} stored`);
      return {
        account,
        counter: counter ?? Date.now(),
        decryptor,
        ids: new Set(stored.map(({ id }) => id)),
        sql,
      };
    } catch (error) {
      await sql.close().catch(() => undefined);
      throw error;
    }
  }

  async #connectAndEmpty(): Promise<void> {
    await this.#connect();
    await this.#onEmpty.promise;
  }

  #connect(): Promise<void> {
    if (this.#connection) {
      return Promise.resolve();
    }
    this.#connecting ??= this.#startConnection().finally(() => {
      this.#connecting = undefined;
    });
    return this.#connecting;
  }

  async #startConnection(): Promise<void> {
    clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    const { account } = await this.#open();
    this.#abort = new AbortController();
    this.#onEmpty = explodePromise<void>();
    const { promise, resolve } = this.#onEmpty;
    promise.catch(() => undefined);

    let isInterrupted = false;
    try {
      const chat = await this.#options.net.connectAuthenticatedChat(
        account.username,
        account.password,
        account.receiveStories,
        {
          onIncomingMessage: (bytes, timestamp, ack) => {
            if (!this.#isClosed) {
              this.#incoming.push({ bytes, timestamp, ack });
              drop(this.#process());
            }
          },
          onQueueEmpty: () => {
            const finish = async () => {
              await this.#process();
              resolve();
            };
            drop(finish());
          },
          onConnectionInterrupted: cause => {
            isInterrupted = true;
            this.#onInterrupted(cause);
          },
        },
        { abortSignal: this.#abort.signal, languages: [] }
      );
      if (this.#isClosed || isInterrupted) {
        await chat.disconnect();
        throw new Error('interrupted');
      }
      const connection: Connection = {
        chat,
        keepalive: setInterval(
          () => drop(this.#sendKeepalive(connection, KEEPALIVE_TIMEOUT_MS)),
          KEEPALIVE_INTERVAL_MS
        ),
      };
      this.#connection = connection;
      const wasOffline = this.#error != null;
      this.#error = undefined;
      this.#retryDelay = MIN_RETRY_MS;
      log.info(`${this.#profileId}: connected`);
      if (wasOffline) {
        this.#wake('network_online');
      }
    } catch (error) {
      this.#setError(error);
      throw error;
    }
  }

  #onInterrupted(cause: Error | null): void {
    if (this.#connection) {
      clearInterval(this.#connection.keepalive);
      this.#connection = undefined;
    }
    // The caller does not have to wait for the queue any more.
    this.#onEmpty.reject(new Error('interrupted'));
    if (cause != null) {
      this.#setError(cause);
    }
  }

  #setError(error: unknown): void {
    const isUnlinked = LibSignalErrorBase.is(
      error,
      LibSignalErrorCode.DeviceDelinked
    );
    this.#error = isUnlinked ? 'not_authorized' : 'offline';
    const code =
      error instanceof LibSignalErrorBase
        ? LibSignalErrorCode[error.code]
        : 'other';
    log.warn(`${this.#profileId}: no connection, ${code}`);
    if (!isUnlinked) {
      this.#scheduleRetry(this.#retryDelay);
      this.#retryDelay = Math.min(this.#retryDelay * 2, MAX_RETRY_MS);
    }
  }

  #scheduleRetry(delay: number): void {
    clearTimeout(this.#retryTimer);
    if (this.#isClosed || !this.#keepOpen) {
      return;
    }
    this.#retryTimer = setTimeout(() => {
      // A failure sets the next timer.
      this.#connect().catch(() => undefined);
    }, delay);
  }

  async #disconnect(): Promise<void> {
    clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    this.#abort.abort();
    await this.#connecting?.catch(() => undefined);
    const connection = this.#connection;
    if (connection) {
      this.#connection = undefined;
      clearInterval(connection.keepalive);
      await connection.chat.disconnect();
    }
  }

  /** The server checks on this request whether anything was not delivered. */
  async #sendKeepalive(
    connection: Connection,
    timeoutMillis: number
  ): Promise<void> {
    try {
      const { status } = await connection.chat.fetch({
        verb: 'GET',
        path: '/v1/keepalive',
        headers: [],
        timeoutMillis,
      });
      strictAssert(status >= 200 && status < 300, 'keepalive refused');
    } catch (error) {
      if (this.#connection === connection) {
        await connection.chat.disconnect().catch(() => undefined);
        this.#onInterrupted(error);
      }
    }
  }

  #process(): Promise<void> {
    this.#processing ??= this.#processAll().finally(() => {
      this.#processing = undefined;
    });
    return this.#processing;
  }

  async #processAll(): Promise<void> {
    while (this.#incoming.length > 0) {
      const batch = this.#incoming.splice(0, BATCH_SIZE);
      try {
        // eslint-disable-next-line no-await-in-loop
        await this.#processBatch(batch);
      } catch (error) {
        // Not acknowledged, so the server sends these again. Start again from
        // the database, because the sessions in memory are ahead of it now.
        log.error(`${this.#profileId}: could not store`, error?.name);
        this.#incoming = [];
        const storage = this.#storage;
        this.#storage = undefined;
        // eslint-disable-next-line no-await-in-loop
        await (await storage)?.sql.close().catch(() => undefined);
        // eslint-disable-next-line no-await-in-loop
        await this.#connection?.chat.disconnect().catch(() => undefined);
        this.#onInterrupted(new Error('storage'));
      }
    }
  }

  async #processBatch(batch: ReadonlyArray<Incoming>): Promise<void> {
    const storage = await this.#open();
    const unprocessed: Array<UnprocessedType> = [];
    const events: Array<ProfileEvent> = [];
    for (const incoming of batch) {
      const envelope = toUnprocessed(incoming, storage.account.aci);
      if (storage.ids.has(envelope.id)) {
        continue; // Stored before, but the server did not get the answer.
      }
      const row = { ...envelope, receivedAtCounter: storage.counter + 1 };
      // eslint-disable-next-line no-await-in-loop
      const { event, isEphemeral } = await storage.decryptor.classify(row);
      if (isEphemeral) {
        continue;
      }
      storage.counter += 1;
      storage.ids.add(row.id);
      unprocessed.push(row);
      if (event) {
        events.push(event);
      }
    }
    if (unprocessed.length > 0) {
      await storage.sql.sqlWrite('commitDecryptResult', {
        kyberPreKeysToRemove: [],
        preKeysToRemove: [],
        senderKeys: [],
        sessions: [],
        unprocessed,
        kyberTriples: [],
      });
    }
    for (const { ack } of batch) {
      try {
        ack.send(200);
      } catch {
        // The connection is gone. A second delivery is recognized by its id.
      }
    }
    log.info(`${this.#profileId}: stored ${unprocessed.length}`);
    this.#events.push(...events);
    if (events.length > 0) {
      const isCall = events.some(({ kind }) => kind !== 'message');
      this.#wake(isCall ? 'call_push' : 'push');
    }
  }

  #wake(reason: WakeReason): void {
    // A running drain returns the events itself.
    if (this.#drainCount > 0 || !this.#keepOpen) {
      return;
    }
    this.#wakeTimer ??= setTimeout(() => {
      this.#wakeTimer = undefined;
      this.#options.onWake(reason);
    }, WAKE_DELAY_MS);
  }
}
