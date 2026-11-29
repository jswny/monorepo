import type { GameOutcome, GameRecord } from "../data/game-data.ts";
import type { NflTeamCode } from "../data/team-codes.ts";
import { random } from "./model-random.ts";
import type { SurvivorGame, SurvivorPick } from "./survivor.ts";
import type { OwnFuturePickRule } from "./ev-pick-policy.ts";
import type { GroupFuturePickRule } from "./group-future-pick-policy.ts";
import type { RivalPickRoute } from "./rival-pick-strategies.ts";
import type {
  OwnRebuyDecision,
  OwnRebuyTrajectory,
  RivalRebuyContext,
  RivalRebuyProfile,
  RivalRebuyStrategy,
} from "./rebuy-strategies.ts";
import type { PoolModelRules } from "./pool-model-rules.ts";
import type { TerminalValueStrategy } from "./terminal-value.ts";

export type PoolEvEstimate = {
  expected_prize: number;
  expected_rebuy_cost: number;
  expected_net_from_now: number;
  expected_rebuys: number;
  win_equity: number;
  sole_survivor_probability: number;
  net_ev_standard_error: number;
  rebuy_rate_when_offered: number;
  at_least_one_survives_current_week?: number;
  all_survive_current_week?: number;
};

export type EvBranchSamples = { probability: number; nets: Array<number> };
export type EvSimulation = {
  estimate: PoolEvEstimate;
  trajectories: Array<OwnRebuyTrajectory>;
  branchSamples: Array<EvBranchSamples>;
};
export type SimulatedRival = {
  initial_status: "certain" | "uncertain" | "out";
  initial_buyback_unrecorded: boolean;
  rebuy_profile: RivalRebuyProfile;
  routes: ReadonlyArray<RivalPickRoute>;
};

function candidateWinOutcome(
  pick: SurvivorPick,
  gamesById: ReadonlyMap<string, GameRecord>,
): GameOutcome {
  const game = gamesById.get(pick.game_id);
  if (!game) {
    throw new Error(`Missing game for ${pick.game_id}`);
  }
  return game.home_team === pick.team ? "home" : "away";
}

export type EvSimulationInput = {
  controlled: ReadonlyArray<{
    firstPick: SurvivorPick;
    usedTeams: ReadonlyArray<NflTeamCode>;
    chooseFuturePick: OwnFuturePickRule;
    decideRebuy: (state: OwnRebuyDecision) => boolean;
    currentBuybackCost: number;
  }>;
  chooseGroupFuturePick?: GroupFuturePickRule;
  rivals: ReadonlyArray<SimulatedRival>;
  forecasts: ReadonlyArray<SurvivorGame>;
  gamesById: ReadonlyMap<string, GameRecord>;
  completed: Readonly<Record<string, GameOutcome>>;
  rivalRebuy: RivalRebuyStrategy;
  rules: PoolModelRules;
  terminalValue: TerminalValueStrategy;
  startingPot: number;
  seed: number;
  samplesPerScenario: number;
  collectTrajectories?: boolean;
  collectNetSamples?: boolean;
};

