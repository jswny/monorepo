import { defineDiscordTool } from "./definition";
import { Effect, Schema } from "effect";
import { PermissionFlagsBits } from "discord-api-types/v10";
import { isDiscordSnowflake } from "../discord/rest-routes";
import {
  GUILD_MEMBER_SEARCH_DEFAULT_LIMIT,
  GUILD_MEMBER_SEARCH_MAX_LIMIT,
  GUILD_MEMBER_SEARCH_MIN_LIMIT,
  clearNicknamePostfix,
  lookupGuildMember,
  setNicknamePostfix,
  searchGuildMembers,
} from "../nickname";
import type { NicknameEnv, NicknameRequestContext } from "../nickname";

const nicknameResponseSchema = Schema.Struct({
  ok: Schema.Boolean.annotate({ description: "Whether the nickname operation succeeded" }),
  action: Schema.Literals(["set", "cleared"]),
  guildId: Schema.optionalKey(Schema.String),
  callerUserId: Schema.optionalKey(Schema.String),
  targetUserId: Schema.optionalKey(Schema.String),
  oldNickname: Schema.optionalKey(Schema.String),
  baseNickname: Schema.optionalKey(Schema.String),
  postfix: Schema.optionalKey(Schema.String),
  convertedPostfix: Schema.optionalKey(Schema.String),
  newNickname: Schema.optionalKey(Schema.String),
  changed: Schema.optionalKey(Schema.Boolean),
  error: Schema.optionalKey(Schema.String),
});

const guildMemberSearchResponseSchema = Schema.Struct({
  ok: Schema.Boolean.annotate({ description: "Whether the guild member search succeeded" }),
  guildId: Schema.optionalKey(Schema.String),
  query: Schema.String,
  results: Schema.optionalKey(
    Schema.mutable(
      Schema.Array(
        Schema.Struct({
          id: Schema.String.annotate({ description: "Discord user ID" }),
          username: Schema.String,
          globalName: Schema.optionalKey(Schema.String),
          nickname: Schema.optionalKey(Schema.String),
          displayName: Schema.String,
          bot: Schema.Boolean,
        }),
      ),
    ),
  ),
  error: Schema.optionalKey(Schema.String),
});

type NicknameToolResponse = typeof nicknameResponseSchema.Type;

type GuildMemberSearchToolResponse = typeof guildMemberSearchResponseSchema.Type;

