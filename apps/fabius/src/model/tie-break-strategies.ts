import type { NflTeamCode } from "../data/team-codes.ts";
import type { PoolGroupCandidate, PoolModelCandidate } from "./pool-model.ts";

export type PoolTieRules = {
  minimum_ev_gap: number;
  standard_error_multiplier: number;
};

export const defaultPoolTieRules: PoolTieRules = {
  minimum_ev_gap: 0.25,
  standard_error_multiplier: 1,
};

export function resolvePoolTieRules(overrides: Partial<PoolTieRules> = {}): PoolTieRules {
  const rules = { ...defaultPoolTieRules, ...overrides };
  if (
    !Number.isFinite(rules.minimum_ev_gap) ||
    rules.minimum_ev_gap < 0 ||
    !Number.isFinite(rules.standard_error_multiplier) ||
    rules.standard_error_multiplier < 0
  ) {
    throw new Error("Invalid pool tie rules");
  }
  return rules;
}

export type TieBreakChoice = { team: NflTeamCode; reason: string };

/** Called only with candidates whose EV is too close to the raw leader to separate. */
export type TieBreakStrategy = {
  choose(candidates: ReadonlyArray<PoolModelCandidate>): TieBreakChoice;
};

export const highestEstimatedEvTieBreak: TieBreakStrategy = {
  choose(candidates) {
    const preferred = [...candidates].sort(
      (a, b) =>
        b.decision.expected_net_from_now - a.decision.expected_net_from_now ||
        a.team.localeCompare(b.team),
    )[0];
    if (!preferred) {
      throw new Error("A tie break requires at least one candidate");
    }
    return { team: preferred.team, reason: "Highest estimated EV among close choices" };
  },
};

export const higherWeeklyWinChanceTieBreak: TieBreakStrategy = {
  choose(candidates) {
    const preferred = [...candidates].sort(
      (a, b) =>
        b.win_probability - a.win_probability ||
        b.decision.expected_net_from_now - a.decision.expected_net_from_now ||
        a.team.localeCompare(b.team),
    )[0];
    if (!preferred) {
      throw new Error("A tie break requires at least one candidate");
    }
    return {
      team: preferred.team,
      reason: "Higher chance to win this week among close EV choices",
    };
  },
};

export type GroupTieBreakStrategy = {
  choose(candidates: ReadonlyArray<PoolGroupCandidate>): {
    picks: Array<NflTeamCode>;
    reason: string;
  };
};

export const highestHouseholdEvTieBreak: GroupTieBreakStrategy = {
  choose(candidates) {
    const preferred = [...candidates].sort(
      (a, b) =>
        b.decision.expected_net_from_now - a.decision.expected_net_from_now ||
        a.picks
          .map((pick) => pick.team)
          .join(",")
          .localeCompare(b.picks.map((pick) => pick.team).join(",")),
    )[0];
    if (!preferred) {
      throw new Error("A linked tie break requires at least one candidate");
    }
    return {
      picks: preferred.picks.map((pick) => pick.team),
      reason: "Highest estimated combined EV among close choices",
    };
  },
};

export const higherHouseholdSurvivalTieBreak: GroupTieBreakStrategy = {
  choose(candidates) {
    const preferred = [...candidates].sort(
      (a, b) =>
        (b.decision.at_least_one_survives_current_week ?? 0) -
          (a.decision.at_least_one_survives_current_week ?? 0) ||
        b.picks.reduce((sum, pick) => sum + pick.win_probability, 0) -
          a.picks.reduce((sum, pick) => sum + pick.win_probability, 0) ||
        b.decision.expected_net_from_now - a.decision.expected_net_from_now,
    )[0];
    if (!preferred) {
      throw new Error("A linked tie break requires at least one candidate");
    }
    return {
      picks: preferred.picks.map((pick) => pick.team),
      reason: "Higher chance at least one entry survives this week among close EV choices",
    };
  },
};
