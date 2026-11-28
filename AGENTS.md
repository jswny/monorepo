# Cloudflare monorepo

- Keep deployable Workers in `apps/` and reusable libraries in `packages/`. Install from the repo root with the pinned Node and npm versions and the shared lockfile.
- Keep shared formatting, linting, and CLI dependencies at the root. Keep Worker bindings, routes, migrations, and deployment order with the owning apps.
- Use `npm run check` for the repository checks and `npm run ready` to also build the deployable workspaces. Select an app explicitly for local development or deployment.
- Follow the [Trajan contributor guidance](apps/trajan/AGENTS.md) when working on Trajan, its sandbox, or its supporting packages.
- Follow the [Concierge contributor guidance](apps/concierge/AGENTS.md) when working on Concierge.
