import { execFileSync } from "node:child_process";

export function getNpmPath() {
  const npm = process.env.npm_execpath;
  if (!npm) {
    throw new Error("Run the workspace task through npm.");
  }
  return npm;
}

export function getAppWorkspaces(npm) {
  return JSON.parse(
    execFileSync(process.execPath, [npm, "pkg", "get", "scripts", "-w", "apps", "--json"], {
      encoding: "utf8",
    }),
  );
}
