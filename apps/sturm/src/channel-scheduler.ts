import { Effect } from "effect";
import type { Schedule } from "agents";
import { PermissionFlagsBits } from "discord-api-types/v10";
import { requireDiscordPermission } from "./discord/permissions";
import type { DiscordChatRequest } from "./discord/types";
import { getErrorMessage, logError } from "./logging";
import {
  getScheduledChannelTaskPayload,
  MIN_RECURRING_SCHEDULE_SECONDS,
  SCHEDULED_CHANNEL_TASK_CALLBACK,
  summarizeScheduledChannelTask,
} from "./scheduled-tasks";
import type {
  CancelScheduledChannelTaskResult,
  ListScheduledChannelTasksResult,
  UpdateScheduledChannelTaskInput,
  UpdateScheduledChannelTaskResult,
  ScheduleChannelTaskInput,
  ScheduleChannelTaskResult,
  ScheduledChannelTaskPayload,
  ScheduledChannelTaskSchedule,
  ScheduledTaskController,
  ScheduledTaskRevisions,
} from "./scheduled-tasks";

type ScheduleTimingInput = Omit<ScheduleChannelTaskInput, "instruction">;

type PreparedScheduleWhen = {
  mode: ScheduleChannelTaskInput["mode"];
  value: Date | string | number;
};

export type ChannelSchedulerHost = {
  agentName: string;
  revisions: ScheduledTaskRevisions;
  scheduleChannelTask(
    when: Date | string | number,
    payload: ScheduledChannelTaskPayload,
  ): Effect.Effect<ScheduledChannelTaskSchedule, Error>;
  scheduleChannelTaskEvery(
    intervalSeconds: number,
    payload: ScheduledChannelTaskPayload,
  ): Effect.Effect<ScheduledChannelTaskSchedule, Error>;
  listSchedules(): Effect.Effect<Array<Schedule<unknown>>, Error>;
  getScheduleById(scheduleId: string): Effect.Effect<Schedule<unknown> | undefined, Error>;
  cancelSchedule(scheduleId: string): Effect.Effect<boolean, Error>;
};

export function createChannelScheduledTaskController(
  host: ChannelSchedulerHost,
  turn: DiscordChatRequest,
): ScheduledTaskController {
  return {
    schedule: (input) => host.revisions.run(scheduleDiscordChannelTask(host, turn, input)),
    list: () => host.revisions.run(listDiscordChannelTasks(host, turn)),
    cancel: (scheduleId) => host.revisions.run(cancelDiscordChannelTask(host, turn, scheduleId)),
    update: (input) => host.revisions.run(updateDiscordChannelTask(host, turn, input)),
  };
}

const scheduleDiscordChannelTask = Effect.fn("scheduleDiscordChannelTask")(function* (
  host: ChannelSchedulerHost,
  turn: DiscordChatRequest,
  input: ScheduleChannelTaskInput,
): Effect.fn.Return<ScheduleChannelTaskResult> {
  const instruction = input.instruction.trim();

  if (!instruction) {
    return {
      ok: false,
      error: "Scheduled task instruction cannot be empty.",
    };
  }

  if (!turn.guildId || !turn.channelId) {
    return {
      ok: false,
      error: "Scheduled tasks require a Discord guild channel context.",
    };
  }

  const when = getScheduleWhen(input);

  if (!when.ok) {
    return when;
  }

  const payload = createScheduledChannelTaskPayload(turn, instruction);

  return yield* Effect.gen(function* (): Effect.fn.Return<ScheduleChannelTaskResult, Error> {
    const schedule = yield* createScheduledChannelTaskSchedule(host, when.value, payload);

    yield* host.revisions.publish(payload.taskId, payload.revision);
    return createScheduleChannelTaskResult(schedule, payload);
  }).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        logError("Scheduled channel task creation failed", error, {
          agentName: host.agentName,
          guildId: turn.guildId,
          channelId: turn.channelId,
          mode: input.mode,
        });

        return {
          ok: false,
          error: getErrorMessage(error),
        };
      }),
    ),
  );
});

