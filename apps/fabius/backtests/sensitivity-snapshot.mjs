import { readFileSync } from "node:fs";
import { auditDecisionSensitivity } from "./decision-sensitivity.mjs";

const path = process.argv[2];
if (!path || path.startsWith("--")) {
  throw new Error(
    "Usage: node backtests/sensitivity-snapshot.mjs <snapshot-or-calculation.json> [--samples=N] [--seeds=N] [--forecast-points=N]",
  );
}
function numericOption(name, fallback, min, max, integer = true) {
  const argument = process.argv.find((item) => item.startsWith(`--${name}=`));
  const value = argument ? Number(argument.slice(name.length + 3)) : fallback;
  if (
    !Number.isFinite(value) ||
    (integer && !Number.isInteger(value)) ||
    value < min ||
    value > max
  ) {
    throw new Error(
      `--${name} must be ${integer ? "an integer" : "a number"} from ${min} to ${max}`,
    );
  }
  return value;
}
const input = JSON.parse(readFileSync(path, "utf8"));
const snapshot = input.snapshot ?? input;
const report = auditDecisionSensitivity(snapshot, {
  samples: numericOption("samples", 4096, 40, 1_000_000),
  seeds: numericOption("seeds", 2, 1, 20),
  forecastPoints: numericOption("forecast-points", 0.03, 0.001, 0.1, false),
});
const archived =
  input.snapshot && input.result
    ? {
        archived_recommendation:
          input.result.recommended_picks?.join(",") ?? input.result.recommended_team ?? "STOP",
        archived_samples_per_scenario: input.result.samples_per_scenario,
        archived_candidate_scope: input.result.candidate_scope ?? "all",
      }
    : {};
process.stdout.write(JSON.stringify({ ...report, ...archived }, null, 2) + "\n");
