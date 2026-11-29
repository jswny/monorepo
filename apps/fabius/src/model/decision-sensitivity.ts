import { parseTeamCode } from "../data/team-codes.ts";
import type { NflTeamCode } from "../data/team-codes.ts";
import {
  evaluatePoolDecision,
  evaluatePoolGroupDecision,
  evaluatePoolGroupDecisionChoices,
} from "./pool-decision.ts";
import type { PoolDecisionSnapshot } from "./pool-decision.ts";
import type {
  PoolGroupCandidate,
  PoolGroupModelResult,
  PoolModelCandidate,
  PoolModelResult,
  PoolModelStrategies,
} from "./pool-model.ts";
import { mixedRivalPickStrategy } from "./rival-pick-strategies.ts";

export const SENSITIVITY_AUDIT_VERSION = "decision-sensitivity-v2";
export const SENSITIVITY_SAMPLES = 8192;
export const SENSITIVITY_SEEDS = 2;

export type SensitivityCase = { id: string; description: string } & (
  | { kind: "baseline" | "mixed_rivals" }
  | { kind: "rebuy_rate"; rate: number }
  | { kind: "post_prior"; shift: number }
  | { kind: "current_team"; team: NflTeamCode; points: number }
  | { kind: "future_favorites"; points: number }
);
export type SensitivityChoice = { choice: string; ev: number; monte_carlo_se: number };
export type SensitivityCaseEvaluation = {
  id: string;
  description: string;
  top: Array<SensitivityChoice>;
  rival_pick_mode: PoolModelResult["rival_pick_model"]["mode"];
  estimated_rival_rebuy_rate: number;
};
export type SensitivityScenarioResult = SensitivityCaseEvaluation & {
  leading_choice: string;
  baseline_choice_ev: number;
  best_ev: number;
  best_over_baseline: number;
  conservative_two_se_bound: number;
  material_flip: boolean;
  lead_over_runner_up: number | null;
  conservative_lead_two_se_bound: number | null;
  clear_lead: boolean;
};
export type SensitivityReport = {
  version: typeof SENSITIVITY_AUDIT_VERSION;
  as_of: string;
  week: number;
  phase: "rebuy" | "post_rebuy";
  linked: boolean;
  baseline_choice: string;
  candidate_scope: "all" | "saved_shortlist";
  choices_checked: number;
  samples_per_choice_per_seed: number;
  seeds: number;
  status: "sensitive" | "close" | "stable" | "inconclusive";
  trigger: { id: string; description: string; alternative: string | null } | null;
  scenarios: Array<SensitivityScenarioResult>;
};

export function choiceKey(
  candidate: PoolModelResult["candidates"][number] | PoolGroupModelResult["candidates"][number],
): string {
  return "picks" in candidate ? candidate.picks.map((pick) => pick.team).join(",") : candidate.team;
}

export function recommendedChoice(result: PoolModelResult | PoolGroupModelResult): string {
  return "recommended_picks" in result
    ? (result.recommended_picks?.join(",") ?? "STOP")
    : (result.recommended_team ?? "STOP");
}

export function sensitivityCases(
  snapshot: PoolDecisionSnapshot,
  week: number,
  leader: string,
  runner: string | undefined,
  rebuyRate: number,
  forecastPoints = 0.03,
): Array<SensitivityCase> {
  if (!Number.isFinite(forecastPoints) || forecastPoints <= 0 || forecastPoints > 0.1) {
    throw new Error("Forecast stress must be between zero and ten percentage points");
  }
  const cases: Array<SensitivityCase> = [
    { id: "baseline", description: "Current model", kind: "baseline" },
  ];
  cases.push({
    id: "mixed_rival_routes",
    description: "Rivals use the fallback pick pattern",
    kind: "mixed_rivals",
  });
  if (week > snapshot.settings.rules.last_rebuy_loss_week) {
    const shift = snapshot.settings.postRebuyBetaPriorShift ?? 0;
    cases.push(
      {
        id: "weaker_post_rebuy_favorite_bias",
        description: "Weaker post-rebuy favorite bias",
        kind: "post_prior",
        shift: shift - 1.5,
      },
      {
        id: "stronger_post_rebuy_favorite_bias",
        description: "Stronger post-rebuy favorite bias",
        kind: "post_prior",
        shift: shift + 1.5,
      },
    );
  } else {
    const fewer = Math.max(0, rebuyRate - 0.2);
    const more = Math.min(1, rebuyRate + 0.2);
    cases.push(
      {
        id: "fewer_rival_rebuys",
        description: "Fewer rival buybacks",
        kind: "rebuy_rate",
        rate: fewer,
      },
      {
        id: "more_rival_rebuys",
        description: "More rival buybacks",
        kind: "rebuy_rate",
        rate: more,
      },
    );
  }
  const linked = Boolean(snapshot.linkedEntry);
  const stressTeams = linked
    ? leader.split(",")
    : leader === "STOP"
      ? [runner].filter((team): team is string => Boolean(team))
      : [leader, runner].filter((team): team is string => Boolean(team) && team !== "STOP");
  for (const [index, team] of stressTeams.entries()) {
    const points =
      leader === "STOP" ? forecastPoints : index === 0 || linked ? -forecastPoints : forecastPoints;
    cases.push({
      id:
        leader === "STOP"
          ? "best_pick_stronger"
          : index === 0
            ? "leader_pick_weaker"
            : linked
              ? "second_linked_pick_weaker"
              : "runner_up_pick_stronger",
      description: `${team} win chance ${points > 0 ? "rises" : "falls"} by up to ${Math.abs(points * 100).toFixed(1)} points`,
      kind: "current_team",
      team: parseTeamCode(team),
      points,
    });
  }
  if (snapshot.forecasts.some((game) => game.week > week)) {
    cases.push(
      {
        id: "future_favorites_weaker",
        description: "Later favorites weaker",
        kind: "future_favorites",
        points: -forecastPoints,
      },
      {
        id: "future_favorites_stronger",
        description: "Later favorites stronger",
        kind: "future_favorites",
        points: forecastPoints,
      },
    );
  }
  return cases;
}

