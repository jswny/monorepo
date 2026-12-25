import type { NflTeamCode } from "./team-codes";
import type { BuybackStatus, PoolResult, PoolSnapshot, PoolWeekEntry } from "./pool-data";
import { defaultPoolModelRules } from "../model/pool-model-rules.ts";
import type { RemainingTeamValue } from "../model/future-survival.ts";
import type { SurvivorPick } from "../model/survivor.ts";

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

export type PoolTeamAvailability = {
  week: number;
  uncertain_entries: number;
  entries: Array<{
    entry_id: string;
    display_name: string;
    used_teams: Array<NflTeamCode>;
    current_pick: NflTeamCode | null;
  }>;
};

export type PoolTeamAvailabilityResponse = PoolTeamAvailability & {
  data_may_be_stale: boolean;
  values: {
    from_week: number;
    through_week: number;
    forecast_may_be_stale: boolean;
    by_team: Partial<Record<NflTeamCode, SurvivorPick>>;
    by_entry: Record<string, RemainingTeamValue | null>;
  } | null;
};

type PoolEntryParticipation = {
  status: "certain" | "uncertain" | "out";
  buybackUnrecorded: boolean;
};

export function poolEntryParticipation(
  week: number,
  current: PoolWeekEntry | undefined,
  previousResult: PoolResult | undefined,
  lastRebuyLossWeek: number,
): PoolEntryParticipation {
  if (week === 1) {
    return { status: current ? "certain" : "out", buybackUnrecorded: false };
  }
  if (previousResult === "won") {
    return { status: "certain", buybackUnrecorded: false };
  }

  const canRebuy = week <= lastRebuyLossWeek + 1;
  if (previousResult === "lost" || previousResult === "tied") {
    if (!canRebuy || current?.buyback === "none") {
      return { status: "out", buybackUnrecorded: false };
    }
    const confirmed = current?.buyback === "confirmed";
    const currentPickImpliesBuyback = current?.buyback === "unrecorded" && Boolean(current.pick);
    return {
      status: confirmed || currentPickImpliesBuyback ? "certain" : "uncertain",
      buybackUnrecorded: !confirmed,
    };
  }

  if (!current && (previousResult === undefined || !canRebuy)) {
    return { status: "out", buybackUnrecorded: false };
  }
  // Once buybacks close, a current sheet listing is evidence of participation.
  const certain = !canRebuy || (previousResult === "pending" && current?.buyback === "confirmed");
  return { status: certain ? "certain" : "uncertain", buybackUnrecorded: false };
}

/** List confirmed participants who have yet to lose or tie their latest pick. */
export function getPoolTeamAvailability(snapshot: PoolSnapshot): PoolTeamAvailability {
  const latest = snapshot.weeks.at(-1);
  if (!latest) {
    throw new Error("Pool snapshot has no weeks");
  }
  const previous = snapshot.weeks.find((week) => week.week === latest.week - 1);
  const currentById = new Map(latest.entries.map((entry) => [entry.entry_id, entry]));
  const previousById = new Map(previous?.entries.map((entry) => [entry.entry_id, entry]));
  const entries: PoolTeamAvailability["entries"] = [];
  let uncertainEntries = 0;

  for (const entryId of new Set([...currentById.keys(), ...previousById.keys()])) {
    const current = currentById.get(entryId);
    const prior = previousById.get(entryId);
    if (current?.result === "lost" || current?.result === "tied") {
      continue;
    }
    const { status } = poolEntryParticipation(
      latest.week,
      current,
      prior?.result,
      defaultPoolModelRules.last_rebuy_loss_week,
    );
    if (status === "uncertain") {
      uncertainEntries++;
    }
    if (status !== "certain") {
      continue;
    }
    const usedTeams = observedPoolPicks(snapshot, entryId)
      .filter(({ week, result }) => week < latest.week || result === "won")
      .map(({ team }) => team);
    entries.push({
      entry_id: entryId,
      display_name: current?.display_name ?? prior?.display_name ?? entryId,
      used_teams: [...new Set(usedTeams)],
      current_pick: current?.result === "pending" ? current.pick : null,
    });
  }

  return {
    week: latest.week,
    uncertain_entries: uncertainEntries,
    entries: entries.sort((a, b) => a.display_name.localeCompare(b.display_name)),
  };
}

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
