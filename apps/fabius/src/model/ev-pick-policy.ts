import type { SurvivorGame, SurvivorPick } from "./survivor.ts";
import type { NflTeamCode } from "../data/team-codes.ts";
import type { RivalRebuyContext } from "./rebuy-strategies.ts";
import type { RivalPickRoute, RivalRoutePick } from "./rival-pick-strategies.ts";
import { defaultPoolModelRules } from "./pool-model-rules.ts";
import { createFutureSurvivalEstimate } from "./future-survival.ts";
import { equalShareTerminalValue } from "./terminal-value.ts";
import type { TerminalValueStrategy } from "./terminal-value.ts";

type RivalRoutes = { routes: ReadonlyArray<RivalPickRoute> };
export type OwnFuturePickRule = (
  week: number,
  used: ReadonlySet<NflTeamCode>,
  alive: ReadonlyArray<boolean>,
  pot: number,
  excludedThisWeek?: ReadonlySet<NflTeamCode>,
) => SurvivorPick | null;
export type OwnFuturePickContext = {
  rivals: ReadonlyArray<RivalRoutes>;
  forecasts: ReadonlyArray<SurvivorGame>;
  buyback_cost: number;
  last_rebuy_loss_week: number;
  rebuy_probability: (rivalIndex: number, context: RivalRebuyContext) => number;
  terminal_value?: TerminalValueStrategy;
};
export type OwnFuturePickStrategy = {
  create: (context: OwnFuturePickContext) => OwnFuturePickRule;
};
type GameMass = { home: number; away: number; homeTail: number; awayTail: number };
type WeekBelief = { current: number; later: number; tail: number; games: Map<string, GameMass> };
type RivalConditional = {
  current: { win: number; loss: number };
  later: { win: number; loss: number };
  tail: number;
};

function winChance(pick: RivalRoutePick, games: ReadonlyMap<string, SurvivorGame>): number {
  const game = games.get(pick.game_id);
  if (!game) {
    return 0;
  }
  return pick.team === game.home_team ? game.home_win : game.away_win;
}

function weekBeliefs(
  rival: RivalRoutes,
  games: ReadonlyMap<string, SurvivorGame>,
): Map<number, WeekBelief> {
  const result = new Map<number, WeekBelief>();
  const variants = rival.routes.length || 1;
  for (const route of rival.routes) {
    if (!route) {
      continue;
    }
    let tail = 1;
    for (const [week, pick] of [...route].sort((a, b) => b[0] - a[0])) {
      const game = games.get(pick.game_id);
      if (!game) {
        continue;
      }
      const belief: WeekBelief = result.get(week) ?? {
        current: 0,
        later: 0,
        tail: 0,
        games: new Map(),
      };
      const chance = winChance(pick, games);
      belief.current += chance / variants;
      belief.later += (chance * tail) / variants;
      belief.tail += tail / variants;
      const mass = belief.games.get(pick.game_id) ?? { home: 0, away: 0, homeTail: 0, awayTail: 0 };
      if (pick.team === game.home_team) {
        mass.home += 1 / variants;
        mass.homeTail += tail / variants;
      } else {
        mass.away += 1 / variants;
        mass.awayTail += tail / variants;
      }
      belief.games.set(pick.game_id, mass);
      result.set(week, belief);
      tail *= chance;
    }
  }
  return result;
}

function conditionalWin(
  belief: WeekBelief | undefined,
  own: SurvivorPick,
  game: SurvivorGame,
  later: boolean,
) {
  if (!belief) {
    return { win: 0, loss: 0 };
  }
  const mass = belief.games.get(own.game_id);
  const ownHome = own.team === game.home_team;
  const same = mass
    ? later
      ? ownHome
        ? mass.homeTail
        : mass.awayTail
      : ownHome
        ? mass.home
        : mass.away
    : 0;
  const opposite = mass
    ? later
      ? ownHome
        ? mass.awayTail
        : mass.homeTail
      : ownHome
        ? mass.away
        : mass.home
    : 0;
  const opponentChance = ownHome ? game.away_win : game.home_win;
  const base = later ? belief.later : belief.current;
  const win = Math.max(
    0,
    Math.min(1, base + same * (1 - own.win_probability) - opposite * opponentChance),
  );
  const lossChance = 1 - own.win_probability;
  const loss =
    lossChance > 0 ? Math.max(0, Math.min(1, (base - own.win_probability * win) / lossChance)) : 0;
  return { win, loss };
}

