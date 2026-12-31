// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

// SPP messages on a pipe, framed like LSP: `Content-Length` and JSON.

import type { JsonValue } from './SPPDispatcher.main.ts';

export type JsonObject = { [key: string]: JsonValue };

const HEADER_END = '\r\n\r\n';
const MAX_HEADER_BYTES = 1024;
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

export function encodeFrame(message: unknown): Buffer<ArrayBuffer> {
  const body = Buffer.from(JSON.stringify(message));
  return Buffer.concat([
    Buffer.from(`Content-Length: ${body.length}${HEADER_END}`),
    body,
  ]);
}

/** Returns a function that takes bytes and yields complete messages. */
export function createFrameDecoder(): (
  chunk: Uint8Array<ArrayBuffer>
) => Array<JsonObject> {
  let chunks: Array<Uint8Array<ArrayBuffer>> = [];
  let size = 0;
  let needed = 0; // do not join the chunks of a large message again and again
  return chunk => {
    chunks.push(chunk);
    size += chunk.length;
    const messages: Array<JsonObject> = [];
    while (size > 0 && size >= needed) {
      const buffer = Buffer.concat(chunks);
      chunks = [buffer];
      const headerEnd = buffer.indexOf(HEADER_END);
      if (headerEnd === -1) {
        if (size > MAX_HEADER_BYTES) {
          throw new Error('frame header is too long');
        }
        break;
      }
      const header = buffer.toString('latin1', 0, headerEnd);
      const length = Number(/^Content-Length: (\d{1,9})$/im.exec(header)?.[1]);
      if (!(length <= MAX_MESSAGE_BYTES)) {
        throw new Error('bad frame header');
      }
      const bodyStart = headerEnd + HEADER_END.length;
      needed = bodyStart + length;
      if (size < needed) {
        break;
      }
      const message = JSON.parse(buffer.toString('utf8', bodyStart, needed));
      if (message == null || typeof message !== 'object') {
        throw new Error('message is not an object');
      }
      messages.push(message);
      chunks = [buffer.subarray(needed)];
      size -= needed;
      needed = 0;
    }
    return messages;
  };
}
