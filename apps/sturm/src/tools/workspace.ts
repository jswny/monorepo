import { WORKSPACE_ROOT } from "@cloudflare/computer";
import type { Workspace } from "@cloudflare/computer";
import { createPiTools } from "@cloudflare/computer/tools/pi-ai";
import type { CreatePiToolsResult } from "@cloudflare/computer/tools/pi-ai";
import { posix } from "node:path";
import { z } from "zod";

const pathInput = z.object({ path: z.string() });

export function createWorkspaceTools(workspace: Workspace): CreatePiToolsResult {
  const { tools, execute } = createPiTools({ workspace, root: WORKSPACE_ROOT });
  return {
    tools,
    async execute(call, context) {
      if (call.name === "delete") {
        const { data } = pathInput.safeParse(call.arguments);
        if (data && posix.resolve(WORKSPACE_ROOT, data.path) === WORKSPACE_ROOT) {
          return {
            isError: true,
            content: [{ type: "text", text: "Delete files or directories inside /workspace." }],
          };
        }
      }
      return execute(call, context);
    },
  };
}