/** Evaluate a policy that makes a new pick in each future week. */
function estimateAdaptiveEv({
  controlled,
  chooseGroupFuturePick,
  rivals,
  forecasts,
  gamesById,
  completed,
  rivalRebuy,
  rules,
  terminalValue,
  startingPot,
  seed,
  samplesPerScenario,
  collectTrajectories = false,
  collectNetSamples = false,
}: EvSimulationInput): EvSimulation {
  if (!controlled.length) {
    throw new Error("At least one controlled entry is required");
  }
  const firstPick = controlled[0].firstPick;
  const forecastById = new Map(forecasts.map((game) => [game.game_id, game]));
  const weeks = [...new Set(forecasts.map((game) => game.week))]
    .filter((week) => week >= firstPick.week)
    .sort((a, b) => a - b);
  const branches: Array<{ won: boolean | null; probability: number }> =
    controlled.length === 1
      ? [
          ...(firstPick.win_probability > 0
            ? [{ won: true, probability: firstPick.win_probability }]
            : []),
          ...(firstPick.win_probability < 1
            ? [{ won: false, probability: 1 - firstPick.win_probability }]
            : []),
        ]
      : [{ won: null, probability: 1 }];
  const samplesPerBranch = Math.max(20, Math.floor(samplesPerScenario / branches.length));
  let totalPrize = 0;
  let totalCost = controlled.reduce((sum, entry) => sum + entry.currentBuybackCost, 0);
  let totalEquity = 0;
  let soleWins = 0;
  let netVariance = 0;
  let offeredWeight = 0;
  let boughtWeight = 0;
  let anyCurrentWeek = 0;
  let allCurrentWeek = 0;
  const trajectories: Array<OwnRebuyTrajectory> = [];
  const branchSamples: Array<EvBranchSamples> = [];

  for (let branchIndex = 0; branchIndex < branches.length; branchIndex++) {
    const branch = branches[branchIndex];
    const sampleWeight = branch.probability / samplesPerBranch;
    let netSum = 0;
    let netSquaredSum = 0;
    const nets: Array<number> = [];
    for (let iteration = 0; iteration < samplesPerBranch; iteration++) {
      const rng = random(
        seed ^ Math.imul(branchIndex + 1, 0x9e_37_79_b1) ^ Math.imul(iteration + 1, 0x85_eb_ca_6b),
      );
      const outcomes = new Map<string, GameOutcome>();
      for (const game of forecasts) {
        const draw = rng();
        outcomes.set(
          game.game_id,
          draw < game.home_win ? "home" : draw < game.home_win + game.away_win ? "away" : "tie",
        );
      }
      if (branch.won === true) {
        outcomes.set(firstPick.game_id, candidateWinOutcome(firstPick, gamesById));
      } else if (branch.won === false) {
        const game = forecastById.get(firstPick.game_id);
        if (!game) {
          throw new Error(`Missing forecast for ${firstPick.game_id}`);
        }
        const opposite = candidateWinOutcome(firstPick, gamesById) === "home" ? "away" : "home";
        const oppositeChance = opposite === "home" ? game.home_win : game.away_win;
        outcomes.set(
          firstPick.game_id,
          rng() < oppositeChance / branch.probability ? opposite : "tie",
        );
      }
      for (const [gameId, outcome] of Object.entries(completed)) {
        outcomes.set(gameId, outcome);
      }
      const rivalRules = rivals.map((rival) =>
        rivalRebuy.beginSimulation(rival.rebuy_profile, rng),
      );
      const initialRebuy: RivalRebuyContext = {
        phase: "unresolved_current",
        loss_week: firstPick.week - 1,
        pot: startingPot,
        surviving_rivals: rivals.length,
      };
      const alive = rivals.map(
        (rival, index) =>
          rival.initial_status === "certain" ||
          (rival.initial_status === "uncertain" && rivalRules[index](initialRebuy, rng())),
      );
      const routes = rivals.map((rival) => rival.routes[Math.floor(rng() * rival.routes.length)]);
      let pot = startingPot + controlled.reduce((sum, entry) => sum + entry.currentBuybackCost, 0);
      for (let index = 0; index < rivals.length; index++) {
        if (alive[index] && rivals[index].initial_buyback_unrecorded) {
          pot += rules.buyback_cost;
        }
      }
      const used = controlled.map((entry) => new Set(entry.usedTeams));
      const ownAlive = controlled.map(() => true);
      let samplePrize = 0;
      let sampleEquity = 0;
      let sampleCost = 0;
      let laterWinFactor = 1;
      let paidOut = false;
      const events: OwnRebuyTrajectory["events"] = [];
      for (const week of weeks) {
        const groupPicks =
          controlled.length === 2 && week !== firstPick.week && ownAlive.every(Boolean)
            ? chooseGroupFuturePick?.(week, [used[0], used[1]], alive, pot)
            : null;
        const ownPicks = controlled.map((entry, index) => {
          if (!ownAlive[index]) {
            return null;
          }
          const pick =
            week === firstPick.week
              ? entry.firstPick
              : (groupPicks?.[index] ?? entry.chooseFuturePick(week, used[index], alive, pot));
          if (!pick) {
            ownAlive[index] = false;
            return null;
          }
          return pick;
        });
        for (let index = 0; index < controlled.length; index++) {
          const pick = ownPicks[index];
          if (!pick) {
            continue;
          }
          if (week !== firstPick.week) {
            const forecast = forecastById.get(pick.game_id);
            const probability =
              forecast &&
              (pick.team === forecast.home_team
                ? forecast.home_win
                : pick.team === forecast.away_team
                  ? forecast.away_win
                  : null);
            if (
              forecast?.week !== week ||
              probability === null ||
              probability === undefined ||
              Math.abs(pick.win_probability - probability) > 1e-10 ||
              used[index].has(pick.team)
            ) {
              throw new Error("Own future pick strategy returned an invalid pick");
            }
          }
          used[index].add(pick.team);
          // The single-entry shortcut keeps its existing low-variance continuation.
          if (
            controlled.length === 1 &&
            week > rules.last_rebuy_loss_week &&
            week !== firstPick.week
          ) {
            laterWinFactor *= pick.win_probability;
            outcomes.set(pick.game_id, candidateWinOutcome(pick, gamesById));
          }
        }
        if (!ownAlive.some(Boolean) || laterWinFactor === 0) {
          break;
        }
        const ownWon = ownPicks.map((pick) => {
          if (!pick) {
            return false;
          }
          const game = gamesById.get(pick.game_id);
          const outcome = outcomes.get(pick.game_id);
          return Boolean(
            game &&
            outcome &&
            outcome !== "tie" &&
            pick.team === (outcome === "home" ? game.home_team : game.away_team),
          );
        });
        const lost: Array<number> = [];
        let rivalSurvivors = 0;
        for (let index = 0; index < rivals.length; index++) {
          if (!alive[index]) {
            continue;
          }
          const pick = routes[index]?.get(week);
          const game = pick && gamesById.get(pick.game_id);
          const outcome = pick && outcomes.get(pick.game_id);
          const won = Boolean(
            pick &&
            game &&
            outcome &&
            outcome !== "tie" &&
            pick.team === (outcome === "home" ? game.home_team : game.away_team),
          );
          if (won) {
            rivalSurvivors++;
          } else {
            alive[index] = false;
            lost.push(index);
          }
        }
        const ownWinners = ownWon.filter(Boolean).length;
        if (week === firstPick.week) {
          if (ownWinners > 0) {
            anyCurrentWeek += sampleWeight;
          }
          if (ownWinners === controlled.length) {
            allCurrentWeek += sampleWeight;
          }
        }
        if (ownWinners === 1 && rivalSurvivors === 0) {
          samplePrize = laterWinFactor * pot;
          sampleEquity = laterWinFactor;
          soleWins += sampleWeight * laterWinFactor;
          paidOut = true;
          break;
        }
        if (ownWinners === 0 && rivalSurvivors === 1) {
          ownAlive.fill(false);
          break;
        }
        for (let index = 0; index < controlled.length; index++) {
          if (!ownAlive[index] || ownWon[index]) {
            continue;
          }
          ownAlive[index] = false;
          if (week > rules.last_rebuy_loss_week || ownWinners + rivalSurvivors === 1) {
            continue;
          }
          const state = { week, rivalSurvivors: rivalSurvivors + ownWinners, pot };
          offeredWeight += sampleWeight;
          if (!controlled[index].decideRebuy(state)) {
            continue;
          }
          boughtWeight += sampleWeight;
          ownAlive[index] = true;
          if (collectTrajectories) {
            events.push({ ...state, costBeforeLoss: sampleCost });
          }
          sampleCost += rules.buyback_cost;
          pot += rules.buyback_cost;
        }
        if (week <= rules.last_rebuy_loss_week) {
          const rebuyDraws = rivals.map(() => rng());
          const rebuyContext: RivalRebuyContext = {
            phase: "after_loss",
            loss_week: week,
            pot,
            surviving_rivals: rivalSurvivors,
          };
          for (const index of lost) {
            if (rivalRules[index](rebuyContext, rebuyDraws[index])) {
              alive[index] = true;
              pot += rules.buyback_cost;
            }
          }
        }
        if (ownAlive.filter(Boolean).length === 1 && !alive.some(Boolean)) {
          samplePrize = laterWinFactor * pot;
          sampleEquity = laterWinFactor;
          soleWins += sampleWeight * laterWinFactor;
          paidOut = true;
          break;
        }
        if (!ownAlive.some(Boolean)) {
          break;
        }
      }
      if (ownAlive.some(Boolean) && !paidOut) {
        for (let index = 0; index < controlled.length; index++) {
          if (!ownAlive[index]) {
            continue;
          }
          const equity = terminalValue.equity({
            week: weeks.at(-1) ?? firstPick.week,
            surviving_rivals: alive.filter(Boolean).length + ownAlive.filter(Boolean).length - 1,
            used_teams: used[index],
          });
          if (!Number.isFinite(equity) || equity < 0 || equity > 1) {
            throw new Error("Terminal value strategy returned invalid equity");
          }
          sampleEquity += laterWinFactor * equity;
        }
        samplePrize = pot * sampleEquity;
      }
      totalPrize += sampleWeight * samplePrize;
      totalCost += sampleWeight * sampleCost;
      totalEquity += sampleWeight * sampleEquity;
      if (events.length) {
        trajectories.push({
          events,
          equity: sampleEquity,
          prize: samplePrize,
          cost: sampleCost,
          weight: sampleWeight,
        });
      }
      const net = samplePrize - sampleCost;
      netSum += net;
      netSquaredSum += net * net;
      if (collectNetSamples) {
        nets.push(net);
      }
    }
    const variance = Math.max(
      0,
      (netSquaredSum - netSum ** 2 / samplesPerBranch) / (samplesPerBranch - 1),
    );
    netVariance += (branch.probability ** 2 * variance) / samplesPerBranch;
    if (collectNetSamples) {
      branchSamples.push({ probability: branch.probability, nets });
    }
  }
  return {
    estimate: {
      expected_prize: totalPrize,
      expected_rebuy_cost: totalCost,
      expected_net_from_now: totalPrize - totalCost,
      expected_rebuys: totalCost / rules.buyback_cost,
      win_equity: totalEquity,
      sole_survivor_probability: soleWins,
      net_ev_standard_error: Math.sqrt(netVariance),
      rebuy_rate_when_offered: offeredWeight > 0 ? boughtWeight / offeredWeight : 0,
      at_least_one_survives_current_week: anyCurrentWeek,
      all_survive_current_week: allCurrentWeek,
    },
    trajectories,
    branchSamples,
  };
}

export type PoolEvEstimator = { estimate: (input: EvSimulationInput) => EvSimulation };

/** Current default: simulated prize minus future buyback costs, with shared game outcomes. */
export const adaptivePoolEvEstimator: PoolEvEstimator = { estimate: estimateAdaptiveEv };
