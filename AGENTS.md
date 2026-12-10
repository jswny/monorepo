# Monorepo

## Ownership

- Keep runtime dependencies, configuration, and release order with the app that owns them. Name reusable packages for the capability they provide.
- Share tooling across workspaces and keep exceptions scoped to the code that needs them. Regenerate the lockfile with npm when dependencies change.

## Checks and releases

- Keep commit hooks fast and scoped to the staged change. Run release blockers in the deployment pipeline and advisory checks independently.
- Keep default tests deterministic and credential-free. Test Worker behavior in the Workers runtime and make live service tests opt-in.
- Deploy when changes affect an app or its build inputs, including shared dependencies and published content. Keep documentation-only changes advisory. [Workers Builds watch paths](https://developers.cloudflare.com/workers/ci-cd/builds/build-watch-paths/)

## Documentation

- Keep READMEs focused on what users can do and how to access it.
- Use `AGENTS.md` for durable principles agents cannot infer from the code or configuration. Put implementation notes next to the code they explain.

## App agent instructions

Always read the linked `AGENTS.md` before working on an app. When adding an app, add a row pointing to the instructions that apply to it.

| App                   | Agent instructions                                 |
| --------------------- | -------------------------------------------------- |
| `apps/concierge`      | [apps/concierge/AGENTS.md](apps/concierge/AGENTS.md) |
| `apps/fabius`         | [apps/fabius/AGENTS.md](apps/fabius/AGENTS.md)       |
| `apps/sturm`          | [apps/sturm/AGENTS.md](apps/sturm/AGENTS.md)         |
| `apps/trajan`         | [apps/trajan/AGENTS.md](apps/trajan/AGENTS.md)       |
| `apps/trajan-sandbox` | [apps/trajan/AGENTS.md](apps/trajan/AGENTS.md)       |
| `apps/website`        | [apps/website/AGENTS.md](apps/website/AGENTS.md)     |

Trajan’s agent instructions also apply to its supporting packages.

## Cloudflare

- Treat the owning app’s checked-in Worker configuration as authoritative. Use the repo-pinned `cf` CLI. [Cloudflare CLI guide for coding agents](https://developers.cloudflare.com/cf/agents/)
- Consult current Cloudflare guidance when changing Worker or agent behavior. [Workers best practices](https://developers.cloudflare.com/workers/best-practices/) · [Agents SDK docs](https://developers.cloudflare.com/agents/)
- For stateful coordination or durable execution, read the rules for the resource you’re changing. [Rules of Durable Objects](https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/) · [Rules of Workflows](https://developers.cloudflare.com/workflows/build/rules-of-workflows/)
