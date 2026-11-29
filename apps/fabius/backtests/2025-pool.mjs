import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { NFL_TEAM_CODES } from "../src/data/team-codes.ts";

const teamCodes = new Set(NFL_TEAM_CODES);

/** Validate and adapt the anonymous pool fixture without loading game or odds data. */
export function load2025Pool() {
  const fixture = JSON.parse(
    readFileSync(new URL("./fixtures/2025-pool.json", import.meta.url), "utf8"),
  );
  assert.equal(fixture.season, 2025);
  const weeks = fixture.weeks;
  assert.ok(weeks.length > 0);
  assert.deepEqual(
    weeks.map(({ week }) => week),
    weeks.map((_, index) => index + 1),
  );
  const initialEntries = new Set(weeks[0].entries.map(({ entry_id }) => entry_id));
  assert.equal(initialEntries.size, weeks[0].entries.length);
  const usedByEntry = new Map();
  for (const week of weeks) {
    const seen = new Set();
    for (const entry of week.entries) {
      assert.match(entry.entry_id, /^entry-\d{3}$/);
      assert.ok(initialEntries.has(entry.entry_id));
      assert.ok(!seen.has(entry.entry_id), `Duplicate entry in Week ${week.week}`);
      seen.add(entry.entry_id);
      assert.ok(teamCodes.has(entry.pick));
      assert.ok(["won", "lost", "tied"].includes(entry.result));
      const used = usedByEntry.get(entry.entry_id) ?? new Set();
      assert.ok(!used.has(entry.pick), `Repeated team in Week ${week.week}`);
      used.add(entry.pick);
      usedByEntry.set(entry.entry_id, used);
    }
  }
  return {
    retrieved_at: "2025-12-09T00:00:00.000Z",
    weeks: weeks.map(({ week, entries }) => ({
      week,
      entries: entries.map((entry) => ({ ...entry, pick_source: "sheet", buyback: "unrecorded" })),
    })),
  };
}
