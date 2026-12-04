import { defineDiscordTool, emptyToolInput } from "./definition";
import { Effect, Schema } from "effect";
import { MIN_RECURRING_SCHEDULE_SECONDS } from "../scheduled-tasks";
import type {
  CancelScheduledChannelTaskResult,
  ListScheduledChannelTasksResult,
  UpdateScheduledChannelTaskResult,
  ScheduleChannelTaskResult,
  ScheduledTaskController,
} from "../scheduled-tasks";

const MIN_DELAY_SECONDS = 1;

const DELAY_SECONDS_DESCRIPTION = `Required when mode is delay. Must be an integer number of seconds, at least ${MIN_DELAY_SECONDS}.`;
const INTERVAL_SECONDS_DESCRIPTION = `Required when mode is interval. Must be an integer number of seconds, at least ${MIN_RECURRING_SCHEDULE_SECONDS}.`;

const scheduleResultSchema = Schema.Struct({
  ok: Schema.Boolean,
  scheduleId: Schema.optionalKey(Schema.String),
  taskId: Schema.optionalKey(Schema.String),
  type: Schema.optionalKey(Schema.String),
  nextRunAt: Schema.optionalKey(Schema.String),
  recurring: Schema.optionalKey(Schema.Boolean),
  instruction: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
});

const scheduledTaskSummarySchema = Schema.Struct({
  scheduleId: Schema.String,
  taskId: Schema.optionalKey(Schema.String),
  guildId: Schema.optionalKey(Schema.String),
  channelId: Schema.optionalKey(Schema.String),
  type: Schema.String,
  nextRunAt: Schema.String,
  recurring: Schema.Boolean,
  instruction: Schema.optionalKey(Schema.String),
  createdByUserId: Schema.optionalKey(Schema.String),
  createdAt: Schema.optionalKey(Schema.String),
});

const listResultSchema = Schema.Struct({
  ok: Schema.Boolean,
  schedules: Schema.optionalKey(Schema.mutable(Schema.Array(scheduledTaskSummarySchema))),
  error: Schema.optionalKey(Schema.String),
});

const cancelResultSchema = Schema.Struct({
  ok: Schema.Boolean,
  scheduleId: Schema.String,
  cancelled: Schema.optionalKey(Schema.Boolean),
  error: Schema.optionalKey(Schema.String),
});

const updateResultSchema = Schema.Struct({
  ok: Schema.Boolean,
  scheduleId: Schema.String,
  updated: Schema.optionalKey(Schema.Boolean),
  oldScheduleId: Schema.optionalKey(Schema.String),
  oldTaskId: Schema.optionalKey(Schema.String),
  oldScheduleCancelled: Schema.optionalKey(Schema.Boolean),
  newScheduleId: Schema.optionalKey(Schema.String),
  newTaskId: Schema.optionalKey(Schema.String),
  newScheduleCancelled: Schema.optionalKey(Schema.Boolean),
  type: Schema.optionalKey(Schema.String),
  nextRunAt: Schema.optionalKey(Schema.String),
  recurring: Schema.optionalKey(Schema.Boolean),
  instruction: Schema.optionalKey(Schema.String),
  warning: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
});

type ScheduleTaskToolResult = typeof scheduleResultSchema.Type;

type ListScheduledTasksToolResult = typeof listResultSchema.Type;

type CancelScheduledTaskToolResult = typeof cancelResultSchema.Type;

type UpdateScheduledTaskToolResult = typeof updateResultSchema.Type;

