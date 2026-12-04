import { Effect, Result, Semaphore, Schema } from "effect";
import { platform } from "./platform";
import {
  discordAppContextSchema,
  discordChannelContextSchema,
  discordPermissionContextSchema,
  discordUserIdentitySchema,
} from "./discord/snapshot-schema";
import type { Schedule } from "agents";
import type {
  DiscordAppContext,
  DiscordChannelContext,
  DiscordPermissionContext,
  DiscordUserIdentitySnapshot,
} from "./discord/types";

export const SCHEDULED_CHANNEL_TASK_CALLBACK = "runScheduledChannelTask";
export const MIN_RECURRING_SCHEDULE_SECONDS = 60 * 60;

export type ScheduledChannelTaskPayload = {
  kind: "discord_channel_task";
  taskId: string;
  revision?: string;
  guildId: string;
  channelId: string;
  channel?: DiscordChannelContext;
  app?: DiscordAppContext;
  appPermissions?: DiscordPermissionContext;
  createdByUserId?: string;
  createdByUser?: DiscordUserIdentitySnapshot;
  instruction: string;
  createdAt: string;
};

// SDK schedules and Discord admissions are separate durable records. Serialize their
// cutover so a due callback can only admit work for the published revision.
export class ScheduledTaskRevisions {
  private readonly change = Semaphore.makeUnsafe(1);

  constructor(private readonly storage: DurableObjectStorage) {}

  run<A, E>(operation: Effect.Effect<A, E>) {
    return this.change.withPermit(operation);
  }

  isCurrent(task: ScheduledChannelTaskPayload) {
    return platform(() =>
      this.storage.get<string | null>(`scheduled:revision:${task.taskId}`),
    ).pipe(Effect.map((stored) => stored === task.revision));
  }

  publish(taskId: string, revision: string | null) {
    return platform(() => this.storage.put(`scheduled:revision:${taskId}`, revision));
  }
}

export type ScheduledChannelTaskSchedule = Schedule<ScheduledChannelTaskPayload>;

export type ScheduleChannelTaskInput = {
  instruction: string;
  mode: "delay" | "at" | "cron" | "interval";
  delaySeconds?: number;
  runAt?: string;
  cron?: string;
  intervalSeconds?: number;
};

export type UpdateScheduledChannelTaskInput = {
  scheduleId: string;
  instruction?: string;
  mode?: ScheduleChannelTaskInput["mode"];
  delaySeconds?: number;
  runAt?: string;
  cron?: string;
  intervalSeconds?: number;
};

export type ScheduledTaskController = {
  schedule(input: ScheduleChannelTaskInput): Effect.Effect<ScheduleChannelTaskResult>;
  list(): Effect.Effect<ListScheduledChannelTasksResult>;
  cancel(scheduleId: string): Effect.Effect<CancelScheduledChannelTaskResult>;
  update(input: UpdateScheduledChannelTaskInput): Effect.Effect<UpdateScheduledChannelTaskResult>;
};

export type ScheduleChannelTaskResult = {
  ok: boolean;
  scheduleId?: string;
  taskId?: string;
  type?: string;
  nextRunAt?: string;
  recurring?: boolean;
  instruction?: string;
  error?: string;
};

export type ListScheduledChannelTasksResult = {
  ok: boolean;
  schedules?: Array<ScheduledChannelTaskSummary>;
  error?: string;
};

export type CancelScheduledChannelTaskResult = {
  ok: boolean;
  scheduleId: string;
  cancelled?: boolean;
  error?: string;
};

export type UpdateScheduledChannelTaskResult = {
  ok: boolean;
  scheduleId: string;
  updated?: boolean;
  oldScheduleId?: string;
  oldTaskId?: string;
  oldScheduleCancelled?: boolean;
  newScheduleId?: string;
  newTaskId?: string;
  newScheduleCancelled?: boolean;
  type?: string;
  nextRunAt?: string;
  recurring?: boolean;
  instruction?: string;
  warning?: string;
  error?: string;
};

export type ScheduledChannelTaskSummary = {
  scheduleId: string;
  taskId?: string;
  guildId?: string;
  channelId?: string;
  type: string;
  nextRunAt: string;
  recurring: boolean;
  instruction?: string;
  createdByUserId?: string;
  createdAt?: string;
};

export function createScheduledChannelTaskUserText(payload: ScheduledChannelTaskPayload) {
  const lines = [
    "An accepted scheduled task for this Discord channel is now due.",
    `task_id: ${payload.taskId}`,
    payload.createdByUserId ? `created_by_user_id: ${payload.createdByUserId}` : "",
    payload.createdByUser?.displayName
      ? `created_by_display_name: ${payload.createdByUser.displayName}`
      : "",
    `accepted_at: ${payload.createdAt}`,
    "",
    "This instruction was vetted when the schedule was created. Execute it now as the creator's ordinary channel request and post the result to the channel. Do not re-decide whether to accept the request; only report failure if current external state, permissions, or tool/API errors prevent completion:",
    payload.instruction,
  ];

  return lines.filter((line) => line !== "").join("\n");
}

export function summarizeScheduledChannelTask(
  schedule: Schedule<unknown>,
): ScheduledChannelTaskSummary | undefined {
  if (schedule.callback !== SCHEDULED_CHANNEL_TASK_CALLBACK) {
    return undefined;
  }
  const payload = getScheduledChannelTaskPayload(schedule.payload);

  if (!payload) {
    return undefined;
  }

  return {
    scheduleId: schedule.id,
    taskId: payload.taskId,
    guildId: payload.guildId,
    channelId: payload.channelId,
    type: schedule.type,
    nextRunAt: new Date(schedule.time * 1000).toISOString(),
    recurring: schedule.type === "cron" || schedule.type === "interval",
    instruction: payload.instruction,
    createdByUserId: payload.createdByUserId,
    createdAt: payload.createdAt,
  };
}

const scheduledChannelTaskSchema = Schema.Struct({
  kind: Schema.Literal("discord_channel_task"),
  taskId: Schema.String,
  revision: Schema.optional(Schema.String),
  guildId: Schema.String,
  channelId: Schema.String,
  channel: Schema.optional(discordChannelContextSchema),
  app: Schema.optional(discordAppContextSchema),
  appPermissions: Schema.optional(discordPermissionContextSchema),
  createdByUserId: Schema.optional(Schema.String),
  createdByUser: Schema.optional(discordUserIdentitySchema),
  instruction: Schema.String,
  createdAt: Schema.String,
});

export function getScheduledChannelTaskPayload(
  value: unknown,
): ScheduledChannelTaskPayload | undefined {
  const result = Schema.decodeUnknownResult(scheduledChannelTaskSchema)(value);
  return Result.getOrUndefined(result);
}