const listDiscordChannelTasks = Effect.fn("listDiscordChannelTasks")(function* (
  host: ChannelSchedulerHost,
  turn: DiscordChatRequest,
): Effect.fn.Return<ListScheduledChannelTasksResult> {
  return yield* Effect.gen(function* (): Effect.fn.Return<ListScheduledChannelTasksResult, Error> {
    const schedules = yield* host.listSchedules();
    const activeSchedules = yield* Effect.forEach(
      schedules,
      (schedule) =>
        Effect.gen(function* () {
          const task = getScheduledChannelTaskPayload(schedule.payload);
          if (task && (yield* host.revisions.isCurrent(task))) {
            return summarizeScheduledChannelTask(schedule);
          }
        }),
      { concurrency: "unbounded" },
    );
    const summaries = activeSchedules
      .filter((summary) => summary !== undefined)
      .filter((summary) => !turn.channelId || summary.channelId === turn.channelId)
      .sort((left, right) => left.nextRunAt.localeCompare(right.nextRunAt));

    return {
      ok: true,
      schedules: summaries,
    };
  }).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        logError("Scheduled channel task listing failed", error, {
          agentName: host.agentName,
          guildId: turn.guildId,
          channelId: turn.channelId,
        });

        return {
          ok: false,
          error: getErrorMessage(error),
        };
      }),
    ),
  );
});

const cancelDiscordChannelTask = Effect.fn("cancelDiscordChannelTask")(function* (
  host: ChannelSchedulerHost,
  turn: DiscordChatRequest,
  scheduleId: string,
): Effect.fn.Return<CancelScheduledChannelTaskResult> {
  const preparedScheduleId = scheduleId.trim();

  if (!preparedScheduleId) {
    return {
      ok: false,
      scheduleId,
      error: "Schedule ID cannot be empty.",
    };
  }

  return yield* Effect.gen(function* (): Effect.fn.Return<CancelScheduledChannelTaskResult, Error> {
    const schedule = yield* host.getScheduleById(preparedScheduleId);

    if (!schedule) {
      return {
        ok: true,
        scheduleId: preparedScheduleId,
        cancelled: false,
      };
    }

    const target = getScheduledChannelTaskMutationTarget(schedule, turn, "cancel");

    if (!target.ok) {
      return {
        ok: false,
        scheduleId: preparedScheduleId,
        error: target.error,
      };
    }

    const cancelled = yield* host.revisions.isCurrent(target.payload);
    if (cancelled) {
      yield* host.revisions.publish(target.payload.taskId, null);
      yield* removeInactiveSchedule(host, preparedScheduleId);
    }
    return { ok: true, scheduleId: preparedScheduleId, cancelled };
  }).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        logError("Scheduled channel task cancellation failed", error, {
          agentName: host.agentName,
          guildId: turn.guildId,
          channelId: turn.channelId,
          scheduleId: preparedScheduleId,
        });

        return {
          ok: false,
          scheduleId: preparedScheduleId,
          error: getErrorMessage(error),
        };
      }),
    ),
  );
});