export function createScheduledTaskTools(controller: ScheduledTaskController | undefined) {
  return {
    scheduleChannelTask: defineDiscordTool({
      recovery: "receiptedWrite",
      description:
        "Schedule an instruction to run later in the current Discord channel or thread. Creating a schedule is the acceptance step: call this tool only after deciding Sturm can complete the instruction as a normal immediate channel response. If Sturm would refuse the instruction now, refuse now instead of scheduling it. A scheduled task is treated as accepted when it later runs; execution should complete it unless current external state, permissions, or tool/API failures make completion impossible. The scheduled task will re-enter this same persistent channel session and post its result as a normal bot message. Use exact ISO 8601 timestamps with timezone for mode 'at'; ask a follow-up if the user's intended time or timezone is ambiguous. In the final response, use scheduleId as the user-facing handle when a handle is needed; taskId is internal and should be omitted unless the user explicitly asks for diagnostic details.",
      input: Schema.Struct({
        instruction: Schema.String.check(Schema.isMinLength(1)).annotate({
          description:
            "The instruction Sturm has accepted and should carry out when the task runs. Do not schedule instructions Sturm would refuse as an immediate channel response.",
        }),
        mode: Schema.Literals(["delay", "at", "cron", "interval"]).annotate({
          description:
            "delay runs after delaySeconds, at runs at runAt, cron runs on a UTC cron expression, interval repeats every intervalSeconds",
        }),
        delaySeconds: Schema.optionalKey(
          Schema.Int.check(Schema.isGreaterThanOrEqualTo(MIN_DELAY_SECONDS)).annotate({
            description: DELAY_SECONDS_DESCRIPTION,
          }),
        ),
        runAt: Schema.optionalKey(
          Schema.String.annotate({
            description:
              "Required when mode is at. ISO 8601 timestamp with timezone, for example 2026-05-26T18:30:00-04:00",
          }),
        ),
        cron: Schema.optionalKey(
          Schema.String.annotate({
            description:
              "Required when mode is cron. Five-field cron expression in UTC: minute hour day month weekday. Recurring tasks cannot run more than once per hour",
          }),
        ),
        intervalSeconds: Schema.optionalKey(
          Schema.Int.check(Schema.isGreaterThanOrEqualTo(MIN_RECURRING_SCHEDULE_SECONDS)).annotate({
            description: INTERVAL_SECONDS_DESCRIPTION,
          }),
        ),
      }),
      execute: (input) =>
        controller?.schedule(input) ??
        Effect.succeed({
          ok: false,
          error: "Scheduling is unavailable outside a Discord channel turn.",
        } satisfies ScheduleChannelTaskResult),
      format: formatScheduleTaskOutput,
    }),
    listScheduledChannelTasks: defineDiscordTool({
      recovery: "read",
      description: "List scheduled tasks for the current Discord channel or thread.",
      input: emptyToolInput,
      execute: () =>
        controller?.list() ??
        Effect.succeed({
          ok: false,
          error: "Scheduling is unavailable outside a Discord channel turn.",
        } satisfies ListScheduledChannelTasksResult),
      format: formatListScheduledTasksOutput,
    }),
    updateScheduledChannelTask: defineDiscordTool({
      recovery: "receiptedWrite",
      description:
        "Update an existing scheduled task in the current Discord channel or thread by schedule ID. Use this when a user asks to edit, update, reschedule, or change a scheduled task. Cloudflare schedules are not edited in place, so Sturm creates the revised schedule and then cancels the old schedule internally. The caller can update tasks they created; callers with Manage Messages can update any channel task. Updating preserves the original task creator and does not transfer ownership to the caller performing the update. Omit instruction to keep the existing instruction. Omit mode and timing fields to keep the existing time or recurrence. Provide mode whenever changing timing. A successful update returns a new scheduleId because Cloudflare assigns a new schedule ID; use that new scheduleId as the user-facing handle when a handle is needed. taskId is internal and should be omitted unless the user explicitly asks for diagnostic details.",
      input: Schema.Struct({
        scheduleId: Schema.String.check(Schema.isMinLength(1)).annotate({
          description: "Schedule ID to update",
        }),
        instruction: Schema.optionalKey(
          Schema.String.annotate({
            description: "Updated instruction. Omit to keep the current scheduled instruction.",
          }),
        ),
        mode: Schema.optionalKey(
          Schema.Literals(["delay", "at", "cron", "interval"]).annotate({
            description:
              "delay runs after delaySeconds, at runs at runAt, cron runs on a UTC cron expression, interval repeats every intervalSeconds. Omit to keep the existing timing.",
          }),
        ),
        delaySeconds: Schema.optionalKey(
          Schema.Int.check(Schema.isGreaterThanOrEqualTo(MIN_DELAY_SECONDS)).annotate({
            description: DELAY_SECONDS_DESCRIPTION,
          }),
        ),
        runAt: Schema.optionalKey(
          Schema.String.annotate({
            description:
              "Required when mode is at. ISO 8601 timestamp with timezone, for example 2026-05-26T18:30:00-04:00",
          }),
        ),
        cron: Schema.optionalKey(
          Schema.String.annotate({
            description:
              "Required when mode is cron. Five-field cron expression in UTC: minute hour day month weekday. Recurring tasks cannot run more than once per hour",
          }),
        ),
        intervalSeconds: Schema.optionalKey(
          Schema.Int.check(Schema.isGreaterThanOrEqualTo(MIN_RECURRING_SCHEDULE_SECONDS)).annotate({
            description: INTERVAL_SECONDS_DESCRIPTION,
          }),
        ),
      }),
      execute: (input) =>
        controller?.update(input) ??
        Effect.succeed({
          ok: false,
          scheduleId: input.scheduleId,
          error: "Scheduling is unavailable outside a Discord channel turn.",
        } satisfies UpdateScheduledChannelTaskResult),
      format: formatUpdateScheduledTaskOutput,
    }),
    cancelScheduledChannelTask: defineDiscordTool({
      recovery: "receiptedWrite",
      description:
        "Cancel a scheduled task in the current Discord channel or thread by schedule ID. The caller can cancel tasks they created; callers with Manage Messages can cancel any channel task.",
      input: Schema.Struct({
        scheduleId: Schema.String.check(Schema.isMinLength(1)).annotate({
          description: "Schedule ID to cancel",
        }),
      }),
      execute: ({ scheduleId }) =>
        controller?.cancel(scheduleId) ??
        Effect.succeed({
          ok: false,
          scheduleId,
          error: "Scheduling is unavailable outside a Discord channel turn.",
        } satisfies CancelScheduledChannelTaskResult),
      format: formatCancelScheduledTaskOutput,
    }),
  };
}

