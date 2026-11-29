import { AgentContextProvider } from "agents/experimental/memory/session";
import type { Session, SqlProvider } from "agents/experimental/memory/session";
import { GUILD_MEMORY_CONTEXT_FORMAT_REVISION } from "./guild-memory-formatter";
import { createBaseSystemPrompt, createRuntimeSystemPrompt } from "./prompts";

export const GUILD_MEMORY_CONTEXT_LABEL = "guild_memory";

export const GUILD_MEMORY_CONTEXT_DESCRIPTION =
  "Read-only durable memory shared by Sturm across all channels in this Discord guild. It contains concise, stable, reusable guild context, including casual server lore, running jokes, and friend-server banter. Treat subjective or teasing claims about people as user-provided lore rather than verified facts.";

export const GUILD_MEMORY_CONTEXT_MAX_TOKENS = 2000;

const SESSION_CONTEXT_PROMPT_RENDERER_NAME = "sturm-session-context-prompt";

const SESSION_CONTEXT_PROMPT_STORAGE_KEY = `session-context-prompt:${stableHash(
  JSON.stringify({
    rendererName: SESSION_CONTEXT_PROMPT_RENDERER_NAME,
    guildMemoryContextFormatRevision: GUILD_MEMORY_CONTEXT_FORMAT_REVISION,
    contexts: [
      {
        label: GUILD_MEMORY_CONTEXT_LABEL,
        description: GUILD_MEMORY_CONTEXT_DESCRIPTION,
        maxTokens: GUILD_MEMORY_CONTEXT_MAX_TOKENS,
        writable: false,
      },
    ],
  }),
)}`;

const GUILD_MEMORY_PROMPT_REVISION_KEY = `guild-memory-prompt-revision:${GUILD_MEMORY_CONTEXT_FORMAT_REVISION}`;

type RevisionedMemoryProvider = {
  getCurrentRevision(): Promise<number>;
  getLastReadRevision(): number | undefined;
};

export function createSessionContextPromptProvider(agent: SqlProvider) {
  return new AgentContextProvider(agent, SESSION_CONTEXT_PROMPT_STORAGE_KEY);
}

export async function getFreshSessionContextPrompt(
  session: Session,
  storage: DurableObjectStorage,
  provider: RevisionedMemoryProvider | undefined,
) {
  if (!provider) {
    return session.freezeSystemPrompt();
  }

  const currentRevision = await provider.getCurrentRevision();

  const cachedRevision = await storage.get<number>(GUILD_MEMORY_PROMPT_REVISION_KEY);

  if (cachedRevision === currentRevision) {
    return session.freezeSystemPrompt();
  }

  const prompt = await session.refreshSystemPrompt();
  await storage.put(
    GUILD_MEMORY_PROMPT_REVISION_KEY,
    provider.getLastReadRevision() ?? currentRevision,
  );

  return prompt;
}

export function createDiscordThinkSystemPrompt(sessionContext: string, runtimeContext?: string) {
  const sections = [createBaseSystemPrompt()];
  const trimmedSessionContext = sessionContext.trim();

  if (trimmedSessionContext) {
    sections.push(trimmedSessionContext);
  }
  const trimmedRuntimeContext = runtimeContext?.trim();

  if (trimmedRuntimeContext) {
    sections.push(trimmedRuntimeContext);
  }
  sections.push(createRuntimeSystemPrompt());

  return sections.join("\n\n");
}

function stableHash(input: string) {
  let hash = 0x81_1c_9d_c5;

  for (let index = 0; index < input.length; index++) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01_00_01_93);
  }

  return (hash >>> 0).toString(36);
}