type StressedInput = { snapshot: PoolDecisionSnapshot; strategies: Partial<PoolModelStrategies> };

function stressedInput(
  snapshot: PoolDecisionSnapshot,
  week: number,
  scenario: SensitivityCase,
): StressedInput {
  if (scenario.kind === "mixed_rivals") {
    return { snapshot, strategies: { rivalPick: mixedRivalPickStrategy } };
  }
  if (scenario.kind === "rebuy_rate") {
    const rate = scenario.rate;
    return {
      snapshot,
      strategies: {
        rivalRebuy: {
          expectedProbability: () => rate,
          beginSimulation: () => (_context, draw) => draw < rate,
        },
      },
    };
  }
  if (scenario.kind === "post_prior") {
    return {
      snapshot: {
        ...snapshot,
        settings: { ...snapshot.settings, postRebuyBetaPriorShift: scenario.shift },
      },
      strategies: {},
    };
  }
  if (scenario.kind === "current_team") {
    const game = snapshot.forecasts.find(
      (item) =>
        item.week === week &&
        (item.home_team === scenario.team || item.away_team === scenario.team),
    );
    if (!game) {
      throw new Error(`No current-week forecast for ${scenario.team}`);
    }
    const requested = game.home_team === scenario.team ? scenario.points : -scenario.points;
    const delta = Math.max(-game.home_win, Math.min(game.away_win, requested));
    return {
      snapshot: {
        ...snapshot,
        forecasts: snapshot.forecasts.map((item) =>
          item.game_id === game.game_id
            ? { ...item, home_win: item.home_win + delta, away_win: item.away_win - delta }
            : item,
        ),
      },
      strategies: {},
    };
  }
  if (scenario.kind === "future_favorites") {
    return {
      snapshot: {
        ...snapshot,
        forecasts: snapshot.forecasts.map((game) => {
          if (game.week <= week) {
            return game;
          }
          const requested = game.home_win >= game.away_win ? scenario.points : -scenario.points;
          const delta = Math.max(-game.home_win, Math.min(game.away_win, requested));
          return { ...game, home_win: game.home_win + delta, away_win: game.away_win - delta };
        }),
      },
      strategies: {},
    };
  }
  return { snapshot, strategies: {} };
}

type SensitivityRun = {
  week: number;
  candidates: ReadonlyArray<PoolModelCandidate | PoolGroupCandidate>;
  own_buyback_assumed: boolean | Array<boolean>;
  rival_pick_model: PoolModelResult["rival_pick_model"];
  estimated_optional_buyback_rate: number;
};

function summarizeRuns(results: ReadonlyArray<SensitivityRun>): Array<SensitivityChoice> {
  const byChoice = new Map<string, { ev: number; variance: number }>();
  for (const result of results) {
    if (result.own_buyback_assumed === true) {
      byChoice.set("STOP", { ev: 0, variance: 0 });
    }
    for (const candidate of result.candidates) {
      const key = choiceKey(candidate);
      const row = byChoice.get(key) ?? { ev: 0, variance: 0 };
      row.ev += candidate.decision.expected_net_from_now / results.length;
      row.variance += candidate.decision.net_ev_standard_error ** 2 / results.length ** 2;
      byChoice.set(key, row);
    }
  }
  return [...byChoice]
    .map(([choice, { ev, variance }]) => ({ choice, ev, monte_carlo_se: Math.sqrt(variance) }))
    .sort((a, b) => b.ev - a.ev || a.choice.localeCompare(b.choice));
}

