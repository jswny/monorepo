# Cloudflare monorepo

Cloudflare Workers live in `apps/` and shared TypeScript libraries live in `packages/`. The repo uses one npm lockfile, one Vite+ configuration for Oxlint and Oxfmt, and a root-pinned Cloudflare CLI. Each Worker keeps its own `cloudflare.config.ts` for its name, bindings, and routes.

## Local development

Use the Node version in `.node-version` and the npm version in the root `package.json`. Install and run the repository checks from the root.

```sh
npm ci
npm run check
```

`check` generates types and runs lint, formatting, type checks, and tests. Lint warnings are reported and lint errors fail the check. `npm run ready` runs those checks once and then builds the deployable apps. On branch pushes and pull requests, GitHub Actions runs `ready` and `npm run deploy:dry-run`.

## Build and deploy an app

After running `npm run check`, select a workspace for each release step. For example, for Concierge:

```sh
npm run build -w concierge
npm run deploy:dry-run -w concierge
npm run deploy:prebuilt -w concierge
```

`build` creates production output and runs any app-specific bundle tests. The dry run validates that output, and `deploy:prebuilt` uploads it. The `deploy` script also supports building and deploying in one command.

The root `build` and `deploy:dry-run` tasks select workspaces under `apps/` that define `deploy:prebuilt`. Each of those workspaces supplies its own `build` and `deploy:dry-run` scripts.

## Automatic production deployments

Cloudflare Workers Builds uses [build watch paths](https://developers.cloudflare.com/workers/ci-cd/builds/build-watch-paths/) on `main`. Manage these paths under **Settings → Build → Build watch paths** for each Worker.

For each Worker, set the build command to `npm run check && npm run build -w <workspace>` and the deploy command to `npm run deploy:prebuilt -w <workspace>`. Both run from the repository root.

- Trajan and its Code Mode sandbox watch `apps/trajan/*`, `apps/code-mode-sandbox/*`, and `packages/*`.
- Concierge watches `apps/concierge/*`.

Both triggers also watch `package.json`, `package-lock.json`, `vite.config.ts`, `tsconfig.base.json`, `tsconfig.json`, `.node-version`, and `.npmrc`. Add a shared package path to an app's trigger when that app starts depending on it. Cloudflare bypasses watch paths for pushes with zero changed files, at least 3,000 changed files, or at least 20 commits.

## Trajan

[Trajan](apps/trajan/README.md) consists of the app Worker and its Code Mode sandbox Worker. Start it locally with `npm run dev -w @trajan/app`.

Building `@trajan/app` includes its sandbox. Deploys and dry runs process the sandbox first because the app binds to its Durable Object.

## Concierge

[Concierge](apps/concierge/README.md) is a personal MCP server. Start it with `npm run dev -w concierge`.
