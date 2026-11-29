import type { NflTeamCode } from "./team-codes";
import type { BuybackStatus, PoolResult, PoolSnapshot } from "./pool-data";

export type PoolEntryOption = {
  entry_id: string;
  display_name: string;
  listed_in_latest_week: boolean;
  current_week_pick: NflTeamCode | null;
  used_teams: Array<NflTeamCode>;
};

export type PoolEntryProfile = PoolEntryOption & {
  past_picks: Array<{ week: number; team: NflTeamCode; result: PoolResult }>;
  current_pick: { week: number; team: NflTeamCode } | null;
  latest_buyback: BuybackStatus | null;
  retrieved_at: string;
};

export function observedPoolPicks(
  snapshot: PoolSnapshot,
  entryId: string,
): PoolEntryProfile["past_picks"] {
  const byWeek = new Map<number, PoolEntryProfile["past_picks"][number]>();
  for (const week of snapshot.weeks) {
    const entry = week.entries.find((item) => item.entry_id === entryId);
    if (entry?.pick) {
      byWeek.set(week.week, { week: week.week, team: entry.pick, result: entry.result });
    }
    for (const history of entry?.historical_picks ?? []) {
      if (!byWeek.has(history.week)) {
        byWeek.set(history.week, {
          week: history.week,
          team: history.team,
          result:
            snapshot.weeks
              .find((item) => item.week === history.week)
              ?.entries.find((item) => item.entry_id === entryId)?.result ?? "pending",
        });
      }
    }
  }
  return [...byWeek.values()].sort((a, b) => a.week - b.week);
}

/** Only entry labels are listed; payment columns never enter the pool snapshot. */
export function listPoolEntries(snapshot: PoolSnapshot): Array<PoolEntryOption> {
  const names = new Map<string, string>();
  for (const week of snapshot.weeks) {
    for (const entry of week.entries) {
      names.set(entry.entry_id, entry.display_name ?? entry.entry_id);
    }
  }
  const current = snapshot.weeks.at(-1);
  const latest = new Map(current?.entries.map((entry) => [entry.entry_id, entry]) ?? []);
  return [...names]
    .map(([entry_id, display_name]) => ({
      entry_id,
      display_name,
      listed_in_latest_week: latest.has(entry_id),
      current_week_pick: latest.get(entry_id)?.pick ?? null,
      used_teams: [
        ...new Set(
          observedPoolPicks(snapshot, entry_id)
            .filter((pick) => pick.week < (current?.week ?? 1))
            .map((pick) => pick.team),
        ),
      ],
    }))
    .sort((a, b) => a.display_name.localeCompare(b.display_name));
}

/** Completed weeks are used; an unfinished latest-week pick is a preview. */
export function getPoolEntry(snapshot: PoolSnapshot, entryId: string): PoolEntryProfile | null {
  const option = listPoolEntries(snapshot).find((entry) => entry.entry_id === entryId);
  const latest = snapshot.weeks.at(-1);
  if (!option || !latest) {
    return null;
  }
  const latestComplete = latest.entries.every((entry) => entry.result !== "pending");
  const past_picks = observedPoolPicks(snapshot, entryId);
  let current_pick: PoolEntryProfile["current_pick"] = null;
  const currentEntry = latest.entries.find((entry) => entry.entry_id === entryId);
  if (currentEntry?.pick && !latestComplete && currentEntry.result === "pending") {
    current_pick = { week: latest.week, team: currentEntry.pick };
    const index = past_picks.findIndex((pick) => pick.week === latest.week);
    if (index >= 0) {
      past_picks.splice(index, 1);
    }
  }
  return {
    ...option,
    used_teams: [...new Set(past_picks.map((pick) => pick.team))],
    past_picks,
    current_pick,
    latest_buyback: latest.entries.find((entry) => entry.entry_id === entryId)?.buyback ?? null,
    retrieved_at: snapshot.retrieved_at,
  };
}
