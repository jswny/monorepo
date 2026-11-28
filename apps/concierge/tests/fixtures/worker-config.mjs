import { fileURLToPath } from "node:url";
import { convertToWranglerConfig, loadAndParseConfig } from "@cloudflare/config";

const path = fileURLToPath(new URL("../../cloudflare.config.ts", import.meta.url));
const { result } = await loadAndParseConfig(path, { isPreview: false, mode: "production" });

if (!result.success) {
  throw result.error;
}

export const sourceConfig = result.data;
export const sourceWorkerConfig = toHarnessConfig(sourceConfig, "./public");

export function toHarnessConfig(config, assetsDirectory) {
  const { browser, ...workerConfig } = convertToWranglerConfig(config);

  // The harness only applies local SQLite declarations to implicit self-bindings.
  return {
    ...workerConfig,
    durable_objects: {
      bindings: workerConfig.durable_objects.bindings.map(({ script_name, ...binding }) =>
        script_name === workerConfig.name ? binding : { ...binding, script_name },
      ),
    },
    assets: { directory: assetsDirectory },
    services: [
      ...(workerConfig.services ?? []),
      { binding: browser.binding, service: "browser-mock" },
    ],
  };
}
