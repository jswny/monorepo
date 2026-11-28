import { execFileSync, spawnSync } from "node:child_process";

const task = process.argv[2];
if (task !== "build" && task !== "deploy:dry-run") {
  throw new Error("Expected build or deploy:dry-run.");
}

const npm = process.env.npm_execpath;
if (!npm) {
  throw new Error("Run the workspace task through npm.");
}

const apps = JSON.parse(
  execFileSync(process.execPath, [npm, "pkg", "get", "scripts", "-w", "apps", "--json"], {
    encoding: "utf8",
  }),
);
const workspaces = Object.entries(apps)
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
