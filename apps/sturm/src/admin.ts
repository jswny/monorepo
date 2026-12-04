import { Effect, Result } from "effect";
import type { LogContext } from "./logging";
import {
  DiscordApiError,
  getCurrentUserGuilds,
  overwriteGuildApplicationCommands,
} from "./discord/api";
import type { DiscordApiEnv } from "./discord/api";
import { GUILD_COMMANDS } from "./discord/commands";
import { logError, logInfo, logWarn } from "./logging";

type AdminEnv = DiscordApiEnv & {
  DISCORD_APPLICATION_ID?: string;
};

type RegisterCommandsResult = {
  guildId: string;
  guildName: string;
  ok: boolean;
  registeredCommands?: Array<string>;
  error?: string;
};

export const handleAdminRequest = Effect.fn("handleAdminRequest")(function* (
  request: Request,
  env: AdminEnv,
) {
  const url = new URL(request.url);

  if (isRegisterCommandsPath(url.pathname)) {
    if (request.method !== "POST") {
      return Response.json({ error: "Method not allowed" }, { status: 405 });
    }

    return yield* registerCommandsInAllGuilds(env);
  }

  return null;
});

function isRegisterCommandsPath(pathname: string) {
  return (
    pathname === "/api/admin/register-commands" || pathname === "/api/admin/register-commands/"
  );
}

const registerCommandsInAllGuilds = Effect.fn("registerCommandsInAllGuilds")(function* (
  env: AdminEnv,
) {
  const applicationId = env.DISCORD_APPLICATION_ID?.trim();
  const token = env.DISCORD_TOKEN?.trim();

  if (!applicationId) {
    logWarn("Discord command registration missing application ID");

    return Response.json(
      { ok: false, error: "DISCORD_APPLICATION_ID is not configured." },
      { status: 500 },
    );
  }

  if (!token) {
    logWarn("Discord command registration missing bot token");

    return Response.json({ ok: false, error: "DISCORD_TOKEN is not configured." }, { status: 500 });
  }

  const fetched = yield* Effect.result(getCurrentUserGuilds(env));
  if (Result.isFailure(fetched)) {
    const error = fetched.failure;
    logDiscordAdminFailure("Discord guild list fetch failed", error, {
      operation: "registerCommands",
    });
    return Response.json({ ok: false, error: formatDiscordAdminError(error) }, { status: 502 });
  }
  const guilds = fetched.success;

  const commandNames = GUILD_COMMANDS.map((command) => command.name);
  const results: Array<RegisterCommandsResult> = [];

  logInfo("Registering Discord guild commands", {
    guildCount: guilds.length,
    commands: commandNames,
  });

  for (const guild of guilds) {
    const registered = yield* Effect.result(
      overwriteGuildApplicationCommands(env, applicationId, guild.id, GUILD_COMMANDS),
    );
    if (Result.isSuccess(registered)) {
      results.push({
        guildId: guild.id,
        guildName: guild.name,
        ok: true,
        registeredCommands: registered.success.map((command) => command.name),
      });
    } else {
      const error = registered.failure;
      const message = formatDiscordAdminError(error);
      logDiscordAdminFailure("Discord guild command registration failed", error, {
        guildId: guild.id,
        guildName: guild.name,
      });
      results.push({
        guildId: guild.id,
        guildName: guild.name,
        ok: false,
        error: message,
      });
    }
  }

  const failures = results.filter((result) => !result.ok);

  return Response.json({
    ok: failures.length === 0,
    guildCount: guilds.length,
    successCount: results.length - failures.length,
    failureCount: failures.length,
    commandNames,
    results,
  });
});

function logDiscordAdminFailure(message: string, error: unknown, context: LogContext) {
  if (error instanceof DiscordApiError) {
    logWarn(message, {
      ...context,
      discordStatus: error.status,
      discordCode: error.code,
      error: formatDiscordAdminError(error),
    });

    return;
  }

  logError(message, error, context);
}

function formatDiscordAdminError(error: unknown) {
  if (error instanceof DiscordApiError) {
    return `Discord API error ${error.status}.`;
  }

  return error instanceof Error ? error.message : String(error);
}
