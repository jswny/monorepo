import type { CodemodeRuntimeHandle } from "@cloudflare/codemode";
import { createBrowserRuntime } from "@cloudflare/think/tools/browser";
import type { BrowserBinding } from "agents/browser";
import { tool } from "ai";
import type { ToolSet } from "ai";
import { z } from "zod";
import { BROWSER_EXECUTION_TIMEOUT_MS } from "../model";

export type BrowserToolEnv = {
  BROWSER: BrowserBinding;
  LOADER: WorkerLoader;
};

const BROWSER_CONNECTOR_HINT = [
  "Chrome DevTools Protocol browser automation.",
  'Use one object argument for connector calls: cdp.send({ method: "Target.createTarget", params: { url } }), cdp.attachToTarget({ targetId }), then cdp.send({ method: "Page.navigate", params: { url }, sessionId }).',
  'Do not use positional calls like cdp.send("Page.navigate", params), and do not stringify the cdp connector.',
].join(" ");

const BROWSER_EXECUTE_DESCRIPTION = [
  "Run an async JavaScript arrow function in a sandbox with access to a live browser through the cdp connector.",
  "Use this only when a task needs rendered page state, browser interaction, screenshots, or CDP inspection.",
  "Files created or downloaded by the browser and browser filesystem paths are isolated from the Think workspace. Workspace tools cannot read those paths, and exportWorkspaceFile cannot export them; use the workspace tools for files the user should receive.",
  "Return the small result needed for the final answer.",
  "Available globals are cdp, codemode, and standard JavaScript. Do not use imports, require, process, Node.js APIs, or TypeScript-only syntax such as type annotations, interfaces, or generics.",
  BROWSER_CONNECTOR_HINT,
].join("\n");

const browserExecuteInputSchema = z.object({
  code: z
    .string()
    .describe(
      "Async JavaScript arrow function that uses the cdp connector and returns the browser inspection result.",
    ),
});

export function createBrowserAutomationTools(
  env: BrowserToolEnv,
  ctx: DurableObjectState,
): ToolSet {
  let browserExecute: ReturnType<CodemodeRuntimeHandle["tool"]> | undefined;

  function getBrowserExecute() {
    // Projecting a stored result can use the tool before any browser session starts.
    if (!browserExecute) {
      const { runtime } = createBrowserRuntime({
        ctx,
        browser: env.BROWSER,
        loader: env.LOADER,
        session: { mode: "dynamic" },
        timeout: BROWSER_EXECUTION_TIMEOUT_MS,
        quickActions: false,
      });

      browserExecute = runtime.tool({ connectorHints: { cdp: BROWSER_CONNECTOR_HINT } });
    }

    return browserExecute;
  }

  return {
    browser_execute: tool({
      description: BROWSER_EXECUTE_DESCRIPTION,
      inputSchema: browserExecuteInputSchema,
      execute: (input, options) => getBrowserExecute().execute(input, options),
      toModelOutput: (options) => getBrowserExecute().toModelOutput(options),
    }),
  };
}
