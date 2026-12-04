import { createAI } from "agents/models/pi-ai";

export const IMAGE_GENERATION_MODEL = "google/nano-banana-2";
export const IMAGE_GENERATION_TIMEOUT_MS = 180_000;
export const BROWSER_EXECUTION_TIMEOUT_MS = 60_000;
export const REPLY_CHAT_BASE_TIMEOUT_MS = 120_000;
export const REPLY_CHAT_BLOCKING_OPERATION_TIMEOUT_BUFFER_MS = 15_000;

const REPLY_CHAT_BLOCKING_OPERATION_TIMEOUTS_MS = [
  BROWSER_EXECUTION_TIMEOUT_MS,
  IMAGE_GENERATION_TIMEOUT_MS,
] as const;

export const REPLY_CHAT_TIMEOUT_MS = Math.max(
  REPLY_CHAT_BASE_TIMEOUT_MS,
  timeoutWithBuffer(
    REPLY_CHAT_BLOCKING_OPERATION_TIMEOUTS_MS,
    REPLY_CHAT_BLOCKING_OPERATION_TIMEOUT_BUFFER_MS,
  ),
);

export const CHAT_STREAM_STALL_TIMEOUT_MS = REPLY_CHAT_TIMEOUT_MS;
export const SCHEDULED_CHAT_MAX_RETRIES = 5;
export const DEFAULT_IMAGE_ASPECT_RATIO = "1:1";
export const IMAGE_GENERATION_OUTPUT_FORMAT = "jpg";
export const DEFAULT_IMAGE_RESOLUTION = "1K";
export const IMAGE_GENERATION_GOOGLE_SEARCH = true;
export const IMAGE_GENERATION_IMAGE_SEARCH = true;
export const CHAT_AI_GATEWAY_ID = "default";

export const CHAT_AI_GATEWAY_METADATA = {
  app: "sturm",
};

export const CHAT_AI_GATEWAY_FLOWS = {
  reply: "reply",
  artifactSummary: "artifact-summary",
  compaction: "compaction",
  memoryReflection: "memory-reflection",
  channelContextReflection: "channel-context-reflection",
  imageGeneration: "image-generation",
} as const;

export type ChatAiGatewayFlow = (typeof CHAT_AI_GATEWAY_FLOWS)[keyof typeof CHAT_AI_GATEWAY_FLOWS];

export type ChatAiGatewayCorrelation = {
  correlationId?: string;
  guildId?: string;
  channelId?: string;
};

type ChatAiGatewayMetadata = Record<string, string>;

export const COMPACTION_TOKEN_THRESHOLD = 200_000;
export const COMPACTION_TAIL_TOKEN_BUDGET = 64_000;
export function createSturmPiAI(env: Pick<Env, "AI">) {
  return createAI({
    binding: env.AI,
    id: CHAT_AI_GATEWAY_ID,
    requestTimeoutMs: REPLY_CHAT_BASE_TIMEOUT_MS,
  });
}

export function createChatAiGatewayMetadata(
  flow: ChatAiGatewayFlow,
  correlation: ChatAiGatewayCorrelation,
): ChatAiGatewayMetadata {
  return definedHeaders({
    ...CHAT_AI_GATEWAY_METADATA,
    flow,
    correlationId: correlation.correlationId,
    guildId: correlation.guildId,
    channelId: correlation.channelId,
  });
}

function timeoutWithBuffer(timeoutsMs: ReadonlyArray<number>, bufferMs: number) {
  return Math.max(0, ...timeoutsMs) + bufferMs;
}

function definedHeaders(values: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}
