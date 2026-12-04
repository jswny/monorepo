import { Cause, Clock, Effect } from "effect";
import { handleAdminRequest } from "./admin";
import { handleDebugRequest } from "./debug";
import { handleDiscordRequest } from "./discord";
import { logError } from "./logging";

export { DiscordChannelAgent } from "./agent";

export { DiscordRestDispatcher } from "./discord/rest-dispatcher";

export { GuildMemoryObserverAgent } from "./guild-memory-observer";

export { GuildMemoryObject } from "./memory";

type ServerEnv = Env & {
  DISCORD_APPLICATION_ID?: string;
  DISCORD_TOKEN?: string;
  STURM_DEBUG_ENABLED?: string;
};

const handleRequest = Effect.fn("handleSturmRequest")(function* (
  request: Request,
  env: ServerEnv,
  ctx: ExecutionContext,
) {
  const url = new URL(request.url);
  if (url.pathname === "/" && request.method === "GET") {
    const now = yield* Clock.currentTimeMillis;
    return Response.json({
      ok: true,
      service: "sturm",
      discordApplicationId: env.DISCORD_APPLICATION_ID ?? null,
      timestamp: new Date(now).toISOString(),
    });
  }

  return (
    (yield* handleAdminRequest(request, env)) ||
    (yield* handleDebugRequest(request, env)) ||
    (yield* handleDiscordRequest(request, env, ctx)) ||
    new Response("Not found", { status: 404 })
  );
});

export default {
  fetch(request: Request, env: ServerEnv, ctx: ExecutionContext) {
    return Effect.runPromise(
      handleRequest(request, env, ctx).pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            logError("Worker request failed", Cause.squash(cause), {
              method: request.method,
              path: new URL(request.url).pathname,
            });
            return Response.json({ error: "Internal server error" }, { status: 500 });
          }),
        ),
      ),
    );
  },
} satisfies ExportedHandler<Env>;
