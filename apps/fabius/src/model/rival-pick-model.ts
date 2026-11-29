import type { GameRecord } from "../data/game-data.ts";
import type { PoolSnapshot } from "../data/pool-data.ts";
import { learnRivalPickModel, popularityEffectsForField } from "./rival-pick-learning.ts";
import type { HistoricalPickOdds } from "./rival-pick-learning.ts";
import { learnedRivalPickStrategy, mixedRivalPickStrategy } from "./rival-pick-strategies.ts";
import type { RivalPickStrategy } from "./rival-pick-strategies.ts";
import type { SurvivorGame } from "./survivor.ts";

export type RivalPickModelSummary = {
  mode: "learned" | "baseline" | "custom";
  pre_rebuy_beta: number | null;
  post_rebuy_beta: number | null;
  pre_rebuy_observations: number;
  post_rebuy_observations: number;
  current_week_observations: number;
};

export type RivalPickModelContext = {
  pool: PoolSnapshot;
  historicalOdds?: HistoricalPickOdds;
  games: ReadonlyArray<GameRecord>;
  forecasts: ReadonlyArray<SurvivorGame>;
  week: number;
  lastRebuyLossWeek: number;
  postRebuyBetaPriorShift?: number;
  fieldEntries: number;
};

/** Selects a full opponent model, including fitting, fallback, and route generation. */
export type RivalPickModelStrategy = {
  select: (context: RivalPickModelContext) => {
    routes: RivalPickStrategy;
    summary: RivalPickModelSummary;
  };
};

export function customRivalPickModel(
  routes: RivalPickStrategy,
): ReturnType<RivalPickModelStrategy["select"]> {
  return {
    routes,
    summary: {
      mode: "custom",
      pre_rebuy_beta: null,
      post_rebuy_beta: null,
      pre_rebuy_observations: 0,
      post_rebuy_observations: 0,
      current_week_observations: 0,
    },
  };
}

/** Current default: learned choices after enough observations, otherwise mixed routes. */
export const learnedOrMixedRivalPickModel: RivalPickModelStrategy = {
  select({
    pool,
    historicalOdds,
    games,
    forecasts,
    week,
    lastRebuyLossWeek,
    postRebuyBetaPriorShift,
    fieldEntries,
  }) {
    const fitted = historicalOdds
      ? learnRivalPickModel(
          pool,
          historicalOdds,
          games,
          forecasts,
          week,
          lastRebuyLossWeek,
          postRebuyBetaPriorShift,
        )
      : null;
    const learned = fitted
      ? {
          ...fitted,
          current_week_effects: popularityEffectsForField(
            fitted.current_week_effects,
            fieldEntries,
          ),
        }
      : null;
    const useLearned =
      learned !== null && learned.pre_rebuy_observations + learned.post_rebuy_observations >= 20;
    return {
      routes: useLearned ? learnedRivalPickStrategy(learned) : mixedRivalPickStrategy,
      summary: {
        mode: useLearned ? "learned" : "baseline",
        pre_rebuy_beta: learned?.pre_rebuy_beta ?? null,
        post_rebuy_beta: learned?.post_rebuy_beta ?? null,
        pre_rebuy_observations: learned?.pre_rebuy_observations ?? 0,
        post_rebuy_observations: learned?.post_rebuy_observations ?? 0,
        current_week_observations: learned?.current_week_observations ?? 0,
      },
    };
  },
};
