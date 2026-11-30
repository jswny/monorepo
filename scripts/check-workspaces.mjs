import { globSync, readFileSync } from "node:fs";
import { getAppWorkspaces, getNpmPath } from "./npm-workspaces.mjs";

const requiredScripts = ["dev", "build", "deploy", "deploy:prebuilt", "deploy:dry-run"];
const supportingApps = new Map([["@trajan/sandbox", "@trajan/app"]]);
const errors = [];

for (const [name, app] of Object.entries(getAppWorkspaces(getNpmPath()))) {
  const scripts = app.scripts ?? {};
  const owner = supportingApps.get(name);
  if (owner) {
    if (Object.hasOwn(scripts, "deploy:prebuilt")) {
      errors.push(`${name} is released by ${owner} and must omit "deploy:prebuilt".`);
    }
    continue;
  }

  const missing = requiredScripts.filter((script) => {
    const command = scripts[script];
    return typeof command !== "string" || command.trim() === "";
  });
  if (missing.length > 0) {
    errors.push(`${name} is missing required package.json scripts: ${missing.join(", ")}.`);
  }
}

const { workspaces } = JSON.parse(readFileSync("package.json", "utf8"));
const rootLockfile = "package-lock.json";
const lockfileNames =
  "{package-lock.json,npm-shrinkwrap.json,pnpm-lock.yaml,yarn.lock,bun.lock,bun.lockb}";
const lockfiles = globSync([".", ...workspaces].map((path) => `${path}/${lockfileNames}`));

if (!lockfiles.includes(rootLockfile)) {
  errors.push(`Missing root ${rootLockfile}. Run npm install from the repository root.`);
}

for (const path of lockfiles.sort()) {
  if (path !== rootLockfile) {
    errors.push(`Unexpected lockfile ${path}. Keep only the root ${rootLockfile}.`);
  }
}

if (errors.length > 0) {
  process.stderr.write(`${errors.join("\n")}\n`);
  process.exitCode = 1;
}
