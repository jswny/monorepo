import type { NflTeamCode } from "../src/data/team-codes.ts";

export type EntryOverrides = {
  // A preview is valid only for its week. Null uses the pool recommendation.
  current_pick?: { week: number; team: NflTeamCode | null };
};

export function preferredEntryPick(
  week: number | undefined,
  sheetPick: { week: number; team: NflTeamCode } | null,
  override: EntryOverrides["current_pick"],
): NflTeamCode | null {
  if (week === undefined) {
    return null;
  }
  if (override?.week === week) {
    return override.team;
  }
  return sheetPick?.week === week ? sheetPick.team : null;
}
