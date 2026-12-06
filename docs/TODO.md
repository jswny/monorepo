# TODO

- Scope Workers Builds checks to the app being released and its workspace dependencies once Vite+ ships the [npm workspace dependency fix](https://github.com/voidzero-dev/vite-task/pull/999). Before changing the build triggers, verify that Vite+ schedules Trajan's tests and its shared-library tests with the transitive selector. Keep `npm run check` as the full-repo check.

## Sturm Discord audit

1. Include reply and thread-starter references in the live window. Expose supported embed content and selected attachments on demand.
2. Prefer fresh Discord evidence when a message was edited or deleted. Preserve the original Pi transcript as history.
3. Make channel brief freshness account for edits to messages it already saw, including when an edit leaves the newest message ID unchanged.
4. Make prior Sturm replies available from Discord when their corresponding Pi history is unavailable after a reset or compaction.
5. Resolve the current channel name and topic when a scheduled turn fires. Preserve the creator attribution captured at schedule acceptance.
6. Record the exact source channel or thread ID on new guild-memory entries so admins can trace and remove individual records.
7. Verify the live bot permissions and Message Content intent for Sturm's Discord history and message lookup paths.