const updateDiscordChannelTask = Effect.fn("updateDiscordChannelTask")(function* (
  host: ChannelSchedulerHost,
  turn: DiscordChatRequest,
  input: UpdateScheduledChannelTaskInput,
): Effect.fn.Return<UpdateScheduledChannelTaskResult> {
  const preparedScheduleId = input.scheduleId.trim();

  if (!preparedScheduleId) {
    return {
      ok: false,
      scheduleId: input.scheduleId,
      error: "Schedule ID cannot be empty.",
    };
  }

  return yield* Effect.gen(function* (): Effect.fn.Return<UpdateScheduledChannelTaskResult, Error> {
    const schedule = yield* host.getScheduleById(preparedScheduleId);

    if (!schedule) {
      return {
        ok: true,
        scheduleId: preparedScheduleId,
        updated: false,
      };
    }

    const target = getScheduledChannelTaskMutationTarget(schedule, turn, "update");

    if (!target.ok) {
      return {
        ok: false,
        scheduleId: preparedScheduleId,
        error: target.error,
      };
    }

    if (!(yield* host.revisions.isCurrent(target.payload))) {
      return { ok: true, scheduleId: preparedScheduleId, updated: false };
    }

    const replacement = prepareReplacementScheduledChannelTask(
      turn,
      input,
      target.payload,
      schedule,
    );

    if (!replacement.ok) {
      return {
        ok: false,
        scheduleId: preparedScheduleId,
        oldScheduleId: preparedScheduleId,
        oldTaskId: target.payload.taskId,
        error: replacement.error,
      };
    }

    const replacementSchedule = yield* createScheduledChannelTaskSchedule(
      host,
      replacement.when,
      replacement.payload,
    );

    const replacementFields = createReplacementScheduleFields(
      replacementSchedule,
      replacement.payload,
    );

    yield* host.revisions.publish(replacement.payload.taskId, replacement.payload.revision);
    const oldScheduleCancelled = yield* removeInactiveSchedule(host, preparedScheduleId);

    return {
      ok: true,
      scheduleId: preparedScheduleId,
      updated: true,
      oldScheduleId: preparedScheduleId,
      oldTaskId: target.payload.taskId,
      oldScheduleCancelled,
      ...replacementFields,
    };
  }).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        logError("Scheduled channel task replacement failed", error, {
          agentName: host.agentName,
          guildId: turn.guildId,
          channelId: turn.channelId,
          scheduleId: preparedScheduleId,
        });

        return {
          ok: false,
          scheduleId: preparedScheduleId,
          error: getErrorMessage(error),
        };
      }),
    ),
  );
});

function getScheduleWhen(
  input: ScheduleTimingInput,
): { ok: true; value: PreparedScheduleWhen } | { ok: false; error: string } {
  switch (input.mode) {
    case "delay": {
      const delaySeconds = getPositiveInteger(input.delaySeconds);

      if (!delaySeconds) {
        return {
          ok: false,
          error: "delaySeconds must be a positive integer when mode is delay.",
        };
      }

      return { ok: true, value: { mode: "delay", value: delaySeconds } };
    }

    case "at": {
      const runAt = input.runAt?.trim();

      if (!runAt) {
        return {
          ok: false,
          error: "runAt is required when mode is at.",
        };
      }

      if (!hasIsoTimezone(runAt)) {
        return {
          ok: false,
          error:
            "runAt must include an explicit timezone offset or Z suffix, for example 2026-05-26T18:30:00-04:00.",
        };
      }

      const date = new Date(runAt);

      if (!Number.isFinite(date.getTime())) {
        return {
          ok: false,
          error: "runAt must be a valid ISO 8601 timestamp.",
        };
      }

      if (date.getTime() <= Date.now()) {
        return {
          ok: false,
          error: "runAt must be in the future.",
        };
      }

      return { ok: true, value: { mode: "at", value: date } };
    }

    case "cron": {
      const cron = input.cron?.trim();

      if (!cron) {
        return {
          ok: false,
          error: "cron is required when mode is cron.",
        };
      }

      if (cron.split(/\s+/).length !== 5) {
        return {
          ok: false,
          error: "cron must be a five-field expression: minute hour day month weekday.",
        };
      }

      if (!isHourlyOrLessFrequentCron(cron)) {
        return {
          ok: false,
          error: "Recurring cron schedules cannot run more than once per hour.",
        };
      }

      return { ok: true, value: { mode: "cron", value: cron } };
    }

    case "interval": {
      const intervalSeconds = getPositiveInteger(input.intervalSeconds);

      if (!intervalSeconds) {
        return {
          ok: false,
          error: "intervalSeconds must be a positive integer when mode is interval.",
        };
      }

      if (intervalSeconds < MIN_RECURRING_SCHEDULE_SECONDS) {
        return {
          ok: false,
          error: "intervalSeconds must be at least 3600 for recurring tasks.",
        };
      }

      return { ok: true, value: { mode: "interval", value: intervalSeconds } };
    }
  }
}

