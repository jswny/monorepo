import { readByteChunk } from "./response-chunk.ts";
import { parseXlsxWorkbook } from "./xlsx-workbook.ts";
import type { WorkbookSheet } from "./xlsx-workbook.ts";
import { fromPoolTeamName } from "./team-codes.ts";
import type { NflTeamCode } from "./team-codes.ts";
import { defaultPoolModelRules } from "../model/pool-model-rules.ts";

const MAX_WORKBOOK_BYTES = 2_000_000;

export type PoolResult = "won" | "lost" | "tied" | "pending";
export type BuybackStatus = "confirmed" | "uncertain" | "unrecorded" | "none";

export type PoolWeekEntry = {
  entry_id: string;
  // Other pool adapters may omit the display label.
  display_name?: string;
  pick: NflTeamCode | null;
  pick_source?: "sheet" | "autopick" | "history" | "user";
  historical_picks?: Array<{ week: number; team: NflTeamCode }>;
  result: PoolResult;
  buyback: BuybackStatus;
};

export type PoolWeek = { week: number; entries: Array<PoolWeekEntry> };

export type PoolSnapshot = {
  retrieved_at: string;
  weeks: Array<PoolWeek>;
  history_conflicts?: number;
};

export type PoolSummary = {
  latest_week: number;
  latest_week_complete: boolean;
  entries_listed: number;
  current_week_survived: number;
  current_week_eliminated: number;
  current_week_pending: number;
  confirmed_continuing: number;
  buyback_unresolved: number;
  picks_recorded: number;
  last_completed_week: number | null;
  last_week_wins: number | null;
  last_week_losses_or_ties: number | null;
  retrieved_at: string;
};

function buybackOf(value: string): BuybackStatus {
  const text = value.trim().toLowerCase();
  if (text === "yes") {
    return "confirmed";
  }
  if (!text) {
    return "unrecorded";
  }
  if (text === "???" || text === "?") {
    return "uncertain";
  }
  return text === "no" ? "none" : "uncertain";
}

/** Convert this pool's weekly workbook tabs to the source-independent pool format. */
export function poolSnapshotFromWorkbook(
  sheets: ReadonlyArray<WorkbookSheet>,
  now = new Date(),
): PoolSnapshot {
  const weeks: Array<PoolWeek> = [];
  for (const sheet of sheets) {
    const match = /^Week\s+(\d+)$/i.exec(sheet.name.trim());
    if (!match) {
      continue;
    }
    const week = Number(match[1]);
    if (
      !Number.isInteger(week) ||
      week < 1 ||
      week > 18 ||
      weeks.some((item) => item.week === week)
    ) {
      throw new Error("Pool workbook has a duplicate or invalid week tab");
    }
    const [header, ...rows] = sheet.rows;
    const columns = ["Name", "Pick", "Buy Back?"].map(
      (name) =>
        header?.findIndex((value) => value?.trim().toLowerCase() === name.toLowerCase()) ?? -1,
    );
    const buybackPossible = week > 1 && week <= defaultPoolModelRules.last_rebuy_loss_week + 1;
    if (columns[0] < 0) {
      throw new Error(`Week ${week} is missing the Name column`);
    }
    if (columns[1] < 0) {
      throw new Error(`Week ${week} is missing the Pick column`);
    }
    if (buybackPossible && columns[2] < 0) {
      throw new Error(`Week ${week} is missing the Buy Back? column`);
    }
    const historyColumns = header.flatMap((value, index) => {
      const match = /^Week\s+(\d+)$/i.exec(value?.trim() ?? "");
      const priorWeek = Number(match?.[1]);
      return match && priorWeek >= 1 && priorWeek < week ? [{ week: priorWeek, index }] : [];
    });
    const entries: Array<PoolWeekEntry> = [];
    const seen = new Set<string>();
    for (const row of rows) {
      const name = row[columns[0]]?.trim();
      if (!name) {
        continue;
      }
      const entry_id = name.replaceAll(/\s+/g, " ").toLowerCase();
      if (seen.has(entry_id)) {
        throw new Error(`Week ${week} has a duplicate entry`);
      }
      seen.add(entry_id);
      const rawPick = row[columns[1]]?.trim() ?? "";
      const historical_picks = historyColumns.flatMap(({ week: priorWeek, index }) => {
        const value = row[index]?.trim();
        return value
          ? [{ week: priorWeek, team: fromPoolTeamName(value.replace(/\s*\*AUTOPICK\*\s*$/i, "")) }]
          : [];
      });
      entries.push({
        entry_id,
        display_name: name,
        pick: rawPick ? fromPoolTeamName(rawPick.replace(/\s*\*AUTOPICK\*\s*$/i, "")) : null,
        ...(rawPick && {
          pick_source: /\*AUTOPICK\*$/i.test(rawPick) ? ("autopick" as const) : ("sheet" as const),
        }),
        ...(historical_picks.length && { historical_picks }),
        result: "pending",
        // On Week N this column records buyback after Week N-1, not a Week N result.
        buyback: buybackPossible ? buybackOf(row[columns[2]] ?? "") : "none",
      });
    }
    if (entries.length) {
      weeks.push({ week, entries });
    }
  }
  weeks.sort((a, b) => a.week - b.week);
  if (!weeks.length || weeks[0].week !== 1) {
    throw new Error("Pool workbook has no Week 1 entries");
  }
  let history_conflicts = 0;
  for (const later of weeks) {
    for (const entry of later.entries) {
      for (const observation of entry.historical_picks ?? []) {
        const earlier = weeks
          .find((item) => item.week === observation.week)
          ?.entries.find((item) => item.entry_id === entry.entry_id);
        if (!earlier) {
          continue;
        }
        if (!earlier.pick) {
          earlier.pick = observation.team;
          earlier.pick_source = "history";
        } else if (earlier.pick !== observation.team) {
          history_conflicts++;
        }
      }
    }
  }
  return { retrieved_at: now.toISOString(), weeks, history_conflicts };
}

