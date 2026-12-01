# Monorepo

- Keep deployable applications in `apps/` and reusable libraries in `packages/`.
- Name packages for the capabilities they provide. Include a platform or provider in the name when the package’s contract depends on it.
- Keep runtime configuration, routes, migrations, and deployment order with the owning apps.
- Select an app explicitly for local development or deployment.

## Shared toolchain

- Install from the repo root with the pinned Node and npm versions. Keep one root lockfile and let npm regenerate it when dependencies change. Keep shared tooling dependencies at the root and runtime dependencies in their consuming workspaces.
- Inherit code linting and formatting from the [root Vite+ configuration](vite.config.ts). Use app-local Vite configs for plugins, development, and builds. Keep lint warnings blocking and scope any rule exceptions to the code that needs them. Add workspaces that adopt Effect to the root Effect lint rule scope.
- Use rumdl for Markdown linting and formatting. Install it with `brew install rumdl` for the hk pre-commit hook.
- Use actionlint for GitHub Actions workflow changes. Install it with `brew install actionlint` for the hk pre-commit hook.
- Extend [`tsconfig.base.json`](tsconfig.base.json) from workspace TypeScript configs. Keep file scope, runtime libraries, and binding types with the workspace that uses them.
- Give independently deployed apps `dev`, `build`, `deploy`, `deploy:prebuilt`, and `deploy:dry-run` scripts. Have `deploy` build first and forward arguments to `deploy:prebuilt`. Have `deploy:dry-run` call `deploy:prebuilt` with `--dry-run`. The root release checks discover apps by `deploy:prebuilt`. Release supporting workspaces through the owning app’s scripts.

## Checks and releases

- Use hk for fast feedback on staged changes. Reuse shared checks, apply safe fixes, and scope workspace-specific checks to commits that affect that workspace.
- Use Vite+ Vitest for workspace tests. Keep the default suite deterministic and credential-free. Use local Workers bindings for Worker behavior, a built-Worker harness for production bundle checks, and Node for host-side tooling and replays.
- Give live provider tests, prompt benchmarks, and browser suites explicit entry points. Run build-dependent smoke tests from the owning app's build script when they gate its release.
- For quick local reruns, use `npm test -w <workspace> -- --since-last-run`. Use `npm test -w <workspace>` for a full workspace test run when verifying the change.
- Run checks that should block a release in the release pipeline. Workers Builds runs code linting, type checks, tests, and the production build before deployment.
- Run advisory checks, such as Markdown linting, in GitHub Actions. Report failures in the workflow independently of production deployments.
- Use `npm run check` for repository-wide code checks. Before releasing an app, run `npm run ready` and verify its production build. Use `npm run deploy:dry-run` to validate deployment configuration across apps.

## Documentation

- Write READMEs for users. Keep them high-level and explain what the project does and how to access it.
- Keep durable decisions and non-obvious developer commands, setup, and operations instructions in the relevant `AGENTS.md`.
- Omit developer instructions that agents can infer from the code, scripts, or configuration.
- Put implementation notes next to the code they explain.

## App agent instructions

Always read the linked `AGENTS.md` before working on an app. When adding an app, add a row pointing to the instructions that apply to it.

| App                   | Agent instructions                                   |
| --------------------- | ---------------------------------------------------- |
| `apps/concierge`      | [apps/concierge/AGENTS.md](apps/concierge/AGENTS.md) |
| `apps/fabius`         | [apps/fabius/AGENTS.md](apps/fabius/AGENTS.md)       |
| `apps/sturm`          | [apps/sturm/AGENTS.md](apps/sturm/AGENTS.md)         |
| `apps/trajan`         | [apps/trajan/AGENTS.md](apps/trajan/AGENTS.md)       |
| `apps/trajan-sandbox` | [apps/trajan/AGENTS.md](apps/trajan/AGENTS.md)       |
| `apps/website`        | [apps/website/AGENTS.md](apps/website/AGENTS.md)     |

Trajan’s agent instructions also apply to its supporting packages.

## Cloudflare

- Treat the owning app’s checked-in Worker configuration as authoritative. Use the pinned `cf` CLI for Cloudflare work. For Workers with `cloudflare.config.ts`, use the owning app’s npm scripts for development, builds, and deployment.
- Read current documentation before working with Cloudflare APIs or runtime behavior. Use `npm exec --no -- cf docs search "<topic>"` and read the full relevant page. Start with the [Workers docs](https://developers.cloudflare.com/workers/), [Agents SDK docs](https://developers.cloudflare.com/agents/), or the affected product’s API reference and limits.
- Find commands with `npm exec --no -- cf cli search "<task>"`, then inspect the selected command’s `--help` or use `cf schema` for API request fields. Keep both searches generic and omit identifying information and credentials. Preview remote changes with `--dry-run` where supported. [Cloudflare CLI guide for coding agents](https://developers.cloudflare.com/cf/agents/)
- Check the owning Worker’s compatibility date and flags when verifying runtime behavior. Regenerate binding types with the app’s `types` script after changing bindings when that script exists. Consult [Workers best practices](https://developers.cloudflare.com/workers/best-practices/), [limits](https://developers.cloudflare.com/workers/platform/limits/), [errors](https://developers.cloudflare.com/workers/observability/errors/), and [Node.js compatibility](https://developers.cloudflare.com/workers/runtime-apis/nodejs/) as needed. Read the [Durable Objects rules](https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/) or [Workflows rules](https://developers.cloudflare.com/workflows/build/rules-of-workflows/) when working on those resources.
- Use [Local Explorer](https://developers.cloudflare.com/workers/local-development/local-explorer/) during `cf dev` to inspect local bindings, storage, logs, and traces when debugging a Worker.

### Workers Builds

- Configure production triggers on `main` from the repository root. Use `npm run check && npm run build -w <workspace>` as the build command and `npm run deploy:prebuilt -w <workspace>` as the deploy command.
- Configure [build watch paths](https://developers.cloudflare.com/workers/ci-cd/builds/build-watch-paths/) under **Settings → Build**. Trajan watches `apps/trajan/*`, `apps/trajan-sandbox/*`, and `packages/*`. The sandbox deploys with Trajan in sandbox-first order. Concierge watches `apps/concierge/*`. Fabius watches `apps/fabius/*`. Sturm watches `apps/sturm/*`. Website watches `apps/website/*`.
- App triggers also watch `package.json`, `package-lock.json`, `vite.config.ts`, `tsconfig.base.json`, `tsconfig.json`, `.node-version`, and `.npmrc`. Add a shared package path to an app’s trigger when the app starts depending on it. Cloudflare bypasses these filters on pushes with zero changed files, at least 3,000 changed files, or at least 20 commits.
