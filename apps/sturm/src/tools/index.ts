import type { WorkspaceFsLike } from "@cloudflare/shell";
import type { ArtifactResolver, ResponseArtifact } from "../artifacts";
import type { ConsensusEnv } from "../consensus";
import type { DiscordMessageHistoryEnv } from "../discord-message-history";
import type { DiscordMessageToolContext } from "../discord/types";
import type { EmojiEnv, EmojiRequestContext } from "../emojis";
import type { ImageEnv } from "../images";
import type { NicknameRequestContext } from "../nickname";
import type { ScheduledTaskController } from "../scheduled-tasks";
import type { SearchEnv } from "../search";
import type { StickerEnv } from "../stickers";
import { createArchiveTools } from "./archive";
import { createArtifactTools } from "./artifacts";
import { createBrowserAutomationTools } from "./browser";
import { createDiscordMessageHistoryTools } from "./discord-message-history";
import { createDiscordMessageSearchTools } from "./discord-message-search";
import { createEmojiTools } from "./emojis";
import { createImageTools } from "./images";
import { createModerationTools } from "./moderation";
import { createNicknameTools } from "./nickname";
import { createSearchTools } from "./search";
import { createResearchTools } from "./research";
import { createScheduledTaskTools } from "./scheduled-tasks";
import { createStickerTools } from "./stickers";
import { createUserPromptTools } from "./user-prompts";
import type { UserPromptController } from "./user-prompts";

export type ToolEnv = SearchEnv &
  ConsensusEnv &
  DiscordMessageHistoryEnv &
  ImageEnv &
  EmojiEnv &
  StickerEnv;

export type ToolOptions = {
  discordRequest?: NicknameRequestContext & DiscordMessageToolContext & EmojiRequestContext;
  recentChannelBeforeMessageId?: string;
  discordBotUserId?: string;
  scheduledTasks?: ScheduledTaskController;
  userPrompts?: UserPromptController;
  workspace?: WorkspaceFsLike;
  resolveArtifact?: ArtifactResolver;
  onArtifactCreated?: (artifact: ResponseArtifact) => void | Promise<void>;
};

export function createDiscordTools(env: ToolEnv, options: ToolOptions = {}) {
  const discordToolContext = {
    ...(options.discordRequest ?? {}),
    app: {
      ...options.discordRequest?.app,
      botUserId: options.discordBotUserId ?? options.discordRequest?.app?.botUserId,
    },
  };

  const expressionContext = {
    ...(options.discordRequest ?? {}),
    resolveArtifact: options.resolveArtifact,
  };

  return {
    ...createArchiveTools(),
    ...createSearchTools(env),
    ...createResearchTools(env),
    ...createDiscordMessageHistoryTools(env, {
      ...discordToolContext,
      initialBeforeMessageId: options.recentChannelBeforeMessageId,
    }),
    ...createDiscordMessageSearchTools(env, discordToolContext),
    ...createNicknameTools(env, options.discordRequest ?? {}),
    ...createModerationTools(env, options.discordRequest ?? {}),
    ...createEmojiTools(env, expressionContext),
    ...createStickerTools(env, expressionContext),
    ...createScheduledTaskTools(options.scheduledTasks),
    ...createUserPromptTools(options.userPrompts),
    ...createImageTools(env, options),
    ...createArtifactTools(env, options.workspace, options),
  };
}

export { createBrowserAutomationTools };