/** Exact frozen-forecast policy when one rival has a known route and at most three weeks remain. */
function exactSmallFieldChoice(
  week: number,
  used: ReadonlySet<NflTeamCode>,
  rivalRoute: Exclude<RivalPickRoute, null>,
  weeks: ReadonlyArray<number>,
  optionsByWeek: ReadonlyMap<number, Array<SurvivorPick>>,
  games: ReadonlyMap<string, SurvivorGame>,
  terminalValue: TerminalValueStrategy,
  excludedThisWeek?: ReadonlySet<NflTeamCode>,
): SurvivorPick | null {
  const remaining = weeks.filter((item) => item >= week);
  if (remaining.length > 3) {
    return null;
  }
  type ExactChoice = { value: number; pick: SurvivorPick | null };
  const cache = new Map<string, ExactChoice>();
  const solve = (index: number, reserved: ReadonlySet<NflTeamCode>): ExactChoice => {
    if (index === remaining.length) {
      return {
        value: terminalValue.equity({
          week: remaining.at(-1) ?? week,
          surviving_rivals: 1,
          used_teams: reserved,
        }),
        pick: null,
      };
    }
    const key = `${index}:${[...reserved].sort().join(",")}`;
    const cached = cache.get(key);
    if (cached) {
      return cached;
    }
    let best = { value: 0, pick: null as SurvivorPick | null };
    const currentWeek = remaining[index];
    const rivalPick = rivalRoute.get(currentWeek);
    const rivalGame = rivalPick && games.get(rivalPick.game_id);
    for (const pick of optionsByWeek.get(currentWeek) ?? []) {
      if (reserved.has(pick.team) || (index === 0 && excludedThisWeek?.has(pick.team))) {
        continue;
      }
      const rivalWinGivenOwnWin =
        !rivalPick || !rivalGame
          ? 0
          : rivalPick.game_id === pick.game_id
            ? Number(rivalPick.team === pick.team)
            : rivalPick.team === rivalGame.home_team
              ? rivalGame.home_win
              : rivalGame.away_win;
      const next = new Set(reserved);
      next.add(pick.team);
      const value =
        pick.win_probability *
        (1 - rivalWinGivenOwnWin + rivalWinGivenOwnWin * solve(index + 1, next).value);
      if (value > best.value + 1e-12) {
        best = { value, pick };
      }
    }
    cache.set(key, best);
    return best;
  };
  return solve(0, used).pick;
}

