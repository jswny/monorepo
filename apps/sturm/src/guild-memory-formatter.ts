import type { GuildMemoryRecord } from "./memory";

// Increment whenever formatGuildMemoryContext changes its model-facing contract.
export const GUILD_MEMORY_CONTEXT_FORMAT_REVISION = 2;

export function formatGuildMemoryContext(records: Array<GuildMemoryRecord>) {
  const sections = [
    formatRecordGroup(
      "Guild facts",
      records.filter((record) => record.kind === "guild"),
    ),
    formatRecordGroup(
      "User facts",
      records.filter((record) => record.kind === "user"),
    ),
    formatRecordGroup(
      "Relationship facts",
      records.filter((record) => record.kind === "relationship"),
    ),
  ].filter(Boolean);

  return sections.join("\n\n");
}

export function formatGuildMemoryReflectionContext(records: Array<GuildMemoryRecord>) {
  if (records.length === 0) {
    return "records: []";
  }

  return [
    "records:",
    ...records.map((record) =>
      JSON.stringify({
        memoryId: record.memoryId,
        kind: record.kind,
        subjectUserIds: record.subjectUserIds,
        assertedByUserId: record.assertedByUserId,
        content: record.content,
      }),
    ),
  ].join("\n");
}

function formatRecordGroup(title: string, records: Array<GuildMemoryRecord>) {
  if (records.length === 0) {
    return "";
  }

  return [title, ...records.map((record) => `- ${formatRecord(record)}`)].join("\n");
}

function formatRecord(record: GuildMemoryRecord) {
  const provenance = record.assertedByUserId
    ? ` (assertedByDiscordUserId: ${record.assertedByUserId})`
    : "";

  if (record.kind === "user") {
    return `discordUserId ${record.subjectUserIds[0]}: ${record.content}${provenance}`;
  }

  if (record.kind === "relationship") {
    return `discordUserIds ${record.subjectUserIds.join(", ")}: ${record.content}${provenance}`;
  }

  return `${record.content}${provenance}`;
}
