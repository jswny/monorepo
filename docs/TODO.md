# TODO

- Scope Workers Builds checks to the app being released and its workspace dependencies once Vite+ ships the [npm workspace dependency fix](https://github.com/voidzero-dev/vite-task/pull/999). Before changing the build triggers, verify that Vite+ schedules Trajan's tests and its shared-library tests with the transitive selector. Keep `npm run check` as the full-repo check.

## Sturm Discord audit

- Expose supported embed content on demand.

## Sturm prompt construction audit

- Audit how Sturm assembles system prompts, tool definitions, and model-facing transcripts for chat turns and background tasks. Compare the implementation with Pi Durable's documented APIs and lifecycle, including where Sturm injects context and how Pi handles compaction and recovery. Check for duplicated context, unnecessary tokens, and avoidable changes to the cacheable prompt prefix.
- Revisit automatic correction of channel briefs and guild memory if edits or deletions lead to stale background writes in practice. Check how long evidence waited for reflection before choosing a correction strategy.
