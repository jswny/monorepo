# Cloudflare monorepo

Cloudflare Workers live in `apps/` and shared TypeScript libraries live in `packages/`. The repo uses one npm lockfile, one Vite+ configuration for Oxlint and Oxfmt, and a root-pinned Cloudflare CLI. Each Worker keeps its own `cloudflare.config.ts` for its name, bindings, and routes.

## Local development

Use the Node version in `.node-version` and the npm version in the root `package.json`. Install and run the repository checks from the root.

```sh
npm ci
npm run check
```

`check` generates types and runs lint, formatting, type checks, and tests. Lint warnings are reported and lint errors fail the check. `npm run ready` runs those checks once and then builds both apps. On branch pushes and pull requests, GitHub Actions runs `ready` and dry-runs both deployments.

## Build and deploy an app

After running `npm run check`, select a workspace for each release step. For example, for Concierge:

```sh
npm run build -w concierge
npm run deploy:dry-run -w concierge
npm run deploy:prebuilt -w concierge
```

`build` creates production output and runs any app-specific bundle tests. The dry run validates that output, and `deploy:prebuilt` uploads it. The `deploy` script also supports building and deploying in one command.

## Trajan

[Trajan](apps/trajan/README.md) consists of the app Worker and its Code Mode sandbox Worker. Start it locally with `npm run dev -w @trajan/app`.

Building `@trajan/app` includes its sandbox. Deploys and dry runs process the sandbox first because the app binds to its Durable Object. Workers Builds runs from the repository root on `main`, with `npm run check` followed by `npm run deploy -w @trajan/app`.

## Concierge

[Concierge](apps/concierge/README.md) is a personal MCP server. Start it with `npm run dev -w concierge`. The monorepo Workers Builds setup runs from the repository root on `main`, with `npm run check && npm run build -w concierge` followed by `npm run deploy:prebuilt -w concierge`.
