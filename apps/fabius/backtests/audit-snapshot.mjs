import { readFileSync } from "node:fs";
import { auditSingleEntrySnapshot } from "./single-entry-audit.mjs";

const path = process.argv[2];
if (!path || path.startsWith("--")) {
  throw new Error(
    "Usage: node backtests/audit-snapshot.mjs <snapshot-or-calculation.json> [--samples=N] [--seeds=N]",
  );
}
function option(name, fallback, min, max) {
  const argument = process.argv.find((item) => item.startsWith(`--${name}=`));
  const value = argument ? Number(argument.slice(name.length + 3)) : fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`--${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}
const source = JSON.parse(readFileSync(path, "utf8"));
const snapshot = source.snapshot ?? source;
process.stdout.write(
  JSON.stringify(
    auditSingleEntrySnapshot(snapshot, {
      samples: option("samples", 4096, 40, 1_000_000),
      seeds: option("seeds", 3, 1, 20),
    }),
    null,
    2,
  ) + "\n",
);
