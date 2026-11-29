import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseCsv } from "../src/data/csv.ts";
import { fromElwayCode } from "../src/data/team-codes.ts";

const manifest = JSON.parse(
  readFileSync(new URL("./fixtures/2025-elway/manifest.json", import.meta.url), "utf8"),
);
const extraGames = JSON.parse(
  readFileSync(new URL("./fixtures/2025-weeks-15-18-games.json", import.meta.url), "utf8"),
);

/** Join the dated, locally pinned Silver Bulletin chart data to the ESPN schedule. */
export function load2025ElwayWeek(week, existingGames) {
  const item = manifest.snapshots.find((snapshot) => snapshot.week === week);
  assert.ok(item, `No archived ELWAY forecast for Week ${week}`);
  assert.equal(extraGames.season, 2025);
  const games = [...existingGames, ...extraGames.games];
  assert.equal(games.length, 272);
  const fixture = readFileSync(
    new URL(`./fixtures/2025-elway/week-${week}.csv`, import.meta.url),
    "utf8",
  );
  assert.equal(
    createHash("sha256").update(fixture).digest("hex"),
    item.sha256,
    `Week ${week} ELWAY fixture has changed`,
  );
  const [header, ...rows] = parseCsv(fixture);
  assert.deepEqual(header?.slice(0, 7), [
    "Week",
    "Home",
    "Avg. pts.",
    "Win prob.",
    "Away",
    "Avg. pts.",
    "Win prob.",
  ]);
  const firstKickoff = Math.min(
    ...games.flatMap((game) => (game.week === week ? [Date.parse(game.kickoff_at)] : [])),
  );
  assert.ok(Number.isFinite(firstKickoff));
  const decisionAt = firstKickoff - 60 * 60 * 1000;
  assert.ok(
    Date.parse(item.published_at) < decisionAt,
    `Week ${week} forecast was unavailable at the decision time`,
  );
  const byKey = new Map(
    games.map((game) => [`${game.week}:${game.home_team}:${game.away_team}`, game]),
  );
  assert.equal(byKey.size, games.length, "2025 schedule contains duplicate games");
  const forecasts = [];
  const seen = new Set();
  for (const row of rows) {
    if (!row[1] && !row[4]) {
      assert.ok(
        row.slice(1).every((value) => !value),
        "Invalid ELWAY padding row",
      );
      continue; // Chart padding for weeks with fewer than 16 games.
    }
    assert.ok(row[1] && row[4], `Incomplete ELWAY row in Week ${week} fixture`);
    const projectedWeek = Number(row[0]);
    const home = fromElwayCode(row[1]);
    const away = fromElwayCode(row[4]);
    const homeWin = Number(row[3]) / 100;
    const awayWin = Number(row[6]) / 100;
    assert.ok(Number.isInteger(projectedWeek) && projectedWeek >= week && projectedWeek <= 18);
    assert.ok(
      Number.isFinite(homeWin) &&
        Number.isFinite(awayWin) &&
        homeWin >= 0 &&
        awayWin >= 0 &&
        homeWin + awayWin <= 1.001,
    );
    const key = `${projectedWeek}:${home}:${away}`;
    assert.ok(!seen.has(key), `Duplicate ELWAY forecast ${key}`);
    seen.add(key);
    const game = byKey.get(key);
    assert.ok(game, `ELWAY forecast ${key} does not match the ESPN schedule`);
    forecasts.push({
      game_id: game.game_id,
      week: projectedWeek,
      kickoff_at: game.kickoff_at,
      kickoff_confirmed: true,
      home_team: home,
      away_team: away,
      home_win: homeWin,
      away_win: awayWin,
    });
  }
  const expected = games.filter((game) => game.week >= week);
  assert.equal(forecasts.length, expected.length, `Week ${week} ELWAY fixture omits a future game`);
  return {
    week,
    version: item.version,
    source_url: `${manifest.chart}${item.version}/data.csv`,
    published_at: item.published_at,
    decision_at: new Date(decisionAt).toISOString(),
    games,
    forecasts,
  };
}
