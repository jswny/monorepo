import type { BuybackStatus, PoolResult, PoolSnapshot } from "../data/pool-data.ts";
import { defaultPoolModelRules } from "./pool-model-rules.ts";

export type RivalRebuyProfile = {
  entry_id: string;
  history: ReadonlyArray<{ week: number; result: PoolResult; buyback: BuybackStatus }>;
};

export function rivalRebuyProfile(snapshot: PoolSnapshot, entryId: string): RivalRebuyProfile {
  return {
    entry_id: entryId,
    history: snapshot.weeks.flatMap((week) => {
      const entry = week.entries.find((candidate) => candidate.entry_id === entryId);
      return entry ? [{ week: week.week, result: entry.result, buyback: entry.buyback }] : [];
    }),
  };
}

export type RivalRebuyContext = {
  phase: "unresolved_current" | "after_loss";
  loss_week: number;
  pot: number;
  surviving_rivals: number;
};
export type RivalRebuyRule = (context: RivalRebuyContext, draw: number) => boolean;

/** A session can sample a persistent rival tendency once, then reuse it after later losses. */
export type RivalRebuyStrategy = {
  /** Marginal chance used when ranking future picks before the rival's decision is known. */
  expectedProbability: (profile: RivalRebuyProfile, context: RivalRebuyContext) => number;
  /** Called once per simulated trajectory; the returned rule may retain sampled state. */
  beginSimulation: (profile: RivalRebuyProfile, random: () => number) => RivalRebuyRule;
};

export type OwnRebuyDecision = { week: number; rivalSurvivors: number; pot: number };
export type OwnRebuyEvent = OwnRebuyDecision & { costBeforeLoss: number };
export type OwnRebuyTrajectory = {
  events: Array<OwnRebuyEvent>;
  equity: number;
  prize: number;
  cost: number;
  weight: number;
};
export type OwnRebuyRule = (state: OwnRebuyDecision) => boolean;
/** A simple fixed policy can skip the expensive training callback entirely. */
export type OwnRebuyStrategy = (training: () => ReadonlyArray<OwnRebuyTrajectory>) => OwnRebuyRule;

export type RebuyRatePrior = Readonly<{ confirmed: number; declined: number }>;

/** Retained for the 2025 rolling backtest, which cannot train on its own results. */
export const unseededRebuyPrior: RebuyRatePrior = { confirmed: 2, declined: 2 };

/** Treat each 2025 decision as 0.3 observations so the current season can take over. */
const priorSeasonRebuyDecisions = { confirmed: 39, declined: 4 } as const;
const priorSeasonWeight = 0.3;
export const defaultRebuyPrior: RebuyRatePrior = {
  confirmed: unseededRebuyPrior.confirmed + priorSeasonWeight * priorSeasonRebuyDecisions.confirmed,
  declined: unseededRebuyPrior.declined + priorSeasonWeight * priorSeasonRebuyDecisions.declined,
};

export function estimatedPooledRebuyRate(
  snapshot: PoolSnapshot,
  lastRebuyLossWeek = defaultPoolModelRules.last_rebuy_loss_week,
  prior: RebuyRatePrior = defaultRebuyPrior,
): number {
  if (
    !Number.isFinite(prior.confirmed) ||
    !Number.isFinite(prior.declined) ||
    prior.confirmed <= 0 ||
    prior.declined <= 0
  ) {
    throw new Error("Rival rebuy prior must be positive");
  }
  let confirmed = 0;
  let declined = 0;
  for (const week of snapshot.weeks) {
    if (week.week > lastRebuyLossWeek) {
      continue;
    }
    const next = snapshot.weeks.find((item) => item.week === week.week + 1);
    if (!next) {
      continue;
    }
    const nextWeekComplete = next.entries.every((entry) => entry.result !== "pending");
    const nextById = new Map(next.entries.map((entry) => [entry.entry_id, entry]));
    for (const entry of week.entries) {
      if (entry.result !== "lost" && entry.result !== "tied") {
        continue;
      }
      const nextEntry = nextById.get(entry.entry_id);
      if (
        nextEntry?.buyback === "confirmed" ||
        (nextEntry?.buyback === "unrecorded" && Boolean(nextEntry.pick))
      ) {
        confirmed++;
      } else if (nextEntry?.buyback === "none" || (!nextEntry && nextWeekComplete)) {
        declined++;
      }
    }
  }
  return (confirmed + prior.confirmed) / (confirmed + declined + prior.confirmed + prior.declined);
}

/** Current default: independent rebuy decisions at one observed pool-wide rate. */
export function pooledRivalRebuyStrategy(
  snapshot: PoolSnapshot,
  lastRebuyLossWeek = defaultPoolModelRules.last_rebuy_loss_week,
  prior: RebuyRatePrior = defaultRebuyPrior,
): RivalRebuyStrategy {
  const rate = estimatedPooledRebuyRate(snapshot, lastRebuyLossWeek, prior);
  const decide: RivalRebuyRule = (_context, draw) => draw < rate;
  return {
    expectedProbability: () => rate,
    beginSimulation: () => decide,
  };
}

type RebuyValue = { count: number; weight: number; equity: number; additive: number };

function rivalBucket(count: number): number {
  if (count === 0) {
    return 0;
  }
  if (count <= 3) {
    return 3;
  }
  if (count <= 7) {
    return 7;
  }
  if (count <= 15) {
    return 15;
  }
  if (count <= 31) {
    return 31;
  }
  return 32;
}

/** Current default: learn your rebuy choice from simulated loss states. */
export const learnOwnRebuyRule: OwnRebuyStrategy = (training) => {
  const trajectories = training();
  const rules = new Map<number, OwnRebuyRule>();
  const weeks = [
    ...new Set(trajectories.flatMap((trajectory) => trajectory.events.map((event) => event.week))),
  ].sort((a, b) => b - a);
  for (const week of weeks) {
    const byBucket = new Map<number, RebuyValue>();
    const all: RebuyValue = { count: 0, weight: 0, equity: 0, additive: 0 };
    for (const trajectory of trajectories) {
      for (const event of trajectory.events) {
        if (event.week !== week) {
          continue;
        }
        const declinedLater = trajectory.events.find((later) => {
          if (later.week <= week) {
            return false;
          }
          const rule = rules.get(later.week);
          if (!rule) {
            throw new Error(`Missing rebuy rule for Week ${later.week}`);
          }
          return !rule(later);
        });
        const equity = declinedLater ? 0 : trajectory.equity;
        const additive = declinedLater
          ? -(declinedLater.costBeforeLoss - event.costBeforeLoss)
          : trajectory.prize -
            trajectory.equity * event.pot -
            (trajectory.cost - event.costBeforeLoss);
        const bucket = rivalBucket(event.rivalSurvivors);
        const stats = byBucket.get(bucket) ?? { count: 0, weight: 0, equity: 0, additive: 0 };
        for (const value of [stats, all]) {
          value.count++;
          value.weight += trajectory.weight;
          value.equity += trajectory.weight * equity;
          value.additive += trajectory.weight * additive;
        }
        byBucket.set(bucket, stats);
      }
    }
    rules.set(week, (state) => {
      const bucket = byBucket.get(rivalBucket(state.rivalSurvivors));
      const value = bucket && bucket.count >= 20 ? bucket : all;
      return value.weight > 0 && value.equity * state.pot + value.additive > 0;
    });
  }
  return (state) => rules.get(state.week)?.(state) ?? false;
};
