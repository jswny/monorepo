import { Data, Effect } from "effect";
import { getErrorMessage } from "./logging";

class PlatformFailure extends Data.TaggedError("PlatformFailure")<{
  message: string;
  cause: unknown;
}> {}

/** Keep SDK errors identifiable when they cross into an Effect program. */
export const platform = <A>(run: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new PlatformFailure({ message: getErrorMessage(cause), cause }),
  }).pipe(Effect.mapError((failure) => (failure.cause instanceof Error ? failure.cause : failure)));

/** Bridge the Cloudflare transaction callback while preserving the caller's Effect services. */
export const durableTransaction = Effect.fnUntraced(function* <A, E, R>(
  storage: DurableObjectStorage,
  operation: (transaction: DurableObjectTransaction) => Effect.Effect<A, E, R>,
) {
  const run = Effect.runPromiseWith(yield* Effect.context<R>());
  return yield* platform((signal) =>
    storage.transaction((transaction) => run(operation(transaction), { signal })),
  );
});
