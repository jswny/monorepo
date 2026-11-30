import { spawnSync } from "node:child_process";
import { getAppWorkspaces, getNpmPath } from "./npm-workspaces.mjs";

const task = process.argv[2];
if (task !== "build" && task !== "deploy:dry-run") {
  throw new Error("Expected build or deploy:dry-run.");
}

const npm = getNpmPath();
const workspaces = Object.entries(getAppWorkspaces(npm))
  .filter(([, app]) => app.scripts?.["deploy:prebuilt"])
  .flatMap(([name]) => ["--workspace", name]);

if (workspaces.length === 0) {
  throw new Error("No app workspaces define deploy:prebuilt.");
}

const result = spawnSync(process.execPath, [npm, "run", task, ...workspaces], { stdio: "inherit" });
if (result.error) {
  throw result.error;
}
process.exitCode = result.status ?? 1;
