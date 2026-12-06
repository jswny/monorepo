import { formatDiscordMessageForSnapshot, isSturmMessage } from "./message-format";
import type { LiveDiscordChannelSnapshot } from "./live-channel-snapshot";

const LIVE_CHANNEL_SNAPSHOT_MAX_CHARS = 6000;

export type FormattedLiveDiscordChannelSnapshot = {
  text: string;
  oldestVisibleMessageId?: string;
  newestVisibleNonSturmMessageId?: string;
};

export function formatLiveDiscordChannelSnapshot(
  snapshot: LiveDiscordChannelSnapshot | undefined,
): FormattedLiveDiscordChannelSnapshot {
  if (!snapshot) {
    return { text: "" };
  }

  const { messages, formatContext, reachedMessageLimit } = snapshot;
  const entries = messages
    .map((message) => {
      const entry = formatDiscordMessageForSnapshot(message, formatContext);

      return entry
        ? {
            ...entry,
            isSturm: isSturmMessage(message, formatContext.app),
          }
        : undefined;
    })
    .filter((entry) => entry !== undefined)
    .reverse();

  if (entries.length === 0) {
    return { text: "Live Discord channel view: no visible recent messages in this window." };
  }

  const header = [
    "Live Discord channel view (fetched at turn time):",
    "Messages are in Discord channel order, oldest to newest. Timestamps are ISO 8601 UTC.",
  ].join("\n");

  let keptEntries = entries;
  let block = render();
  while (block.length > LIVE_CHANNEL_SNAPSHOT_MAX_CHARS && keptEntries.length > 1) {
    keptEntries = keptEntries.slice(1);
    block = render();
  }

  function render() {
    const earlierNotice =
      reachedMessageLimit || keptEntries.length < entries.length
        ? "Earlier messages may be outside this window."
        : "";
    return [header, earlierNotice, ...keptEntries.map((entry) => entry.text)]
      .filter(Boolean)
      .join("\n");
  }

  return {
    text: limitText(block, LIVE_CHANNEL_SNAPSHOT_MAX_CHARS),
    oldestVisibleMessageId: keptEntries[0]?.id,
    newestVisibleNonSturmMessageId: findNewestNonSturmMessageId(keptEntries),
  };
}

function findNewestNonSturmMessageId(entries: Array<{ id: string; isSturm: boolean }>) {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];

    if (entry && !entry.isSturm) {
      return entry.id;
    }
  }

  return undefined;
}

function limitText(text: string, maxLength: number) {
  if (text.length <= maxLength) {
    return text;
  }

  const notice = "\n[Discord channel view truncated]";
  return `${text.slice(0, maxLength - notice.length).trimEnd()}${notice}`;
}
