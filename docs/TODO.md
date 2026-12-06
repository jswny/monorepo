# TODO

- Scope Workers Builds checks to the app being released and its workspace dependencies once Vite+ ships the [npm workspace dependency fix](https://github.com/voidzero-dev/vite-task/pull/999). Before changing the build triggers, verify that Vite+ schedules Trajan's tests and its shared-library tests with the transitive selector. Keep `npm run check` as the full-repo check.

## Sturm Discord audit

1. Make prior Sturm replies available from Discord when their corresponding Pi history is unavailable after a reset or compaction.
2. Resolve the current channel name and topic when a scheduled turn fires. Preserve the creator attribution captured at schedule acceptance.
3. Record the exact source channel or thread ID on new guild-memory entries so admins can trace and remove individual records.
4. Verify the live bot permissions and Message Content intent for Sturm's Discord history and message lookup paths.
5. Expose supported embed content on demand.

## Sturm prompt construction audit

- Audit how Sturm assembles system prompts, tool definitions, and model-facing transcripts for chat turns and background tasks. Compare the implementation with Pi Durable's documented APIs and lifecycle, including where Sturm injects context and how Pi handles compaction and recovery. Check for duplicated context, unnecessary tokens, and avoidable changes to the cacheable prompt prefix.
- Audit how the live Discord snapshot, channel brief, and message lookups contribute to the model's current view of the channel. Account for edits even when the newest message ID stays the same. Distinguish known deletions from messages absent from the fetched window. Preserve what Sturm originally saw in the Pi transcript.