/** Aggregate only non-identifying facts for the public API. */
export function summarizePool(snapshot: PoolSnapshot): PoolSummary {
  const current = snapshot.weeks.at(-1);
  if (!current) {
    throw new Error("Pool snapshot has no weeks");
  }
  const latestWeekComplete = current.entries.every((entry) => entry.result !== "pending");
  const previous = snapshot.weeks.find((week) => week.week === current.week - 1);
  const previousByEntry = new Map(previous?.entries.map((entry) => [entry.entry_id, entry]) ?? []);
  let confirmed = 0;
  let unresolved = 0;
  if (latestWeekComplete) {
    confirmed = current.entries.filter((entry) => entry.result === "won").length;
  } else {
    for (const entry of current.entries) {
      if (!previous) {
        confirmed++;
        continue;
      }
      const prior = previousByEntry.get(entry.entry_id);
      if (prior?.result === "won" || entry.buyback === "confirmed") {
        confirmed++;
      } else if (entry.buyback === "uncertain" || entry.buyback === "unrecorded") {
        unresolved++;
      }
    }
  }
  const completeWeek = latestWeekComplete
    ? current
    : previous?.entries.every((entry) => entry.result !== "pending")
      ? previous
      : null;
  return {
    latest_week: current.week,
    latest_week_complete: latestWeekComplete,
    entries_listed: current.entries.length,
    current_week_survived: current.entries.filter((entry) => entry.result === "won").length,
    current_week_eliminated: current.entries.filter(
      (entry) => entry.result === "lost" || entry.result === "tied",
    ).length,
    current_week_pending: current.entries.filter((entry) => entry.result === "pending").length,
    confirmed_continuing: confirmed,
    buyback_unresolved: unresolved,
    picks_recorded: current.entries.filter((entry) => entry.pick).length,
    last_completed_week: completeWeek?.week ?? null,
    last_week_wins: completeWeek
      ? completeWeek.entries.filter((entry) => entry.result === "won").length
      : null,
    last_week_losses_or_ties: completeWeek
      ? completeWeek.entries.filter((entry) => entry.result === "lost" || entry.result === "tied")
          .length
      : null,
    retrieved_at: snapshot.retrieved_at,
  };
}

/** The source is an XLSX export URL; other pool adapters can return PoolSnapshot. */
export async function fetchPoolWorkbook(url: string, now = new Date()): Promise<PoolSnapshot> {
  if (new URL(url).protocol !== "https:") {
    throw new Error("Pool workbook URL must use HTTPS");
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) {
    throw new Error(`Pool workbook returned ${response.status}`);
  }
  const length = Number(response.headers.get("content-length"));
  if (length > MAX_WORKBOOK_BYTES) {
    throw new Error("Pool workbook is too large");
  }
  if (!response.body) {
    throw new Error("Pool workbook returned no body");
  }
  const reader: ReadableStreamDefaultReader<unknown> = response.body.getReader();
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  try {
    while (true) {
      const value = await readByteChunk(reader);
      if (value === undefined) {
        break;
      }
      total += value.byteLength;
      if (total > MAX_WORKBOOK_BYTES) {
        await reader.cancel();
        throw new Error("Pool workbook is too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return poolSnapshotFromWorkbook(parseXlsxWorkbook(bytes), now);
}
