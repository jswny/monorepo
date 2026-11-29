import assert from "node:assert/strict";
import { resolve } from "node:path";
import { loadBacktestData } from "./2025-rival-picks.mjs";
import {
  currentWeekPopularityScale,
  fitCurrentWeekEffects,
  historicalPickObservations,
  learnRivalPickModel,
  pickChoiceProbability,
} from "../src/model/rival-pick-learning.ts";
import { hash, random } from "../src/model/model-random.ts";

const summarize = (rows) => {
  const heldOut = rows.reduce((sum, row) => sum + row.held_out, 0);
  const baselineNll = rows.reduce((sum, row) => sum + row.baseline_nll, 0);
  const popularityNll = rows.reduce((sum, row) => sum + row.popularity_nll, 0);
  const policyNll = rows.reduce((sum, row) => sum + row.policy_nll, 0);
  return {
    held_out_scores: heldOut,
    baseline_mean_nll: baselineNll / heldOut,
    popularity_mean_nll: popularityNll / heldOut,
    policy_mean_nll: policyNll / heldOut,
    improvement_per_pick: (baselineNll - popularityNll) / heldOut,
  };
};

const LAST_REBUY_LOSS_WEEK = 5;
const REVEAL_FRACTIONS = [0.25, 0.5, 0.75];
const REPEATS = 20;
const SMALL_FIELD_EFFECT_SCALES = [0, 0.25, 0.5, 0.75, 1];

export function revealedEntryIds(entries, week, fraction, repeat) {
  assert.ok(fraction > 0 && fraction < 1);
  assert.ok(entries.length >= 2);
  const ids = entries.map((entry) => entry.entry_id).sort();
  const rng = random(hash(`2025-popularity:${week}:${fraction}:${repeat}`));
  for (let index = ids.length - 1; index > 0; index--) {
    const other = Math.floor(rng() * (index + 1));
    [ids[index], ids[other]] = [ids[other], ids[index]];
  }
  const count = Math.max(1, Math.min(ids.length - 1, Math.floor(ids.length * fraction)));
  return new Set(ids.slice(0, count));
}

function betaForWeek(data, week) {
  const earlier = { ...data.pool, weeks: data.pool.weeks.filter((item) => item.week < week) };
  const model = learnRivalPickModel(
    earlier,
    data.odds,
    data.games,
    [],
    week,
    LAST_REBUY_LOSS_WEEK,
    0,
  );
  assert.equal(model.current_week_observations, 0);
  return week <= LAST_REBUY_LOSS_WEEK ? model.pre_rebuy_beta : model.post_rebuy_beta;
}

/** Score hidden current-week picks after revealing only the chosen entries' picks. */
export function scorePopularitySplit(data, week, fraction, repeat, beta = betaForWeek(data, week)) {
  const current = data.pool.weeks.find((item) => item.week === week);
  assert.ok(current, `Missing Week ${week}`);
  const revealed = revealedEntryIds(current.entries, week, fraction, repeat);
  const priorWeeks = data.pool.weeks.filter((item) => item.week < week);
  const trainingPool = {
    ...data.pool,
    weeks: [
      ...priorWeeks,
      { week, entries: current.entries.filter((entry) => revealed.has(entry.entry_id)) },
    ],
  };
  const fullPool = { ...data.pool, weeks: [...priorWeeks, current] };
  const training = historicalPickObservations(trainingPool, data.odds, data.games, week);
  const all = historicalPickObservations(fullPool, data.odds, data.games, week);
  assert.ok(training && all, `Week ${week} lacks complete odds`);
  assert.equal(training.length, revealed.size, `Week ${week} has an unscorable revealed pick`);
  assert.equal(all.length, current.entries.length, `Week ${week} has an unscorable hidden pick`);
  const heldOut = all.filter((observation) => !revealed.has(observation.entry_id));
  assert.equal(heldOut.length, all.length - training.length);
  const effects = fitCurrentWeekEffects(training, beta);
  let baselineNll = 0;
  let popularityNll = 0;
  const scaledNll = new Map(SMALL_FIELD_EFFECT_SCALES.map((scale) => [scale, 0]));
  const scaledEffects = new Map(
    SMALL_FIELD_EFFECT_SCALES.map((scale) => [
      scale,
      new Map([...effects].map(([team, effect]) => [team, effect * scale])),
    ]),
  );
  for (const observation of heldOut) {
    const baseline = pickChoiceProbability(observation, beta);
    const updated = pickChoiceProbability(observation, beta, effects);
    assert.ok(baseline > 0 && updated > 0);
    baselineNll -= Math.log(baseline);
    popularityNll -= Math.log(updated);
    for (const scale of SMALL_FIELD_EFFECT_SCALES) {
      scaledNll.set(
        scale,
        scaledNll.get(scale) -
          Math.log(pickChoiceProbability(observation, beta, scaledEffects.get(scale))),
      );
    }
  }
  assert.ok(Math.abs(scaledNll.get(0) - baselineNll) < 1e-10);
  assert.ok(Math.abs(scaledNll.get(1) - popularityNll) < 1e-10);
  const policyScale = currentWeekPopularityScale(current.entries.length);
  return {
    week,
    fraction,
    repeat,
    revealed: training.length,
    held_out: heldOut.length,
    beta,
    effects: Object.fromEntries(effects),
    baseline_nll: baselineNll,
    popularity_nll: popularityNll,
    policy_scale: policyScale,
    policy_nll: scaledNll.get(policyScale),
    scaled_nll: Object.fromEntries(scaledNll),
  };
}

