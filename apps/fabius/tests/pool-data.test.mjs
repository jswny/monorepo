import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { zipSync, strToU8 } from "fflate";
import { parseXlsxWorkbook } from "../src/data/xlsx-workbook.ts";
import { poolSnapshotFromWorkbook, summarizePool } from "../src/data/pool-data.ts";
import { summarizePoolPickWeeks } from "../src/data/pool-picks.ts";
import { pickMatchup } from "../src/data/pick-matchup.ts";
import {
  getPoolEntry,
  getPoolTeamAvailability,
  listPoolEntries,
} from "../src/data/pool-entries.ts";
import { resolvePoolResults } from "../src/data/pool-results.ts";
import { fromPoolTeamName } from "../src/data/team-codes.ts";

test("XLSX reader discovers tabs and resolves shared strings by cell address", () => {
  const bytes = zipSync({
    "xl/workbook.xml": strToU8(
      '<workbook><sheets><sheet name="Week 1" r:id="rId1"/></sheets></workbook>',
    ),
    "xl/_rels/workbook.xml.rels": strToU8(
      '<Relationships><Relationship Id="rId1" Target="/xl/worksheets/sheet1.xml"/></Relationships>',
    ),
    "xl/sharedStrings.xml": strToU8(
      "<sst><si/><si><t>Name</t></si><si><t>Pick</t></si><si><t>Result</t></si><si><t>Buy Back?</t></si><si><t>Jets</t></si></sst>",
    ),
    "xl/worksheets/sheet1.xml": strToU8(
      '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>1</v></c><c r="B1" t="s"><v>2</v></c><c r="C1" t="s"><v>3</v></c><c r="D1" t="s"><v>4</v></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>Entry A</t></is></c><c r="B2" t="s"><v>5</v></c><c r="C2" t="s"><v>0</v></c><c r="D2" t="inlineStr"><is><t>Yes</t></is></c></row></sheetData></worksheet>',
    ),
  });
  assert.deepEqual(parseXlsxWorkbook(bytes), [
    {
      name: "Week 1",
      rows: [
        ["Name", "Pick", "Result", "Buy Back?"],
        ["Entry A", "Jets", "", "Yes"],
      ],
    },
  ]);
});

test("pool adapter keeps per-entry history and distinguishes confirmed from unresolved buybacks", () => {
  const header = ["Name", "Pick", "Result", "Buy Back?", "Week 1"];
  const sheets = [
    { name: "Notes", rows: [["ignore me"]] },
    {
      name: "Week 1",
      rows: [
        header,
        ["Entry A", "Jets", "Won", "x"],
        ["Entry B", "Jaguars", "Lost", ""],
        ["Entry C", "Raiders", "Lost", ""],
      ],
    },
    {
      name: "Week 2",
      rows: [
        header,
        ["Entry A", "Panthers", "", "", "Jets"],
        ["Entry B", "Falcons *AUTOPICK*", "", "Yes", "Jaguars"],
        ["Entry C", "", "", "???", "Raiders"],
      ],
    },
  ];
  const snapshot = poolSnapshotFromWorkbook(sheets, new Date("2026-09-26T00:00:00Z"));
  assert.equal(snapshot.weeks[1].entries[1].pick, "ATL");
  assert.equal(snapshot.weeks[1].entries[1].display_name, "Entry B");
  assert.equal(snapshot.weeks[0].entries[0].buyback, "none");
  assert.ok(snapshot.weeks[0].entries.every((entry) => entry.result === "pending"));
  const games = [
    { game_id: "w1-jets", week: 1, home_team: "NYJ", away_team: "BUF" },
    { game_id: "w1-jaguars", week: 1, home_team: "KC", away_team: "JAX" },
    { game_id: "w1-raiders", week: 1, home_team: "DEN", away_team: "LV" },
  ];
  const resolved = resolvePoolResults(snapshot, games, {
    "w1-jets": "home",
    "w1-jaguars": "home",
    "w1-raiders": "home",
  });
  assert.deepEqual(summarizePool(resolved), {
    latest_week: 2,
    latest_week_complete: false,
    entries_listed: 3,
    current_week_survived: 0,
    current_week_eliminated: 0,
    current_week_pending: 3,
    confirmed_continuing: 2,
    buyback_unresolved: 1,
    picks_recorded: 2,
    last_completed_week: 1,
    last_week_wins: 1,
    last_week_losses_or_ties: 2,
    retrieved_at: "2026-09-26T00:00:00.000Z",
  });
  assert.equal(fromPoolTeamName("Bucs"), "TB");
  assert.deepEqual(getPoolEntry(resolved, "entry b").used_teams, ["JAX"]);
  assert.deepEqual(getPoolEntry(resolved, "entry b").current_pick, { week: 2, team: "ATL" });
  assert.throws(() =>
    poolSnapshotFromWorkbook([
      { name: "Week 1", rows: [header, ["Entry", "Mystery Team", "", ""]] },
    ]),
  );
});

