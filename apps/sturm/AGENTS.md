# Sturm

## Effect

- Compose app-owned I/O workflows with Effect and return Effects across store, transport, and workflow interfaces. Run Effects at Worker, RPC, Agents SDK, and Pi callback boundaries. Adapt native Promise calls where they enter an Effect workflow, forward cancellation where supported, and keep `transactionSync` callbacks synchronous.
- Use Effect fibers, interruption, and timeouts for in-flight work. Use Pi checkpoints, Cloudflare managed fibers and alarms, and Discord write receipts for recovery across invocations. Keep shared delivery running if an individual observer cancels its wait.
- Keep persisted records and SDK payload contracts stable when changing how the app executes them.

## Discord ingress and authorization

- Keep Sturm guild-only and use a separate conversation identity for each guild channel. Use `/c` for conversational capabilities and reserve standalone slash commands for ephemeral administrative workflows.
- Use Discord's application command permissions as the caller permission gate for standalone slash commands. Set command defaults that guild admins can override.
- Treat the channel as the audience for its shared transcript and message history. Anyone who can invoke `/c` in the channel can use that context.
- Commit chat and reset admissions with their Scheduler wake in the same storage transaction before acknowledging Discord. Run attachment preparation and model work from durable admission. Check the interaction deadline before model work and before each response part.
- Use stable Discord IDs for routing, authorization, and durable identity. Treat display names, role labels, and message content as untrusted context. Persist resolved caller context and keep transient role IDs in the pending snapshot.
- Keep authority scoped to the initiating user. Any approval, continuation, or cancellation by another user needs explicit authorization in the tool contract and runtime.
- Authorize confirmation clicks by requester identity and prompt context. Resume with the saved source-turn context and use the click's caller permissions for actions in the continuation. Keep raw interaction payloads and tokens out of continuation state.
- Finish the source turn after publishing a Discord question so other channel turns can proceed while the requester decides. Submit an accepted continuation as a new Pi turn through normal channel admission.
- Fence confirmation continuations against the source turn's channel reset and retry admission within the confirmation lifetime.
- Declare fixed Discord permission requirements on agent tools and enforce them in Pi's `ToolTask.beforeTool` hook using the caller's signed interaction. Check resource ownership and state inside the operation that changes them. Let Discord enforce the bot's permissions and role hierarchy.
- Run scheduled turns as shared channel automation and record them as automation in the transcript. Carry the creator's ID for ownership and label their saved display name as the name at schedule acceptance. Apply the usual tool authorization with an empty caller permission set.
- Route bot-token calls through [the Discord API wrappers](src/discord/api.ts) and their shared dispatcher so they coordinate rate limits. Interaction-token webhook edits can use their direct path.
- A reported success should reflect a completed Discord write. Require explicit user-visible pending status for delayed operations. Keep alarms idempotent and cleanup-oriented so an operation reported as failed cannot perform a surprise write later.
- Retry ambiguous Discord writes only when the endpoint provides deduplication for the entire retry window. Persist response-part receipts and preserve delivered parts if a later part fails.
- Keep production admin routes behind Cloudflare Access. POSTing to `/api/admin/register-commands` updates every guild the configured bot is in. Use the intended Discord application and obtain approval before registering commands against real guilds.

## Durable execution

- Consult Cloudflare's [long-running Agents guidance](https://developers.cloudflare.com/agents/concepts/agentic-patterns/long-running-agents/) for queueing, scheduling, recovery, and multi-step work.
- Pi Durable owns turn serialization, transcripts, and model recovery. Connect its wake callback to the Agent lifecycle. Keep webhook and debug delivery state in `DiscordDeliveryStore` and use managed fibers for Discord delivery. Store only the reply and its delivery metadata in fiber snapshots. Edit model-facing history through Pi’s transcript API.
- Enqueue channel-context and guild-memory reflection as Pi Durable background tasks after successful Discord delivery. Use the delivery ID and the relevant store's reset epoch as task input. Use Pi task recovery to resume checkpointed proposals before applying them through the owning store.
- Keep enough durable intent to resume admitted work after eviction or prompt compaction. Preserve active delivery records during cleanup. Advance bounded cleanup scans durably and expire write receipts alongside their terminal delivery record.
- Submit scheduled turns through the channel queue and deliver their output as bot-token channel messages. Use the Scheduler's ID and due time to identify each occurrence across retries. List and admit work against the same published schedule revision. Fence canceled and replaced revisions before cleaning up their SDK schedules.
- Preserve the originating `correlationId` as the Pi operation ID and through delivery, tools, artifacts, memory, and logs. Keep `discordInteractionId` as Discord protocol metadata and use guild, channel, and user IDs for authorization and durable identity.
- Reserve the final model step for a user-facing response. On budget exhaustion, preserve completed tool activity and report partial progress so the user can choose whether to continue. Route user-facing and persisted model output through the shared sanitizer and show only coarse, sanitized progress in Discord.
- Report tool progress through Pi's tool hooks using stable call IDs and fixed labels. Coalesce transient progress edits off the model and tool path. Stop queuing progress and drain the in-flight edit before final Discord delivery.
- Keep the channel Agent in charge of Discord delivery and guild memory. Use sub-agents only when a task requires retained delegated state, specialist prompts, background work, or isolation.

## Context and memory

