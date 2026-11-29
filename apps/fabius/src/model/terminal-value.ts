import type { NflTeamCode } from "../data/team-codes.ts";

export type TerminalValueContext = {
  week: number;
  surviving_rivals: number;
  used_teams: ReadonlySet<NflTeamCode>;
};

/** Pot-independent equity share when the modeled schedule ends. Prize equals pot times this share. */
export type TerminalValueStrategy = { equity: (context: TerminalValueContext) => number };

/** Current default: equal expected value for every entry still alive after Week 18. */
export const equalShareTerminalValue: TerminalValueStrategy = {
  equity: ({ surviving_rivals }) => 1 / (1 + surviving_rivals),
};