/** All candidate choices for one stress case; a DO alarm can run and save one case at a time. */
export function evaluateSensitivityCase(
  snapshot: PoolDecisionSnapshot,
  week: number,
  scenario: SensitivityCase,
  samples = SENSITIVITY_SAMPLES,
  seeds = SENSITIVITY_SEEDS,
  savedChoices?: ReadonlyArray<string>,
): SensitivityCaseEvaluation {
  if (!Number.isInteger(samples) || samples < 40 || !Number.isInteger(seeds) || seeds < 1) {
    throw new Error("Invalid sensitivity simulation count");
  }
  const stressed = stressedInput(snapshot, week, scenario);
  const input = {
    ...stressed.snapshot,
    settings: { ...stressed.snapshot.settings, samplesPerScenario: samples },
  };
  const results: Array<SensitivityRun> = Array.from({ length: seeds }, (_, simulationSeed) => {
    if (input.linkedEntry && savedChoices?.length) {
      const batch = evaluatePoolGroupDecisionChoices(
        input,
        savedChoices,
        samples,
        stressed.strategies,
        { simulationSeed },
      );
      return { ...batch.summary, candidates: batch.evaluations.map((item) => item.candidate) };
    }
    return input.linkedEntry
      ? evaluatePoolGroupDecision(input, stressed.strategies, { simulationSeed })
      : evaluatePoolDecision(input, stressed.strategies, { simulationSeed });
  });
  if (results.some((result) => result.week !== week)) {
    throw new Error("Decision week changed during sensitivity audit");
  }
  return {
    id: scenario.id,
    description: scenario.description,
    top: summarizeRuns(results),
    rival_pick_mode: results[0].rival_pick_model.mode,
    estimated_rival_rebuy_rate: results[0].estimated_optional_buyback_rate,
  };
}

export function summarizeSensitivity(
  snapshot: PoolDecisionSnapshot,
  week: number,
  baselineChoice: string,
  evaluated: ReadonlyArray<SensitivityCaseEvaluation>,
  samples = SENSITIVITY_SAMPLES,
  seeds = SENSITIVITY_SEEDS,
  candidateScope: SensitivityReport["candidate_scope"] = "all",
): SensitivityReport {
  const scenarios = evaluated.map((item): SensitivityScenarioResult => {
    const best = item.top[0];
    if (!best) {
      throw new Error(`Sensitivity case ${item.id} has no choices`);
    }
    const chosen = item.top.find((row) => row.choice === baselineChoice);
    if (!chosen) {
      throw new Error(`Baseline choice is missing from ${item.id}`);
    }
    const runner = item.top[1];
    const gap = best.ev - chosen.ev;
    const noise = 2 * (best.monte_carlo_se + chosen.monte_carlo_se);
    const lead = runner ? best.ev - runner.ev : null;
    const leadNoise = runner ? 2 * (best.monte_carlo_se + runner.monte_carlo_se) : null;
    return {
      ...item,
      top: item.top.slice(0, 3),
      leading_choice: best.choice,
      baseline_choice_ev: chosen.ev,
      best_ev: best.ev,
      best_over_baseline: gap,
      conservative_two_se_bound: noise,
      material_flip:
        item.id !== "baseline" &&
        best.choice !== baselineChoice &&
        gap > Math.max(snapshot.settings.tieRules.minimum_ev_gap, noise),
      lead_over_runner_up: lead,
      conservative_lead_two_se_bound: leadNoise,
      clear_lead:
        lead === null ||
        leadNoise === null ||
        lead > Math.max(snapshot.settings.tieRules.minimum_ev_gap, leadNoise),
    };
  });
  const stresses = scenarios.filter((item) => item.id !== "baseline");
  const material = stresses
    .filter((item) => item.material_flip)
    .sort(
      (a, b) =>
        b.best_over_baseline / Math.max(b.conservative_two_se_bound, 0.001) -
        a.best_over_baseline / Math.max(a.conservative_two_se_bound, 0.001),
    )[0];
  const close = stresses
    .filter((item) => !item.clear_lead)
    .sort(
      (a, b) =>
        (a.lead_over_runner_up ?? 0) / Math.max(a.conservative_lead_two_se_bound ?? 0, 0.001) -
        (b.lead_over_runner_up ?? 0) / Math.max(b.conservative_lead_two_se_bound ?? 0, 0.001),
    )[0];
  const baseline = scenarios.find((item) => item.id === "baseline");
  const baselineMismatch =
    baseline?.leading_choice !== baselineChoice &&
    (baseline?.best_over_baseline ?? 0) >
      Math.max(snapshot.settings.tieRules.minimum_ev_gap, baseline?.conservative_two_se_bound ?? 0);
  const status = baselineMismatch
    ? "inconclusive"
    : material
      ? "sensitive"
      : close || (baseline && !baseline.clear_lead)
        ? "close"
        : "stable";
  const trigger =
    status === "sensitive" ? material : status === "close" ? (close ?? baseline) : null;
  return {
    version: SENSITIVITY_AUDIT_VERSION,
    as_of: snapshot.asOf,
    week,
    phase: week > snapshot.settings.rules.last_rebuy_loss_week ? "post_rebuy" : "rebuy",
    linked: Boolean(snapshot.linkedEntry),
    baseline_choice: baselineChoice,
    candidate_scope: candidateScope,
    choices_checked: evaluated[0]?.top.length ?? 0,
    samples_per_choice_per_seed: samples,
    seeds,
    status,
    trigger: trigger
      ? {
          id: trigger.id,
          description: trigger.description,
          alternative: trigger.leading_choice === baselineChoice ? null : trigger.leading_choice,
        }
      : null,
    scenarios,
  };
}