/** EV-aware one-week lookahead; the route tail supplies the continuation estimate. */
export function createFuturePickPolicy(
  rivals: ReadonlyArray<RivalRoutes>,
  forecasts: ReadonlyArray<SurvivorGame>,
  buybackCost: number,
  rebuyProbability: (rivalIndex: number, context: RivalRebuyContext) => number,
  lastRebuyLossWeek = defaultPoolModelRules.last_rebuy_loss_week,
  terminalValue: TerminalValueStrategy = equalShareTerminalValue,
): OwnFuturePickRule {
  const games = new Map(forecasts.map((game) => [game.game_id, game]));
  const weeks = [...new Set(forecasts.map((game) => game.week))].sort((a, b) => a - b);
  const beliefs = rivals.map((rival) => weekBeliefs(rival, games));
  const optionsByWeek = new Map<number, Array<SurvivorPick>>();
  for (const game of forecasts) {
    const options = optionsByWeek.get(game.week) ?? [];
    options.push(
      {
        week: game.week,
        game_id: game.game_id,
        kickoff_at: game.kickoff_at,
        team: game.home_team,
        opponent: game.away_team,
        win_probability: game.home_win,
      },
      {
        week: game.week,
        game_id: game.game_id,
        kickoff_at: game.kickoff_at,
        team: game.away_team,
        opponent: game.home_team,
        win_probability: game.away_win,
      },
    );
    optionsByWeek.set(game.week, options);
  }
  for (const options of optionsByWeek.values()) {
    options.sort((a, b) => b.win_probability - a.win_probability);
  }
  const conditionalByPick = new Map<string, Array<RivalConditional>>();
  for (const options of optionsByWeek.values()) {
    for (const own of options) {
      const game = games.get(own.game_id);
      if (!game) {
        throw new Error(`Missing game for ${own.game_id}`);
      }
      conditionalByPick.set(
        `${own.week}:${own.team}`,
        beliefs.map((rival) => {
          const belief = rival.get(own.week);
          return {
            current: conditionalWin(belief, own, game, false),
            later: conditionalWin(belief, own, game, true),
            tail: belief?.tail ?? 0,
          };
        }),
      );
    }
  }
  const futureSurvival = createFutureSurvivalEstimate(forecasts);
  const choiceCache = new Map<string, SurvivorPick | null>();
  return (week, used, alive, pot, excludedThisWeek) => {
    const usedKey = [...used].sort().join(",");
    // Later choices do not call the replaceable rebuy model. Their values scale
    // with a positive pot, so the same field and used teams imply the same pick.
    const stateKey =
      week > lastRebuyLossWeek
        ? `${week}:${usedKey}:${alive.map(Number).join("")}:${pot > 0 ? "positive" : pot}:${[...(excludedThisWeek ?? [])].sort().join(",")}`
        : null;
    const cachedChoice = stateKey === null ? undefined : choiceCache.get(stateKey);
    if (cachedChoice !== undefined) {
      return cachedChoice;
    }
    const activeRivals: Array<number> = [];
    for (let index = 0; index < alive.length; index++) {
      if (alive[index]) {
        activeRivals.push(index);
      }
    }
    const soleRoute =
      activeRivals.length === 1 && rivals[activeRivals[0]].routes.length === 1
        ? rivals[activeRivals[0]].routes[0]
        : null;
    if (week > lastRebuyLossWeek && soleRoute && weeks.filter((item) => item >= week).length <= 3) {
      const exact = exactSmallFieldChoice(
        week,
        used,
        soleRoute,
        weeks,
        optionsByWeek,
        games,
        terminalValue,
        excludedThisWeek,
      );
      if (exact) {
        if (stateKey !== null) {
          choiceCache.set(stateKey, exact);
        }
        return exact;
      }
    }
    const rebuyRates = new Array<number>(rivals.length);
    if (week <= lastRebuyLossWeek) {
      const context = {
        phase: "after_loss" as const,
        loss_week: week,
        pot,
        surviving_rivals: activeRivals.length,
      };
      for (const index of activeRivals) {
        rebuyRates[index] = rebuyProbability(index, context);
      }
    }
    let best: SurvivorPick | null = null;
    let bestValue = -Infinity;
    for (const own of optionsByWeek.get(week) ?? []) {
      if (used.has(own.team) || excludedThisWeek?.has(own.team)) {
        continue;
      }
      const conditionals = conditionalByPick.get(`${own.week}:${own.team}`);
      if (!conditionals) {
        throw new Error(`Missing conditional odds for ${own.team} in Week ${own.week}`);
      }
      const reserved = new Set(used);
      reserved.add(own.team);
      const tailSurvival = futureSurvival(week, reserved);
      let noRivalOnWin = 1;
      let noRivalOnLoss = 1;
      let oneRivalOnLoss = 0;
      let laterRivalsOnWin = 0;
      let laterRivalsOnLoss = 0;
      let rivalRebuysOnWin = 0;
      let rivalRebuysOnLoss = 0;
      for (const index of activeRivals) {
        const { current, later, tail } = conditionals[index];
        laterRivalsOnWin += later.win;
        laterRivalsOnLoss += later.loss;
        if (own.week <= lastRebuyLossWeek) {
          const rebuyRate = rebuyRates[index];
          rivalRebuysOnWin += (1 - current.win) * rebuyRate;
          rivalRebuysOnLoss += (1 - current.loss) * rebuyRate;
          laterRivalsOnWin += (tail - later.win) * rebuyRate;
          laterRivalsOnLoss += (tail - later.loss) * rebuyRate;
        }
        oneRivalOnLoss = oneRivalOnLoss * (1 - current.loss) + noRivalOnLoss * current.loss;
        noRivalOnLoss *= 1 - current.loss;
        noRivalOnWin *= 1 - current.win;
      }
      const continueAfterWin =
        noRivalOnWin >= 1
          ? 0
          : ((1 - noRivalOnWin) * tailSurvival * (pot + rivalRebuysOnWin * buybackCost)) /
            (1 + laterRivalsOnWin / (1 - noRivalOnWin));
      const winValue = noRivalOnWin * pot + continueAfterWin;
      let value = own.win_probability * winValue;
      if (own.week <= lastRebuyLossWeek) {
        const canRebuy = Math.max(0, 1 - oneRivalOnLoss);
        const rebuyValue = Math.max(
          0,
          (tailSurvival * (pot + buybackCost + rivalRebuysOnLoss * buybackCost)) /
            (1 + laterRivalsOnLoss) -
            buybackCost,
        );
        value += (1 - own.win_probability) * canRebuy * rebuyValue;
      }
      if (value > bestValue + 1e-10) {
        best = own;
        bestValue = value;
      }
    }
    if (stateKey !== null) {
      if (choiceCache.size >= 50_000) {
        choiceCache.clear();
      }
      choiceCache.set(stateKey, best);
    }
    return best;
  };
}

/** Current default: choose future picks from a pool-aware EV lookahead. */
export const poolAwareOwnFuturePickStrategy: OwnFuturePickStrategy = {
  create: ({
    rivals,
    forecasts,
    buyback_cost,
    last_rebuy_loss_week,
    rebuy_probability,
    terminal_value,
  }) =>
    createFuturePickPolicy(
      rivals,
      forecasts,
      buyback_cost,
      rebuy_probability,
      last_rebuy_loss_week,
      terminal_value,
    ),
};