test("the buyback column is required through Week 6 but can disappear in Week 7", () => {
  const withBuyback = ["Name", "Pick", "Buy Back?"];
  const withoutBuyback = ["Name", "Pick", "Result"];
  const base = [{ name: "Week 1", rows: [withBuyback, ["Entry A", "Jets", ""]] }];
  const week6 = { name: "Week 6", rows: [withBuyback, ["Entry A", "Panthers", "Yes"]] };
  const week7 = { name: "Week 7", rows: [withoutBuyback, ["Entry A", "Bills", ""]] };
  const snapshot = poolSnapshotFromWorkbook([...base, week6, week7]);
  assert.equal(snapshot.weeks[1].entries[0].buyback, "confirmed");
  assert.equal(snapshot.weeks[2].entries[0].buyback, "none");
  assert.equal(snapshot.weeks[2].entries[0].pick, "BUF");
  assert.throws(
    () =>
      poolSnapshotFromWorkbook([
        ...base,
        { ...week6, rows: [withoutBuyback, ["Entry A", "Panthers", ""]] },
      ]),
    /Week 6 is missing the Buy Back\? column/,
  );
});

test("official finals alone determine pick results, including ties", () => {
  const snapshot = poolSnapshotFromWorkbook([
    {
      name: "Week 1",
      rows: [
        ["Name", "Pick", "Buy Back?", "Result"],
        ["Winner", "Jets", "", "not reliable"],
        ["Loser", "Bills", "", "Won"],
        ["Tied", "Panthers", "", "Won"],
        ["Unknown", "", "", "Won"],
      ],
    },
  ]);
  const games = [
    { game_id: "jets-bills", week: 1, home_team: "NYJ", away_team: "BUF" },
    { game_id: "panthers-falcons", week: 1, home_team: "CAR", away_team: "ATL" },
  ];
  const inProgress = resolvePoolResults(snapshot, games, {});
  assert.ok(inProgress.weeks[0].entries.every((entry) => entry.result === "pending"));
  const final = resolvePoolResults(snapshot, games, {
    "jets-bills": "home",
    "panthers-falcons": "tie",
  });
  assert.deepEqual(
    final.weeks[0].entries.map((entry) => entry.result),
    ["won", "lost", "tied", "pending"],
  );
  const summary = summarizePool(final);
  assert.deepEqual(
    [summary.current_week_survived, summary.current_week_eliminated, summary.current_week_pending],
    [1, 2, 1],
  );
  assert.ok(snapshot.weeks[0].entries.every((entry) => entry.result === "pending"));
});

test("pool pick breakdown ranks recorded picks and distinguishes forecasts from official results", () => {
  const snapshot = poolSnapshotFromWorkbook([
    {
      name: "Week 1",
      rows: [
        ["Name", "Pick", "Buy Back?"],
        ["A", "Jets", ""],
        ["B", "Jets", ""],
        ["C", "Bills", ""],
        ["D", "Panthers", ""],
        ["E", "Falcons", ""],
        ["F", "Chiefs", ""],
        ["G", "Raiders", ""],
        ["H", "", ""],
      ],
    },
  ]);
  const games = [
    { game_id: "jets-bills", week: 1, home_team: "NYJ", away_team: "BUF", status: "final" },
    {
      game_id: "panthers-falcons",
      week: 1,
      home_team: "CAR",
      away_team: "ATL",
      status: "scheduled",
      kickoff_confirmed: true,
      kickoff_at: "2026-09-28T00:00:00Z",
    },
    {
      game_id: "chiefs-broncos",
      week: 1,
      home_team: "KC",
      away_team: "DEN",
      status: "in_progress",
    },
  ];
  const resolved = resolvePoolResults(snapshot, games, { "jets-bills": "home" });
  const [week] = summarizePoolPickWeeks(
    resolved,
    games,
    [
      { week: 1, team: "CAR", win_probability: 0.63 },
      { week: 1, team: "KC", win_probability: 0.7 },
    ],
    Date.parse("2026-09-27T00:00:00Z"),
  );
  assert.equal(week.entries_listed, 8);
  assert.equal(week.picks_recorded, 7);
  assert.deepEqual(
    week.teams.map(({ team, count, status, win_probability }) => [
      team,
      count,
      status,
      win_probability,
    ]),
    [
      ["NYJ", 2, "won", null],
      ["ATL", 1, "scheduled", null],
      ["BUF", 1, "lost", null],
      ["CAR", 1, "scheduled", 0.63],
      ["KC", 1, "in_progress", null],
      ["LV", 1, "pending", null],
    ],
  );
  assert.deepEqual(week.teams.find(({ team }) => team === "CAR").matchup, {
    opponent: "ATL",
    side: "home",
    kickoff_at: "2026-09-28T00:00:00Z",
    neutral_site: false,
    score: null,
  });
  assert.deepEqual(week.teams.find(({ team }) => team === "ATL").matchup, {
    opponent: "CAR",
    side: "away",
    kickoff_at: "2026-09-28T00:00:00Z",
    neutral_site: false,
    score: null,
  });
  assert.equal(week.teams.find(({ team }) => team === "LV").matchup, null);
});

