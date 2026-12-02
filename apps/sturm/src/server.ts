import { DurableObject } from "cloudflare:workers";
import { handleAdminRequest } from "./admin";
import { handleDebugRequest } from "./debug";
import { handleDiscordRequest } from "./discord";
import { logError } from "./logging";

export { DiscordChannelAgent } from "./agent";

export { CodemodeRuntime } from "@cloudflare/codemode";

export { DiscordRestDispatcher } from "./discord/rest-dispatcher";

export { GuildMemoryObserverAgent } from "./guild-memory-observer";

export { GuildMemoryObject } from "./memory";

// The active Worker must release its old binding before Cloudflare can delete the namespace.
export class ChatAgent extends DurableObject<Env> {
  async alarm() {
    await this.ctx.storage.deleteAlarm();
  }
}

type ServerEnv = Env & {
  DISCORD_APPLICATION_ID?: string;
  DISCORD_TOKEN?: string;
  STURM_DEBUG_ENABLED?: string;
};

export default {
  async fetch(request: Request, env: ServerEnv, ctx: ExecutionContext) {
    const url = new URL(request.url);

    try {
      if (url.pathname === "/" && request.method === "GET") {
        return Response.json({
          ok: true,
          service: "sturm",
          discordApplicationId: env.DISCORD_APPLICATION_ID ?? null,
          timestamp: new Date().toISOString(),
        });
      }

      return (
        (await handleAdminRequest(request, env)) ||
        (await handleDebugRequest(request, env)) ||
        (await handleDiscordRequest(request, env, ctx)) ||
        new Response("Not found", { status: 404 })
      );
    } catch (error) {
      logError("Worker request failed", error, {
        method: request.method,
        path: url.pathname,
      });

      return Response.json({ error: "Internal server error" }, { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;
