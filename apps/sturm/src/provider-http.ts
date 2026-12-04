import { Context, Effect, Schema } from "effect";
import { readResponseTextWithLimit } from "./http";
import { platform } from "./platform";

export class ProviderFetch extends Context.Reference<typeof fetch>("sturm/ProviderFetch", {
  defaultValue: (): typeof fetch => (input, init) => globalThis.fetch(input, init),
}) {}

export class ProviderTransportError extends Schema.TaggedError<
  ProviderTransportError,
  { readonly brand: unique symbol }
>()("ProviderTransportError", { cause: Schema.Defect() }) {}

export class ProviderResponseError extends Schema.TaggedError<
  ProviderResponseError,
  { readonly brand: unique symbol }
>()("ProviderResponseError", { cause: Schema.Defect() }) {}

export class ProviderStatusError extends Schema.TaggedError<
  ProviderStatusError,
  { readonly brand: unique symbol }
>()("ProviderStatusError", {
  status: Schema.Int,
  statusText: Schema.String,
  retryAfter: Schema.NullOr(Schema.String),
}) {}

export const fetchResponse = Effect.fnUntraced(function* (url: string | URL, init?: RequestInit) {
  const fetch = yield* ProviderFetch;
  return yield* Effect.acquireRelease(
    platform((signal) => fetch(url, { ...init, signal })).pipe(
      Effect.mapError((cause) => new ProviderTransportError({ cause })),
      Effect.interruptible,
    ),
    (response) =>
      Effect.sync(() => {
        void response.body?.cancel().catch(() => undefined);
      }),
  );
});

export const requestProviderJson = Effect.fnUntraced(function* <
  S extends Schema.ConstraintDecoder<unknown>,
>(
  url: string | URL,
  init: RequestInit,
  schema: S,
  budget: { timeoutMs: number; maxBytes: number },
) {
  const request = Effect.scoped(
    Effect.gen(function* () {
      const response = yield* fetchResponse(url, init);

      if (!response.ok) {
        return yield* new ProviderStatusError({
          status: response.status,
          statusText: response.statusText,
          retryAfter: response.headers.get("retry-after"),
        });
      }

      const body = yield* readResponseTextWithLimit(response, budget.maxBytes).pipe(
        Effect.mapError((cause) => new ProviderResponseError({ cause })),
      );

      return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(body).pipe(
        Effect.mapError((cause) => new ProviderResponseError({ cause })),
      );
    }),
  );
  return yield* request.pipe(Effect.timeout(budget.timeoutMs));
});
