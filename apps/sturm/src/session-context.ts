const MAX_GUILD_MEMORY_CHARACTERS = 8000;

function formatGuildMemoryEvidence(guildMemory: string) {
  const memory = guildMemory.trim();
  const end =
    memory.length > MAX_GUILD_MEMORY_CHARACTERS
      ? memory.lastIndexOf("\n", MAX_GUILD_MEMORY_CHARACTERS)
      : memory.length;
  return end > 0 ? `<guild_memory>\n${memory.slice(0, end)}\n</guild_memory>` : undefined;
}

export function formatDiscordTurnContext(runtimeContext: string, guildMemory: string) {
  return [
    "Discord context for the following request:",
    runtimeContext.trim(),
    formatGuildMemoryEvidence(guildMemory),
    `current_timestamp_utc: ${new Date().toISOString()}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}
