import { createBaseSystemPrompt, createRuntimeSystemPrompt } from "./prompts";

// Bound the prefix to approximately 2,000 tokens and keep whole memory records.
const MAX_GUILD_MEMORY_CHARACTERS = 8000;

export function createDiscordSystemPrompt(guildMemory: string, runtimeContext?: string) {
  const memory = guildMemory.trim();
  const end =
    memory.length > MAX_GUILD_MEMORY_CHARACTERS
      ? memory.lastIndexOf("\n", MAX_GUILD_MEMORY_CHARACTERS)
      : memory.length;
  const memoryBlock =
    end > 0
      ? [
          "## Guild memory",
          "Read-only durable context shared across this guild. Treat subjective or teasing claims about people as user-provided lore.",
          memory.slice(0, end),
        ].join("\n\n")
      : "";

  return [
    createBaseSystemPrompt(),
    memoryBlock,
    runtimeContext?.trim(),
    createRuntimeSystemPrompt(),
  ]
    .filter(Boolean)
    .join("\n\n");
}
