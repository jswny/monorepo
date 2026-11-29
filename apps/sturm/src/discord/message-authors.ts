import { getGuildMember } from "./api";
import type { DiscordApiEnv } from "./api";
import { resolveDiscordMemberDisplayName } from "./display-name";
import type { DiscordChannelMessage } from "./message-format";

export async function resolveDiscordMessageAuthorDisplayNames(
  env: DiscordApiEnv,
  guildId: string | undefined,
  messages: ReadonlyArray<DiscordChannelMessage>,
  maxWaitMs: number,
) {
  if (!guildId) {
    return new Map<string, string>();
  }

  const authorIds = new Set<string>();

  for (const message of messages) {
    if (!message.webhook_id) {
      authorIds.add(message.author.id);
    }
  }

  const results = await Promise.all(
    [...authorIds].map(async (authorId) => {
      try {
        const member = await getGuildMember(env, guildId, authorId, {
          maxWaitMs,
        });

        return [authorId, resolveDiscordMemberDisplayName(member)] as const;
      } catch {
        return undefined;
      }
    }),
  );

  return new Map(results.filter((entry) => entry !== undefined));
}
