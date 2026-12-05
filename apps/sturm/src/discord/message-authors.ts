import { Effect } from "effect";
import { getGuildMember } from "./api";
import type { DiscordApiEnv } from "./api";
import { resolveDiscordMemberDisplayName } from "./display-name";
import type { DiscordChannelMessage } from "./message-format";
import type { DiscordUserIdentitySnapshot } from "./types";

export const resolveDiscordMessageAuthorDisplayNames = Effect.fn(
  "resolveDiscordMessageAuthorDisplayNames",
)(function* (
  env: DiscordApiEnv,
  guildId: string | undefined,
  messages: ReadonlyArray<DiscordChannelMessage>,
  maxWaitMs: number,
  knownAuthor?: DiscordUserIdentitySnapshot,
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

  const results = yield* Effect.forEach(
    authorIds,
    (authorId) =>
      knownAuthor?.id === authorId && knownAuthor.displayName
        ? Effect.succeed([authorId, knownAuthor.displayName] as const)
        : getGuildMember(env, guildId, authorId, { maxWaitMs }).pipe(
            Effect.map((member) => [authorId, resolveDiscordMemberDisplayName(member)] as const),
            Effect.catch(() => Effect.undefined),
          ),
    { concurrency: "unbounded" },
  );

  return new Map(results.filter((entry) => entry !== undefined));
});