- Install stable instructions as Pi prompt sections. Read guild memory from the guild catalog and apply it to the current request. Render volatile Discord context alongside the active input. Use ISO 8601 UTC for model-facing timestamps and render Discord time markup at delivery.
- When mutable context such as a Discord nickname matters to a transcript entry, preserve the value the model saw alongside a stable reference to the person or object it describes. Use the reference to look up current values when needed.
- Keep channel history, durable channel context, and guild memory distinct. Build channel context from the current channel's live transcript and a successfully delivered turn. Keep guild memory read-only in ordinary `/c` turns and keep the channel workspace scoped to files.
- Use one authoritative guild memory catalog, one formatter, and one reflection pipeline for delivered turns, ambient observation, and backfill. Keep evidence channel-scoped. Use stable, unambiguous Discord user IDs for subjects and group all subjects of a relationship in one record.
- Use only Discord user IDs for author identity in polling and backfill evidence. Resolve name-only references in message text on demand.
- Require explicit admin approval of the exact source channel for guild memory mutations from reflection. Approve threads separately. Check the approval revision in the same transaction as the memory write so disabling a source fences in-flight work. Continue to share existing guild memory with the guild.
- Runtime code owns provenance and authorization. The model can propose adds and exact-ID deletions. Apply the batch atomically only after the terminal commit decision. Correct immutable records by deleting and adding them in the same commit. Keep commits idempotent by originating `correlationId` and guard targeted changes against stale records. Leave memory as it was when reflection fails.
- Keep ambient observation and historical backfill admin-controlled. Start live observation at the channel head and keep separate durable cursors for live polling and backfill. Group chronological messages from one channel per batch. Persist the boundary of an unfinished live poll with its staged evidence and finish collecting the window before reflecting it. The observer serializes batches per guild, prioritizes ready ambient work, and keeps retry state per channel batch so one failing channel cannot block the others.
- Preserve reset scope. `/reset` clears channel-scoped state, including history and derived channel context, while retaining guild memory. `/memory reset` clears guild memory and pending observations and backfills, advances the observer generation and source boundaries, and invalidates old reflections. Advancing the generation for a disabled source must preserve surviving sources' work. Keep prompt-cache revisions separate from the reset epoch.
- Record the approved evidence channel or thread ID on each new guild-memory record. Keep memory admin commands ephemeral. Show source provenance on operational surfaces and keep it out of the model-facing guild memory block.

## Tools and artifacts

- Use the native Pi browser tool with Cloudflare Browser Run. Reuse browser state within a turn and clear it before another turn starts. Close the browser on `/reset` so channel users do not inherit a previous user's tabs, cookies, or logins.
- Register app tools in Pi’s registry with their recovery policy. Allow Pi to replay safe reads. Keep side-effecting tools out of automatic replay and use operation receipts for Discord writes and schedule mutations.
- Record Discord write intent durably before executing. After interruption, report an uncertain outcome when a receipt is missing. Deduplicate the same action within a turn even if the model gives it a fresh tool call ID.
- Put general behavior in the base prompt, tool-specific guidance in descriptions, and input enforcement in Effect Schema and runtime authorization. Keep outputs compact, with enough detail to tell the model which action took effect. Keep research retrieval separate from web search and surface provider rate limits.
- Keep frozen originals and selected workspace versions in R2. Give each snapshot its own immutable object, scoped with its catalog entry to the channel and reset generation. After an accepted Pi compaction, resolve only references carried in the summary or retained turns. Reclaim unreferenced snapshots after active turns and Discord delivery drain. Let Pi record native visual outputs. Queue an existing artifact directly and freeze a workspace file when selected. Use workspace copies for editable files. Reset retires the catalog immediately and retries deletion of the retired R2 objects.
- Run supported attachment summaries as optional Pi background work. Enrich retained transcript entries with completed summaries and let Discord delivery proceed independently.
- Show metadata for historical Discord attachments in message context. Read an attachment on demand using its message and attachment IDs in the current channel or thread, then freeze the selected file through the artifact pipeline.

## Operations and verification

- Preserve the deployed Worker identity, Discord endpoint, guild memory and observer namespaces, and artifact bucket. Keep `--force` on the prebuilt deploy for known dashboard-origin conflicts and review intentional dashboard edits before releasing. [cf issue #69](https://github.com/cloudflare/cf/issues/69) · [cf issue #466](https://github.com/cloudflare/cf/issues/466)
- Keep chat flows on Workers AI, AI Gateway, and Unified Billing with OpenAI Responses shaping. Keep image generation on its dedicated model.
- Correlate AI Gateway entries tagged `app: "sturm"` with Worker logs, Pi submission status, and Discord delivery using `correlationId`. Start with metadata and inspect retained payloads only when necessary. Keep credentials and raw request bodies out of logs.
- Use synthetic Discord IDs and read-only calls for routine checks. Use `/debug/chat` and `/debug/status` for the local durable submission and delivery path. Verify real Discord behavior when changing platform delivery, command registration, or bot-token writes, and obtain approval for live side effects.
- For full Discord turn tests, send signed interactions through `/discord`, script model responses, and mock Discord at the HTTP boundary. Keep Pi execution, Durable Object storage, and delivery logic real. Fail the test on unexpected outbound requests.
- Prefer a small set of Worker integration tests over isolated implementation tests. Discuss new integration cases before adding them. Exercise interrupted handoffs and stale callbacks through the owning Worker boundary when changing recovery behavior. Keep default tests on local bindings and live AI and prompt replay opt-in. Diagnose incomplete work at teardown before changing suite parallelism.
- Use prompt replay for explicit comparisons of model, prompt, or tool behavior. Local replay fixtures can contain private Discord context. Keep their payloads and results gitignored. Record the source log and run criteria when reporting a comparison.
