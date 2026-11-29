import type { GameRecord } from "./game-data.ts";
import { observedPoolPicks } from "./pool-entries.ts";
import type { PoolSnapshot } from "./pool-data.ts";
import { parseTeamCode } from "./team-codes.ts";
import type { NflTeamCode } from "./team-codes.ts";

export type KnownCurrentPick = { entry_id: string; team: NflTeamCode };
type KnownPickResult = { pool: PoolSnapshot; applied: Array<KnownCurrentPick> };

export class InvalidKnownPick extends Error {}

export function parseKnownCurrentPicks(raw: string | undefined): Array<KnownCurrentPick> {
  if (raw === undefined) {
    return [];
  }
  if (raw.length > 4096) {
    throw new InvalidKnownPick("Too many known picks");
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new InvalidKnownPick("known_picks must be a JSON array");
  }
  if (!Array.isArray(value) || value.length > 12) {
    throw new InvalidKnownPick("known_picks must contain at most 12 entries");
  }
  const seen = new Set<string>();
  return value
    .map((item: unknown) => {
      if (!item || typeof item !== "object" || !("entry_id" in item) || !("team" in item)) {
        throw new InvalidKnownPick("Invalid known pick");
      }
      const { entry_id, team } = item;
      if (
        typeof entry_id !== "string" ||
        !entry_id.trim() ||
        entry_id.length > 150 ||
        typeof team !== "string"
      ) {
        throw new InvalidKnownPick("Invalid known pick");
      }
      const id = entry_id.trim().replaceAll(/\s+/g, " ").toLowerCase();
      if (seen.has(id)) {
        throw new InvalidKnownPick(`Duplicate known pick for ${id}`);
      }
      seen.add(id);
      try {
        return { entry_id: id, team: parseTeamCode(team) };
      } catch {
        throw new InvalidKnownPick(`Invalid team for ${id}`);
      }
    })
    .sort((a, b) => a.entry_id.localeCompare(b.entry_id));
}

/** Sheet picks remain authoritative; user-supplied picks fill only blank current-week cells. */
export function applyKnownCurrentPicks(
  snapshot: PoolSnapshot,
  games: ReadonlyArray<GameRecord>,
  week: number,
  picks: ReadonlyArray<KnownCurrentPick>,
  controlledIds: ReadonlyArray<string>,
): KnownPickResult {
  if (!picks.length) {
    return { pool: snapshot, applied: [] };
  }
  const latest = snapshot.weeks.at(-1);
  if (!latest || latest.week !== week) {
    throw new InvalidKnownPick("Known picks are for a different sheet week");
  }
  const entries = new Map(latest.entries.map((entry) => [entry.entry_id, entry]));
  const controlled = new Set(controlledIds);
  const applied: Array<KnownCurrentPick> = [];
  for (const pick of picks) {
    if (controlled.has(pick.entry_id)) {
      throw new InvalidKnownPick("Known rival picks cannot override a selected entry");
    }
    const entry = entries.get(pick.entry_id);
    if (!entry) {
      throw new InvalidKnownPick(`Entry ${pick.entry_id} is not listed in Week ${week}`);
    }
    if (entry.pick) {
      continue;
    }
    if (
      observedPoolPicks(snapshot, pick.entry_id).some(
        (past) => past.week < week && past.team === pick.team,
      )
    ) {
      throw new InvalidKnownPick(`${pick.entry_id} already used ${pick.team}`);
    }
    if (
      !games.some(
        (game) =>
          game.week === week && (game.home_team === pick.team || game.away_team === pick.team),
      )
    ) {
      throw new InvalidKnownPick(`${pick.team} has no Week ${week} game`);
    }
    applied.push(pick);
  }
  if (!applied.length) {
    return { pool: snapshot, applied };
  }
  const byId = new Map(applied.map((pick) => [pick.entry_id, pick.team]));
  return {
    pool: {
      ...snapshot,
      weeks: snapshot.weeks.map((item) =>
        item.week === week
          ? {
              ...item,
              entries: item.entries.map((entry) => {
                const pick = byId.get(entry.entry_id);
                return pick ? { ...entry, pick, pick_source: "user" as const } : entry;
              }),
            }
          : item,
      ),
    },
    applied,
  };
}