export function createNicknameTools(env: NicknameEnv, context: NicknameRequestContext) {
  return {
    searchGuildMembers: defineDiscordTool({
      recovery: "read",
      description:
        "Search for Discord guild members in the current server by username or nickname prefix. Use this to resolve a person's name into a Discord user ID before calling nickname or moderation tools. If there are multiple plausible matches, ask the user which member they meant.",
      input: Schema.Struct({
        query: Schema.String.check(Schema.isMinLength(1)).annotate({
          description: "Username or guild nickname prefix to search for",
        }),
        limit: Schema.Int.check(
          Schema.isGreaterThanOrEqualTo(GUILD_MEMBER_SEARCH_MIN_LIMIT),
          Schema.isLessThanOrEqualTo(GUILD_MEMBER_SEARCH_MAX_LIMIT),
        )
          .annotate({
            description: `Maximum number of matches to return, from ${GUILD_MEMBER_SEARCH_MIN_LIMIT} to ${GUILD_MEMBER_SEARCH_MAX_LIMIT} inclusive`,
          })
          .pipe(Schema.withDecodingDefaultKey(Effect.succeed(GUILD_MEMBER_SEARCH_DEFAULT_LIMIT))),
      }),
      execute: ({ query, limit }) => searchGuildMembers(env, context, query, limit),
      format: formatGuildMemberSearchOutput,
    }),
    getGuildMember: defineDiscordTool({
      recovery: "read",
      description:
        "Look up a member of the current Discord server by exact user ID. Use this when you already have an ID and need the member's current display name, username, or server nickname.",
      input: Schema.Struct({
        userId: Schema.String.check(
          Schema.makeFilter(
            (value) => isDiscordSnowflake(value) || "Expected a raw Discord user ID",
          ),
        ).annotate({ description: "Raw Discord user ID" }),
      }),
      execute: ({ userId }) => lookupGuildMember(env, context, userId),
    }),
    setNicknamePostfix: defineDiscordTool({
      recovery: "receiptedWrite",
      requiredPermission: PermissionFlagsBits.ManageNicknames,
      description:
        "Set or replace the managed Discord nickname postfix for a guild member. The tool preserves the member's base nickname and replaces any existing managed postfix with the requested postfix; it does not stack multiple postfixes. Requires the /c caller to have Discord's Manage Nicknames permission. targetUserId is required; use a raw Discord user ID. If the user provided a mention like <@123>, use 123. If the user provided a name, call searchGuildMembers first to resolve it.",
      input: Schema.Struct({
        targetUserId: Schema.String.check(Schema.isMinLength(1)).annotate({
          description: "Discord user ID to edit",
        }),
        postfix: Schema.String.check(Schema.isMinLength(1)).annotate({
          description:
            "The managed nickname postfix to set. Replaces any existing managed postfix while preserving the user's base nickname.",
        }),
      }),
      execute: ({ targetUserId, postfix }) =>
        setNicknamePostfix(env, context, targetUserId, postfix),
      format: formatNicknameOutput,
    }),
    clearNicknamePostfix: defineDiscordTool({
      recovery: "receiptedWrite",
      requiredPermission: PermissionFlagsBits.ManageNicknames,
      description:
        "Clear a Discord nickname postfix for a guild member. Requires the /c caller to have Discord's Manage Nicknames permission. targetUserId is required; use a raw Discord user ID. If the user provided a mention like <@123>, use 123. If the user provided a name, call searchGuildMembers first to resolve it.",
      input: Schema.Struct({
        targetUserId: Schema.String.check(Schema.isMinLength(1)).annotate({
          description: "Discord user ID to edit",
        }),
      }),
      execute: ({ targetUserId }) => clearNicknamePostfix(env, context, targetUserId),
      format: formatNicknameOutput,
    }),
  };
}

function formatGuildMemberSearchOutput(output: GuildMemberSearchToolResponse) {
  if (!output.ok) {
    return `Guild member search failed: ${output.error ?? "Unknown error."}`;
  }

  const results = output.results ?? [];

  if (results.length === 0) {
    return `No guild members matched "${output.query}".`;
  }

  return [
    `Guild member search results for "${output.query}": ${results.length}`,
    ...results.map((member) =>
      [
        `- displayName: ${member.displayName}`,
        `userId: ${member.id}`,
        `username: ${member.username}`,
        member.nickname ? `nickname: ${member.nickname}` : undefined,
        member.globalName ? `globalName: ${member.globalName}` : undefined,
        member.bot ? "bot: yes" : undefined,
      ]
        .filter(Boolean)
        .join("; "),
    ),
    "Final response guidance: if exactly one result is clearly the intended person, use userId for follow-up Discord tools. If multiple matches are plausible, ask the user to choose.",
  ].join("\n");
}

function formatNicknameOutput(output: NicknameToolResponse) {
  if (!output.ok) {
    return `Nickname ${output.action} failed: ${output.error ?? "Unknown error."}`;
  }

  const lines = [`Nickname postfix ${output.action}.`];

  if (output.targetUserId) {
    lines.push(`targetUserId: ${output.targetUserId}`);
  }

  if (output.oldNickname) {
    lines.push(`oldNickname: ${output.oldNickname}`);
  }

  if (output.baseNickname) {
    lines.push(`baseNickname: ${output.baseNickname}`);
  }

  if (output.postfix) {
    lines.push(`postfix: ${output.postfix}`);
  }

  if (output.convertedPostfix) {
    lines.push(`convertedPostfix: ${output.convertedPostfix}`);
  }

  if (output.newNickname) {
    lines.push(`newNickname: ${output.newNickname}`);
  }

  if (output.changed !== undefined) {
    lines.push(`changed: ${output.changed ? "yes" : "no"}`);
  }

  lines.push(
    "Final response guidance: briefly confirm the nickname result. Do not expose caller/guild internals unless the user explicitly asks for diagnostics.",
  );

  return lines.join("\n");
}
