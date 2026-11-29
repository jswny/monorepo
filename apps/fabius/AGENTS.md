# Fabius

## Model and replay

- Keep [the decision snapshot](src/model/pool-decision.ts) reproducible. Production decisions and local replays use the same model boundary. Version changes to the default policy so cached calculations and sensitivity results retain their meaning.
- Keep outcomes shared across entries picking the same game, and preserve team availability per entry. Use confirmed kickoffs to close picks and official finals to settle them. Keep pregame projections available for games in progress.
- Keep replay inputs limited to information available at each decision time. Exclude priors calibrated on the replay season when reporting held-out results. See the [backtest methodology](backtests/methodology.md) for fixture provenance and evaluation assumptions. Keep live calculation archives private because they contain pool snapshots.

## Operation

- Adopt the existing `fabius` Worker with its six SQLite Durable Object namespaces, hourly historical-odds cron, and private calculation bucket.
- Keep analysis work on resumable alarms. Archive the exact input snapshot before exposing a completed calculation, and run sensitivity replays from the archived snapshot.
- Keep the workbook export URL and signing key in Worker secrets or the ignored local `.dev.vars`. The Kalshi signer needs the complete multiline PEM and its matching key ID.
