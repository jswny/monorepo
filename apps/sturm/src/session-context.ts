// Bound the prefix to approximately 2,000 tokens and keep whole memory records.
const MAX_GUILD_MEMORY_CHARACTERS = 8000;

export function formatGuildMemoryPrompt(guildMemory: string) {
  const memory = guildMemory.trim();
  const end =
    memory.length > MAX_GUILD_MEMORY_CHARACTERS
      ? memory.lastIndexOf("\n", MAX_GUILD_MEMORY_CHARACTERS)
      : memory.length;
  return end > 0 ? `<guild_memory>\n${memory.slice(0, end)}\n</guild_memory>` : undefined;
}

export function formatDiscordTurnContext(runtimeContext: string, now = new Date()) {
  return [
    "Discord context for the following request:",
    runtimeContext.trim(),
    `current_timestamp_utc: ${now.toISOString()}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}
