# TODO

- Scope Workers Builds checks to the app being released and its workspace dependencies once Vite+ ships the [npm workspace dependency fix](https://github.com/voidzero-dev/vite-task/pull/999). Before changing the build triggers, verify that Vite+ schedules Trajan's tests and its shared-library tests with the transitive selector. Keep `npm run check` as the full-repo check.

## Sturm Discord audit

1. Make channel brief freshness account for edits to messages it already saw, including when an edit leaves the newest message ID unchanged.
2. Make prior Sturm replies available from Discord when their corresponding Pi history is unavailable after a reset or compaction.
3. Resolve the current channel name and topic when a scheduled turn fires. Preserve the creator attribution captured at schedule acceptance.
4. Record the exact source channel or thread ID on new guild-memory entries so admins can trace and remove individual records.
5. Verify the live bot permissions and Message Content intent for Sturm's Discord history and message lookup paths.
6. Verify that Sturm uses its existing message lookup when a reply depends on the current state of an edited or missing Discord message.
7. Expose supported embed content on demand.

## Sturm prompt construction audit

- Audit how Sturm assembles system prompts, tool definitions, and model-facing transcripts for chat turns and background tasks. Compare the implementation with Pi Durable's documented APIs and lifecycle, including where Sturm injects context and how Pi handles compaction and recovery. Check for duplicated context, unnecessary tokens, and avoidable changes to the cacheable prompt prefix.
