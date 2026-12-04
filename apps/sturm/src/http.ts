import { Data, Effect, Exit, Schema } from "effect";
import { platform } from "./platform";

export class BodyTooLargeError extends Data.TaggedError("BodyTooLargeError")<{
  maxBytes: number;
  message: string;
}> {
  constructor(maxBytes: number, message = `Body exceeded the ${maxBytes} byte limit.`) {
    super({ maxBytes, message });
  }
}

export function readRequestTextWithLimit(request: Request, maxBytes: number) {
  return readBodyWithLimit(request, maxBytes).pipe(Effect.map(decodeText));
}

export function readResponseBytesWithLimit(response: Response, maxBytes: number) {
  return readBodyWithLimit(response, maxBytes);
}

export function readResponseTextWithLimit(response: Response, maxBytes: number) {
  return readBodyWithLimit(response, maxBytes).pipe(Effect.map(decodeText));
}

const readBodyWithLimit = Effect.fn("readBodyWithLimit")(function* (
  { body, headers }: Pick<Response, "body" | "headers">,
  maxBytes: number,
) {
  const contentLength = Number(headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    if (body) {
      void body.cancel().catch(() => undefined);
    }
    return yield* new BodyTooLargeError(maxBytes);
  }
  return body ? yield* readStreamBytesWithLimit(body, maxBytes) : new Uint8Array();
});

class InvalidBodyChunk extends Data.TaggedError("InvalidBodyChunk")<{ message: string }> {}

const isByteChunk = Schema.is(Schema.Uint8Array);

const readStreamBytesWithLimit = Effect.fn("readStreamBytesWithLimit")(function* (
  stream: ReadableStream<unknown>,
  maxBytes: number,
) {
  return yield* Effect.acquireUseRelease(
    Effect.sync(() => stream.getReader()),
    (reader) =>
      Effect.gen(function* () {
        const chunks: Array<Uint8Array> = [];
        let totalBytes = 0;

        for (;;) {
          const { done, value } = yield* platform(() => reader.read());
          if (done) {
            break;
          }

          if (!isByteChunk(value)) {
            return yield* new InvalidBodyChunk({
              message: "HTTP body stream yielded a non-byte chunk.",
            });
          }
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            return yield* new BodyTooLargeError(maxBytes);
          }
          chunks.push(value);
        }

        const bytes = new Uint8Array(totalBytes);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return bytes;
      }),
    (reader, exit) =>
      Effect.sync(() => {
        if (Exit.isFailure(exit)) {
          void reader.cancel().catch(() => undefined);
        }
        reader.releaseLock();
      }),
  );
});

function decodeText(bytes: Uint8Array) {
  return new TextDecoder().decode(bytes);
}
