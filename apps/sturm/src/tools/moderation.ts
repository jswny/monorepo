import { defineDiscordTool } from "./definition";
import { Schema } from "effect";
import { PermissionFlagsBits } from "discord-api-types/v10";
import {
  MODERATION_REASON_MAX_CHARS,
  MODERATION_REASON_MIN_CHARS,
  muteGuildMember,
  unmuteGuildMember,
} from "../moderation";
import type { ModerationEnv, ModerationRequestContext } from "../moderation";

const MIN_TEMPORARY_MUTE_SECONDS = 60;
const MAX_TEMPORARY_MUTE_DAYS = 28;
const MAX_TEMPORARY_MUTE_SECONDS = MAX_TEMPORARY_MUTE_DAYS * 24 * 60 * 60;
const TEMPORARY_MUTE_DURATION_DESCRIPTION = `Temporary mute duration in seconds, from ${MIN_TEMPORARY_MUTE_SECONDS} to ${MAX_TEMPORARY_MUTE_SECONDS} inclusive (${MAX_TEMPORARY_MUTE_DAYS} days). If the user did not specify a duration, choose an appropriate value within this range based on the request and reason.`;
const MODERATION_REASON_DESCRIPTION = `Short justification, from ${MODERATION_REASON_MIN_CHARS} to ${MODERATION_REASON_MAX_CHARS} characters`;

const moderationResponseFields = {
  ok: Schema.Boolean,
  guildId: Schema.optionalKey(Schema.String),
  callerUserId: Schema.optionalKey(Schema.String),
  targetUserId: Schema.optionalKey(Schema.String),
  targetDisplayName: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
};

const muteResponseSchema = Schema.Struct({
  ...moderationResponseFields,
  ok: moderationResponseFields.ok.annotate({ description: "Whether the temporary mute succeeded" }),
  action: Schema.Literal("muted"),
  durationSeconds: Schema.optionalKey(Schema.Int),
  communicationDisabledUntil: Schema.optionalKey(Schema.String),
});

const unmuteResponseSchema = Schema.Struct({
  ...moderationResponseFields,
  ok: moderationResponseFields.ok.annotate({ description: "Whether the unmute succeeded" }),
  action: Schema.Literal("unmuted"),
});

type MuteToolResponse = typeof muteResponseSchema.Type;

type UnmuteToolResponse = typeof unmuteResponseSchema.Type;

export function createModerationTools(env: ModerationEnv, context: ModerationRequestContext) {
  return {
    muteGuildMember: defineDiscordTool({
      recovery: "receiptedWrite",
      requiredPermission: PermissionFlagsBits.ModerateMembers,
      description: `Temporarily mute, also called timeout, a Discord guild member. Requires the /c caller to have Discord's Moderate Members permission. targetUserId is required; use a raw Discord user ID. If the user provided a mention like <@123>, use 123. If the user provided a name, call searchGuildMembers first to resolve it. If the user did not specify a duration, choose an appropriate duration from ${MIN_TEMPORARY_MUTE_SECONDS} to ${MAX_TEMPORARY_MUTE_SECONDS} seconds inclusive (${MAX_TEMPORARY_MUTE_DAYS} days) based on the request and reason.`,
      input: Schema.Struct({
        targetUserId: Schema.String.check(Schema.isMinLength(1)).annotate({
          description: "Discord user ID to mute",
        }),
        durationSeconds: Schema.Int.check(
          Schema.isGreaterThanOrEqualTo(MIN_TEMPORARY_MUTE_SECONDS),
          Schema.isLessThanOrEqualTo(MAX_TEMPORARY_MUTE_SECONDS),
        ).annotate({ description: TEMPORARY_MUTE_DURATION_DESCRIPTION }),
        reason: Schema.String.check(
          Schema.isMinLength(MODERATION_REASON_MIN_CHARS),
          Schema.isMaxLength(MODERATION_REASON_MAX_CHARS),
        ).annotate({ description: MODERATION_REASON_DESCRIPTION }),
      }),
      execute: ({ targetUserId, durationSeconds, reason }) =>
        muteGuildMember(env, context, targetUserId, durationSeconds, reason),
      format: formatMuteOutput,
    }),
    unmuteGuildMember: defineDiscordTool({
      recovery: "receiptedWrite",
      requiredPermission: PermissionFlagsBits.ModerateMembers,
      description:
        "Remove an active Discord temporary mute, also called a timeout, from a guild member. This only clears Discord's communication timeout; it does not change roles or channel-specific permission overwrites. Requires the /c caller to have Discord's Moderate Members permission. targetUserId is required; use a raw Discord user ID. If the user provided a mention like <@123>, use 123. If the user provided a name, call searchGuildMembers first to resolve it.",
      input: Schema.Struct({
        targetUserId: Schema.String.check(Schema.isMinLength(1)).annotate({
          description: "Discord user ID to unmute",
        }),
        reason: Schema.String.check(
          Schema.isMinLength(MODERATION_REASON_MIN_CHARS),
          Schema.isMaxLength(MODERATION_REASON_MAX_CHARS),
        ).annotate({ description: MODERATION_REASON_DESCRIPTION }),
      }),
      execute: ({ targetUserId, reason }) => unmuteGuildMember(env, context, targetUserId, reason),
      format: formatUnmuteOutput,
    }),
  };
}

function formatMuteOutput(output: MuteToolResponse) {
  if (!output.ok) {
    return `Temporary mute failed: ${output.error ?? "Unknown error."}`;
  }

  const lines = ["Temporary mute applied."];

  if (output.targetDisplayName) {
    lines.push(`targetDisplayName: ${output.targetDisplayName}`);
  }

  if (output.targetUserId) {
    lines.push(`targetUserId: ${output.targetUserId}`);
  }

  if (output.durationSeconds) {
    lines.push(`durationSeconds: ${output.durationSeconds}`);
  }

  if (output.communicationDisabledUntil) {
    lines.push(`communicationDisabledUntil: ${output.communicationDisabledUntil}`);
  }

  if (output.reason) {
    lines.push(`reason: ${output.reason}`);
  }
  lines.push(
    "Final response guidance: briefly confirm the moderation result. Do not expose caller/guild internals unless the user explicitly asks for diagnostics.",
  );

  return lines.join("\n");
}

function formatUnmuteOutput(output: UnmuteToolResponse) {
  if (!output.ok) {
    return `Unmute failed: ${output.error ?? "Unknown error."}`;
  }

  const lines = ["Temporary mute removed."];

  if (output.targetDisplayName) {
    lines.push(`targetDisplayName: ${output.targetDisplayName}`);
  }

  if (output.targetUserId) {
    lines.push(`targetUserId: ${output.targetUserId}`);
  }

  if (output.reason) {
    lines.push(`reason: ${output.reason}`);
  }
  lines.push(
    "Final response guidance: briefly confirm the moderation result. Do not expose caller/guild internals unless the user explicitly asks for diagnostics.",
  );

  return lines.join("\n");
}
