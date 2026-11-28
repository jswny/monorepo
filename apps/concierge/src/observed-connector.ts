import { CodemodeConnector } from "@cloudflare/codemode";
import type { ConnectorTool } from "@cloudflare/codemode";
import { annotate, traceOperation } from "./code-execution";
import type { UsageLog } from "./usage-logging";
import { assertSupportedTool } from "./connector-tools";
import type { ConciergeTools } from "./connector-tools";

export abstract class ObservedConnector<E> extends CodemodeConnector<E> {
  protected abstract tools(): ConciergeTools | Promise<ConciergeTools>;

  constructor(
    ctx: DurableObjectState,
    env: E,
    private readonly usage: UsageLog,
  ) {
    super(ctx, env);
  }

  protected tool(name: string, tool: ConnectorTool): ConnectorTool {
    const original = super.tool(name, tool);
    assertSupportedTool(original);

    return {
      ...original,
      execute: (args, context) =>
        traceOperation(`connector.${this.name()}.${name}`, async (span) => {
          if (context) {
            this.usage.executionId = context.executionId;
          }
          const startedAt = Date.now();
          const sequence = this.usage.nextSequence();
          let status: "success" | "error" = "error";
          annotate(span, {
            "concierge.invocation_id": this.usage.invocationId,
            "concierge.execution_id": context?.executionId,
            "concierge.connector": this.name(),
            "concierge.method": name,
          });

          try {
            const result = await original.execute(args, context);
            status = "success";

            return result;
          } catch (error) {
            // oxlint-disable-next-line typescript/only-throw-error -- Code Mode logs Error details before stringifying the thrown value for the caller.
            throw new ModelFacingFailure(error instanceof Error ? error.message : String(error));
          } finally {
            this.usage.connectorCall({
              connector: this.name(),
              method: name,
              sequence,
              status,
              durationMs: Date.now() - startedAt,
            });

            try {
              span?.setStatus({ code: status === "success" ? "ok" : "error" });
            } catch {
              // A tracing failure must leave the connector outcome intact.
            }
          }
        }),
    };
  }
}

// Code Mode logs thrown values, then String(value) supplies the sandbox error.
// Private state keeps model-facing details out of object inspection and JSON logs.
class ModelFacingFailure {
  #message: string;

  constructor(message: string) {
    this.#message = message;
  }

  toString() {
    return this.#message;
  }
}
