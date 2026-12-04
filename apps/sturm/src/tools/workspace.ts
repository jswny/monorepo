import { WORKSPACE_ROOT } from "@cloudflare/computer";
import type { Workspace } from "@cloudflare/computer";
import { createPiTools } from "@cloudflare/computer/tools/pi-ai";
import type { PiToolCall, PiToolResult } from "@cloudflare/computer/tools/pi-ai";
import { posix } from "node:path";
import { Effect, Result, Schema } from "effect";
import { platform } from "../platform";

const pathInput = Schema.Struct({ path: Schema.String });

export function createWorkspaceTools(workspace: Workspace) {
  const { tools, execute } = createPiTools({ workspace, root: WORKSPACE_ROOT });
  return {
    tools,
    execute: Effect.fn("executeWorkspaceTool")(function* (
      call: PiToolCall,
    ): Effect.fn.Return<PiToolResult, Error> {
      if (call.name === "delete") {
        const input = Schema.decodeUnknownResult(pathInput)(call.arguments);
        if (
          Result.isSuccess(input) &&
          posix.resolve(WORKSPACE_ROOT, input.success.path) === WORKSPACE_ROOT
        ) {
          return {
            isError: true,
            content: [{ type: "text", text: "Delete files or directories inside /workspace." }],
          };
        }
      }
      return yield* platform((abortSignal) => execute(call, { abortSignal }));
    }),
  };
}
