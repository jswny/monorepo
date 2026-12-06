# TODO

- Scope Workers Builds checks to the app being released and its workspace dependencies once Vite+ ships the [npm workspace dependency fix](https://github.com/voidzero-dev/vite-task/pull/999). Before changing the build triggers, verify that Vite+ schedules Trajan's tests and its shared-library tests with the transitive selector. Keep `npm run check` as the full-repo check.

## Sturm Discord audit

- Expose supported embed content on demand.

## Sturm prompt construction audit

- Audit how Sturm assembles system prompts, tool definitions, and model-facing transcripts for chat turns and background tasks. Compare the implementation with Pi Durable's documented APIs and lifecycle, including where Sturm injects context and how Pi handles compaction and recovery. Check for duplicated context, unnecessary tokens, and avoidable changes to the cacheable prompt prefix.
- Audit how the live Discord snapshot, channel brief, and message lookups contribute to the model's current view of the channel. Account for edits even when the newest message ID stays the same. Distinguish known deletions from messages absent from the fetched window. Check that snapshot references give Sturm the Discord message IDs it needs for on-demand lookup after reset or compaction. Preserve what Sturm originally saw in the Pi transcript.
- Give scheduled turns the same current channel context as `/c` turns. Resolve mutable channel details such as name and topic by channel ID when the turn runs, since the scheduler supplies no Discord interaction. Represent the trigger as channel automation and keep creator attribution from schedule acceptance.