function createScheduledChannelTaskPayload(turn: DiscordChatRequest, instruction: string) {
  if (!turn.guildId || !turn.channelId) {
    throw new Error("Scheduled tasks require a Discord guild channel context.");
  }

  return {
    kind: "discord_channel_task",
    taskId: crypto.randomUUID(),
    revision: crypto.randomUUID(),
    guildId: turn.guildId,
    channelId: turn.channelId,
    channel: turn.channel,
    app: turn.app,
    appPermissions: turn.appPermissions,
    createdByUserId: turn.userId,
    createdByUser: turn.user ? { id: turn.user.id, displayName: turn.user.displayName } : undefined,
    instruction,
    createdAt: new Date().toISOString(),
  } satisfies ScheduledChannelTaskPayload;
}

function createScheduledChannelTaskSchedule(
  host: ChannelSchedulerHost,
  when: PreparedScheduleWhen,
  payload: ScheduledChannelTaskPayload,
) {
  return when.mode === "interval" && typeof when.value === "number"
    ? host.scheduleChannelTaskEvery(when.value, payload)
    : host.scheduleChannelTask(when.value, payload);
}

function createScheduleChannelTaskResult(
  schedule: ScheduledChannelTaskSchedule,
  payload: ScheduledChannelTaskPayload,
): ScheduleChannelTaskResult {
  return {
    ok: true,
    scheduleId: schedule.id,
    taskId: payload.taskId,
    type: schedule.type,
    nextRunAt: new Date(schedule.time * 1000).toISOString(),
    recurring: schedule.type === "cron" || schedule.type === "interval",
    instruction: payload.instruction,
  };
}

function createReplacementScheduleFields(
  schedule: ScheduledChannelTaskSchedule,
  payload: ScheduledChannelTaskPayload,
) {
  return {
    newScheduleId: schedule.id,
    newTaskId: payload.taskId,
    type: schedule.type,
    nextRunAt: new Date(schedule.time * 1000).toISOString(),
    recurring: schedule.type === "cron" || schedule.type === "interval",
    instruction: payload.instruction,
  } satisfies Pick<
    UpdateScheduledChannelTaskResult,
    "newScheduleId" | "newTaskId" | "type" | "nextRunAt" | "recurring" | "instruction"
  >;
}

function getScheduledChannelTaskMutationTarget(
  schedule: Schedule<unknown>,
  turn: DiscordChatRequest,
  action: "cancel" | "update",
): { ok: true; payload: ScheduledChannelTaskPayload } | { ok: false; error: string } {
  const payload = getScheduledChannelTaskPayload(schedule.payload);

  if (
    schedule.callback !== SCHEDULED_CHANNEL_TASK_CALLBACK ||
    !payload ||
    payload.channelId !== turn.channelId
  ) {
    return {
      ok: false,
      error: "That schedule is not a scheduled task for this channel.",
    };
  }

  const callerCreatedTask =
    Boolean(payload.createdByUserId) && payload.createdByUserId === turn.userId;

  if (!callerCreatedTask) {
    const permission = requireDiscordPermission(
      turn.userPermissions,
      PermissionFlagsBits.ManageMessages,
      {
        deniedMessage: `Only the task creator or a caller with Manage Messages can ${action} that scheduled task.`,
      },
    );

    if (!permission.ok) {
      return {
        ok: false,
        error: permission.error,
      };
    }
  }

  return { ok: true, payload };
}

function prepareReplacementScheduledChannelTask(
  turn: DiscordChatRequest,
  input: UpdateScheduledChannelTaskInput,
  existingPayload: ScheduledChannelTaskPayload,
  existingSchedule: Schedule<unknown>,
):
  | {
      ok: true;
      payload: ScheduledChannelTaskPayload & { revision: string };
      when: PreparedScheduleWhen;
    }
  | { ok: false; error: string } {
  const hasInstructionChange = input.instruction !== undefined;

  const hasTimingChange = input.mode !== undefined || hasReplacementTimingFields(input);

  if (!hasInstructionChange && !hasTimingChange) {
    return {
      ok: false,
      error: "Provide an instruction change, timing change, or both.",
    };
  }

  const instruction = getReplacementInstruction(input, existingPayload);

  if (!instruction.ok) {
    return instruction;
  }

  const when = getReplacementScheduleWhen(input, existingSchedule);

  if (!when.ok) {
    return when;
  }

  return {
    ok: true,
    payload: createReplacementScheduledChannelTaskPayload(turn, instruction.value, existingPayload),
    when: when.value,
  };
}

