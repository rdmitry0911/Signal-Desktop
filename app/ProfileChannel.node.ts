// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// Calls between the processes of several open accounts, see ProfileWindows.node.ts.

import { explodePromise } from '../ts/util/explodePromise.std.ts';

const CALL_TIMEOUT_MS = 30_000;

export type ChannelHandler = (params: unknown) => unknown;
export type ChannelHandlers = Readonly<Record<string, ChannelHandler>>;

type Port = Readonly<{
  send: (message: object) => void;
  onMessage: (listener: (message: unknown) => void) => void;
}>;

type ChannelMessage = Readonly<{
  seq?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: string;
}>;

/** Calls in both directions. Everything that is sent has to survive JSON. */
export class ProfileChannel {
  readonly #port: Port;
  readonly #pending = new Map<
    number,
    Readonly<{ resolve: (it: unknown) => void; reject: (it: Error) => void }>
  >();
  #nextSeq = 1;
  #isClosed = false;

  constructor(port: Port, handlers: ChannelHandlers) {
    this.#port = port;
    port.onMessage(message => {
      void this.#onMessage(message as ChannelMessage, handlers);
    });
  }

  async #onMessage(
    { seq, method, params, result, error }: ChannelMessage,
    handlers: ChannelHandlers
  ): Promise<void> {
    if (method == null) {
      const pending = seq == null ? undefined : this.#pending.get(seq);
      this.#pending.delete(seq ?? 0);
      if (error == null) {
        pending?.resolve(result);
      } else {
        pending?.reject(new Error(error));
      }
      return;
    }
    let answer: ChannelMessage;
    try {
      const handler = Object.hasOwn(handlers, method)
        ? handlers[method]
        : undefined;
      if (handler == null) {
        throw new Error(`unknown method ${method}`);
      }
      answer = { seq, result: (await handler(params)) ?? null };
    } catch (failure) {
      answer = {
        seq,
        error: failure instanceof Error ? failure.message : String(failure),
      };
    }
    if (!this.#isClosed) {
      this.#port.send(answer);
    }
  }

  async call(method: string, params: unknown = null): Promise<unknown> {
    if (this.#isClosed) {
      throw new Error('the other process has ended');
    }
    const seq = this.#nextSeq;
    this.#nextSeq += 1;
    const { promise, resolve, reject } = explodePromise<unknown>();
    this.#pending.set(seq, { resolve, reject });
    const timer = setTimeout(() => {
      this.#pending.delete(seq);
      reject(new Error(`${method}: no answer`));
    }, CALL_TIMEOUT_MS);
    try {
      this.#port.send({ seq, method, params });
      return await promise;
    } finally {
      clearTimeout(timer);
      this.#pending.delete(seq);
    }
  }

  close(): void {
    this.#isClosed = true;
    for (const { reject } of this.#pending.values()) {
      reject(new Error('the other process has ended'));
    }
    this.#pending.clear();
  }
}

/** The end of the channel in the process of one more account. */
export function connectToFirstProcess(
  handlers: ChannelHandlers,
  onFirstProcessGone: () => void
): ProfileChannel {
  const channel = new ProfileChannel(
    {
      send: message => {
        if (process.connected) {
          process.send?.(message, undefined, undefined, () => undefined);
        }
      },
      onMessage: listener => process.on('message', listener),
    },
    handlers
  );
  const onGone = () => {
    channel.close();
    onFirstProcessGone();
  };
  if (process.connected) {
    process.once('disconnect', onGone);
  } else {
    onGone();
  }
  return channel;
}