export function runPopularityBacktest(data = loadBacktestData()) {
  const weeks = data.pool.weeks.map(({ week }) => ({ week, beta: betaForWeek(data, week) }));
  const smallFieldWeeks = new Set(
    data.pool.weeks.filter((week) => week.entries.length <= 15).map((week) => week.week),
  );
  const smallFieldPicks = data.pool.weeks
    .filter((week) => smallFieldWeeks.has(week.week))
    .reduce((sum, week) => sum + week.entries.length, 0);

  const fractions = REVEAL_FRACTIONS.map((fraction) => {
    const rows = weeks.flatMap(({ week, beta }) =>
      Array.from({ length: REPEATS }, (_, repeat) =>
        scorePopularitySplit(data, week, fraction, repeat, beta),
      ),
    );
    const smallRows = rows.filter((row) => smallFieldWeeks.has(row.week));
    return {
      fraction,
      splits: rows.length,
      ...summarize(rows),
      rebuy_weeks: summarize(rows.filter((row) => row.week <= LAST_REBUY_LOSS_WEEK)),
      post_rebuy_weeks: summarize(rows.filter((row) => row.week > LAST_REBUY_LOSS_WEEK)),
      small_field_weeks: summarize(smallRows),
      small_field_effect_scales: SMALL_FIELD_EFFECT_SCALES.map((scale) => {
        const heldOut = smallRows.reduce((sum, row) => sum + row.held_out, 0);
        return {
          scale,
          held_out_scores: heldOut,
          mean_nll: smallRows.reduce((sum, row) => sum + row.scaled_nll[scale], 0) / heldOut,
        };
      }),
      weeks: weeks.map(({ week }) => {
        const weekRows = rows.filter((row) => row.week === week);
        const weekHeldOut = weekRows.reduce((sum, row) => sum + row.held_out, 0);
        return {
          week,
          held_out_scores: weekHeldOut,
          improvement_per_pick:
            weekRows.reduce((sum, row) => sum + row.baseline_nll - row.popularity_nll, 0) /
            weekHeldOut,
        };
      }),
    };
  });
  return {
    season: data.odds.season,
    unique_picks: data.pool.weeks.reduce((sum, week) => sum + week.entries.length, 0),
    small_field_unique_picks: smallFieldPicks,
    repeats_per_week: REPEATS,
    fractions,
  };
}

if (process.argv[1] && import.meta.filename === resolve(process.argv[1])) {
  const result = runPopularityBacktest();
  if (process.argv.includes("--json")) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } else {
    process.stdout.write(
      `2025 current-week popularity backtest: ${result.unique_picks} unique picks, ${result.repeats_per_week} deterministic splits per week` +
        "\n",
    );
    process.stdout.write(
      "Revealed  Hidden scores  Baseline NLL  Popularity NLL  Improvement  W1-5  Small field" +
        "\n",
    );
    for (const row of result.fractions) {
      process.stdout.write(
        `${`${Math.round(row.fraction * 100)}%`.padStart(8)}  ${String(
          row.held_out_scores,
        ).padStart(13)}  ${row.baseline_mean_nll.toFixed(3).padStart(12)}  ${row.popularity_mean_nll
          .toFixed(3)
          .padStart(
            14,
          )}  ${row.improvement_per_pick.toFixed(4).padStart(11)}  ${row.rebuy_weeks.improvement_per_pick
          .toFixed(4)
          .padStart(5)}  ${row.small_field_weeks.improvement_per_pick.toFixed(4).padStart(11)}` +
          "\n",
      );
    }
    process.stdout.write(
      "Positive improvement means the popularity effect predicted hidden picks better." + "\n",
    );
    process.stdout.write(
      `Small-field sensitivity (${result.small_field_unique_picks} unique picks; scale relative to original full effect; lower NLL is better):` +
        "\n",
    );
    for (const row of result.fractions) {
      process.stdout.write(
        `${Math.round(row.fraction * 100)}% revealed: ${row.small_field_effect_scales
          .map(({ scale, mean_nll }) => `${scale}: ${mean_nll.toFixed(4)}`)
          .join("  ")}` + "\n",
      );
    }
    process.stdout.write(
      "The live small-field policy now uses scale 0.5; large fields use scale 1." + "\n",
    );
  }
}
