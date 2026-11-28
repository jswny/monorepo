# Cloudflare monorepo

Cloudflare Workers live in `apps/` and shared TypeScript libraries live in `packages/`. The repo uses one npm lockfile, one Vite+ configuration for Oxlint and Oxfmt, and a root-pinned Cloudflare CLI. Each Worker keeps its own `cloudflare.config.ts` for its name, bindings, and routes.

## Local development

Use the Node version in `.node-version` and the npm version in the root `package.json`. Run these from the repo root.

```sh
npm ci
npm run check
npm run ready
```

`check` runs repository checks and tests. `ready` also builds the deployable workspaces. GitHub Actions runs `check` on branch pushes and pull requests.

## Trajan

[Trajan](apps/trajan/README.md) consists of the app Worker and its Code Mode sandbox Worker. Start it locally with `npm run dev -w @trajan/app`.

The production deploy command is `npm run deploy -w @trajan/app`. It deploys the sandbox before the app because the app binds to the sandbox's Durable Object. Workers Builds runs from the repository root on `main`, using `npm run check` as the build command before deploying.