test("pick matchup omits unconfirmed kickoff and preserves neutral-site designation", () => {
  const game = {
    home_team: "NYJ",
    away_team: "BUF",
    kickoff_at: "2026-09-28T00:00:00Z",
    kickoff_confirmed: false,
    neutral_site: true,
  };
  assert.deepEqual(pickMatchup("BUF", game), {
    opponent: "NYJ",
    side: "away",
    kickoff_at: null,
    neutral_site: true,
    score: null,
  });
  assert.equal(pickMatchup("CHI", game), null);
});

test("pick matchup reports scores from the picked team's perspective", () => {
  const game = {
    home_team: "NYJ",
    away_team: "BUF",
    status: "final",
    home_score: 17,
    away_score: 24,
  };
  assert.deepEqual(pickMatchup("NYJ", game).score, { team: 17, opponent: 24, status: "final" });
  assert.deepEqual(pickMatchup("BUF", game).score, { team: 24, opponent: 17, status: "final" });
  assert.equal(pickMatchup("NYJ", { ...game, status: "scheduled" }).score, null);
  assert.equal(pickMatchup("NYJ", { ...game, home_score: undefined }).score, null);
});

test("selected entry inherits completed picks while current pick remains a preview", () => {
  const header = ["Name", "Pick", "Result", "Buy Back?"];
  const snapshot = poolSnapshotFromWorkbook([
    {
      name: "Week 1",
      rows: [header, ["My Entry", "Jets", "Won", ""], ["Out Entry", "Bears", "Lost", ""]],
    },
    { name: "Week 2", rows: [header, ["My Entry", "Panthers", "Won", ""]] },
    { name: "Week 3", rows: [header, ["My Entry", "Chiefs", "", ""]] },
  ]);
  assert.deepEqual(listPoolEntries(snapshot), [
    {
      entry_id: "my entry",
      display_name: "My Entry",
      listed_in_latest_week: true,
      current_week_pick: "KC",
      used_teams: ["NYJ", "CAR"],
    },
    {
      entry_id: "out entry",
      display_name: "Out Entry",
      listed_in_latest_week: false,
      current_week_pick: null,
      used_teams: ["CHI"],
    },
  ]);
  const entry = getPoolEntry(snapshot, "my entry");
  assert.deepEqual(entry.used_teams, ["NYJ", "CAR"]);
  assert.deepEqual(entry.current_pick, { week: 3, team: "KC" });
  assert.deepEqual(
    entry.past_picks.map(({ week, team }) => [week, team]),
    [
      [1, "NYJ"],
      [2, "CAR"],
    ],
  );
  assert.equal(getPoolEntry(snapshot, "missing"), null);

  snapshot.weeks[2].entries[0].result = "won";
  assert.deepEqual(getPoolEntry(snapshot, "my entry").used_teams, ["NYJ", "CAR", "KC"]);
  assert.equal(getPoolEntry(snapshot, "my entry").current_pick, null);
});

function entry(display_name, pick, result, buyback = "none") {
  return { entry_id: display_name.toLowerCase(), display_name, pick, result, buyback };
}

test("team availability retains buyback pick history and excludes eliminated or unconfirmed entries", () => {
  const snapshot = {
    retrieved_at: "2026-10-10T00:00:00Z",
    weeks: [
      {
        week: 1,
        entries: [
          entry("Bay", "BUF", "lost"),
          entry("Cedar", "NYJ", "won"),
          entry("Delta", "LV", "won"),
          entry("Elm", "CLE", "lost"),
          entry("Fir", "TEN", "won"),
          entry("Grove", "DAL", "won"),
        ],
      },
      {
        week: 2,
        entries: [
          entry("Bay", "KC", "pending", "confirmed"),
          { ...entry("Cedar", "BAL", "won"), historical_picks: [{ week: 1, team: "NYJ" }] },
          entry("Delta", "ATL", "lost"),
          entry("Elm", null, "pending", "uncertain"),
          entry("Fir", "HOU", "tied"),
        ],
      },
    ],
  };

  assert.deepEqual(getPoolTeamAvailability(snapshot), {
    week: 2,
    uncertain_entries: 1,
    entries: [
      { entry_id: "bay", display_name: "Bay", used_teams: ["BUF"], current_pick: "KC" },
      { entry_id: "cedar", display_name: "Cedar", used_teams: ["NYJ", "BAL"], current_pick: null },
      { entry_id: "grove", display_name: "Grove", used_teams: ["DAL"], current_pick: null },
    ],
  });
});
