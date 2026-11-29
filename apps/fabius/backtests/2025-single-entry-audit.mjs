import assert from "node:assert/strict";
import { build2025DecisionState, build2025ModelSnapshot } from "./2025-pool-ev.mjs";
import { getPoolEntry } from "../src/data/pool-entries.ts";
import { auditSingleEntrySnapshot } from "./single-entry-audit.mjs";

function integerArgument(name, fallback, min, max) {
  const argument = process.argv.find((item) => item.startsWith(`--${name}=`));
  const value = argument ? Number(argument.slice(name.length + 3)) : fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`--${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

export function audit2025SingleEntry({ week = 7, entryId, samples = 4096, seeds = 3 } = {}) {
  const state = build2025DecisionState(week);
  const id = entryId ?? state.entrants[0].entry_id;
  const entry = getPoolEntry(state.snapshot, id);
  assert.ok(
    entry && state.entrants.some((item) => item.entry_id === id),
    `Entry ${id} is not active in Week ${week}`,
  );
  const snapshot = build2025ModelSnapshot(state, state.snapshot, id, entry.used_teams, samples);
  return { season: 2025, week, ...auditSingleEntrySnapshot(snapshot, { samples, seeds }) };
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const week = integerArgument("week", 7, 7, 14);
  const samples = integerArgument("samples", 4096, 40, 1_000_000);
  const seeds = integerArgument("seeds", 3, 1, 20);
  const entryId = process.argv.find((item) => item.startsWith("--entry="))?.slice(8);
  process.stdout.write(
    JSON.stringify(audit2025SingleEntry({ week, entryId, samples, seeds }), null, 2) + "\n",
  );
}