function createReplacementScheduledChannelTaskPayload(
  turn: DiscordChatRequest,
  instruction: string,
  existingPayload: ScheduledChannelTaskPayload,
) {
  return {
    ...createScheduledChannelTaskPayload(turn, instruction),
    taskId: existingPayload.taskId,
    createdByUserId: existingPayload.createdByUserId,
    createdByUser: existingPayload.createdByUser,
    createdAt: existingPayload.createdAt,
  } satisfies ScheduledChannelTaskPayload;
}

function getReplacementInstruction(
  input: UpdateScheduledChannelTaskInput,
  existingPayload: ScheduledChannelTaskPayload,
): { ok: true; value: string } | { ok: false; error: string } {
  if (input.instruction === undefined) {
    return { ok: true, value: existingPayload.instruction };
  }

  const instruction = input.instruction.trim();

  if (!instruction) {
    return {
      ok: false,
      error: "Updated scheduled task instruction cannot be empty.",
    };
  }

  return { ok: true, value: instruction };
}

function getReplacementScheduleWhen(
  input: UpdateScheduledChannelTaskInput,
  existingSchedule: Schedule<unknown>,
): { ok: true; value: PreparedScheduleWhen } | { ok: false; error: string } {
  if (input.mode) {
    return getScheduleWhen({
      mode: input.mode,
      delaySeconds: input.delaySeconds,
      runAt: input.runAt,
      cron: input.cron,
      intervalSeconds: input.intervalSeconds,
    });
  }

  if (hasReplacementTimingFields(input)) {
    return {
      ok: false,
      error: "mode is required when changing scheduled task timing.",
    };
  }

  return getExistingScheduleWhen(existingSchedule);
}

function getExistingScheduleWhen(
  schedule: Schedule<unknown>,
): { ok: true; value: PreparedScheduleWhen } | { ok: false; error: string } {
  switch (schedule.type) {
    case "scheduled":
    case "delayed": {
      const date = new Date(schedule.time * 1000);

      if (!Number.isFinite(date.getTime()) || date.getTime() <= Date.now()) {
        return {
          ok: false,
          error: "Existing one-time schedule is no longer in the future; provide a new runAt time.",
        };
      }

      return { ok: true, value: { mode: "at", value: date } };
    }

    case "cron":
      return { ok: true, value: { mode: "cron", value: schedule.cron } };
    case "interval":
      return {
        ok: true,
        value: { mode: "interval", value: schedule.intervalSeconds },
      };
  }
}

function hasReplacementTimingFields(input: UpdateScheduledChannelTaskInput) {
  return (
    input.delaySeconds !== undefined ||
    input.runAt !== undefined ||
    input.cron !== undefined ||
    input.intervalSeconds !== undefined
  );
}

function removeInactiveSchedule(host: ChannelSchedulerHost, scheduleId: string) {
  return host.cancelSchedule(scheduleId).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        logError("Inactive channel schedule cleanup failed", error, {
          agentName: host.agentName,
          scheduleId,
        });
        return false;
      }),
    ),
  );
}

function getPositiveInteger(value: number | undefined) {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    return undefined;
  }

  return value;
}

function hasIsoTimezone(value: string) {
  return /(?:z|[+-]\d{2}:\d{2})$/i.test(value);
}

function isHourlyOrLessFrequentCron(cron: string) {
  const [minute, hour] = cron.split(/\s+/);

  if (!minute || !hour) {
    return false;
  }

  if (minute === "*" || minute.includes("/")) {
    return false;
  }

  if (hour.includes("/")) {
    const interval = Number(hour.split("/")[1]);

    if (Number.isFinite(interval) && interval < 1) {
      return false;
    }
  }

  return true;
}