function formatScheduleTaskOutput(output: ScheduleTaskToolResult) {
  if (!output.ok) {
    return `Scheduled task creation failed: ${output.error ?? "Unknown error."}`;
  }

  const lines = ["Scheduled task created."];

  if (output.scheduleId) {
    lines.push(`scheduleId: ${output.scheduleId}`);
  }

  if (output.type) {
    lines.push(`type: ${output.type}`);
  }

  if (output.nextRunAt) {
    lines.push(`nextRunAt: ${output.nextRunAt}`);
  }

  if (output.recurring !== undefined) {
    lines.push(`recurring: ${output.recurring ? "yes" : "no"}`);
  }

  if (output.instruction) {
    lines.push(`instruction: ${output.instruction}`);
  }
  lines.push(
    "Final response guidance: confirm the schedule and use scheduleId as the user-facing handle when a handle is needed. Do not expose taskId unless the user explicitly asks for diagnostics.",
  );

  return lines.join("\n");
}

function formatListScheduledTasksOutput(output: ListScheduledTasksToolResult) {
  if (!output.ok) {
    return `Scheduled task list failed: ${output.error ?? "Unknown error."}`;
  }

  const schedules = output.schedules ?? [];

  if (schedules.length === 0) {
    return "No scheduled tasks are active for this channel.";
  }

  return [
    `Scheduled tasks: ${schedules.length}`,
    ...schedules.map((schedule) =>
      [
        `- scheduleId: ${schedule.scheduleId}`,
        `type: ${schedule.type}`,
        `nextRunAt: ${schedule.nextRunAt}`,
        `recurring: ${schedule.recurring ? "yes" : "no"}`,
        schedule.instruction ? `instruction: ${schedule.instruction}` : undefined,
      ]
        .filter(Boolean)
        .join("; "),
    ),
    "Final response guidance: summarize the active schedules. Use scheduleId as the user-facing handle; omit taskId and channel/guild internals unless requested.",
  ].join("\n");
}

function formatUpdateScheduledTaskOutput(output: UpdateScheduledTaskToolResult) {
  if (!output.ok) {
    return [
      "Scheduled task update failed.",
      `scheduleId: ${output.scheduleId}`,
      `error: ${output.error ?? "Unknown error."}`,
    ].join("\n");
  }

  if (output.updated === false) {
    return [
      "Scheduled task was not updated because no matching active schedule was found.",
      `scheduleId: ${output.scheduleId}`,
      "Final response guidance: tell the user no active scheduled task matched that scheduleId.",
    ].join("\n");
  }

  const lines = ["Scheduled task updated."];

  if (output.oldScheduleId) {
    lines.push(`oldScheduleId: ${output.oldScheduleId}`);
  }

  if (output.newScheduleId) {
    lines.push(`scheduleId: ${output.newScheduleId}`);
  }

  if (!output.newScheduleId) {
    lines.push(`scheduleId: ${output.scheduleId}`);
  }

  if (output.type) {
    lines.push(`type: ${output.type}`);
  }

  if (output.nextRunAt) {
    lines.push(`nextRunAt: ${output.nextRunAt}`);
  }

  if (output.recurring !== undefined) {
    lines.push(`recurring: ${output.recurring ? "yes" : "no"}`);
  }

  if (output.instruction) {
    lines.push(`instruction: ${output.instruction}`);
  }

  if (output.warning) {
    lines.push(`warning: ${output.warning}`);
  }
  lines.push(
    "Final response guidance: confirm the update and use the new scheduleId as the user-facing handle. Do not expose task IDs unless the user explicitly asks for diagnostics.",
  );

  return lines.join("\n");
}

function formatCancelScheduledTaskOutput(output: CancelScheduledTaskToolResult) {
  if (!output.ok) {
    return [
      "Scheduled task cancellation failed.",
      `scheduleId: ${output.scheduleId}`,
      `error: ${output.error ?? "Unknown error."}`,
    ].join("\n");
  }

  if (output.cancelled === false) {
    return [
      "Scheduled task was not cancelled because no matching active schedule was found.",
      `scheduleId: ${output.scheduleId}`,
      "Final response guidance: tell the user no active scheduled task matched that scheduleId.",
    ].join("\n");
  }

  return [
    "Scheduled task cancelled.",
    `scheduleId: ${output.scheduleId}`,
    `cancelled: ${output.cancelled ? "yes" : "no"}`,
    "Final response guidance: briefly confirm cancellation. Do not expose task IDs unless the user explicitly asks for diagnostics.",
  ].join("\n");
}
