# Concierge MCP

Private Cloudflare-hosted MCP server for personal use.

Endpoint: `https://concierge.j1.io/mcp`

## Tool

- `code`: runs JavaScript in Cloudflare Code Mode against Concierge connectors for rendered webpage Markdown, Google Workspace (currently Gmail), Google Maps Places and Routes, and UniFi Network/Protect APIs.

## Deployment

Pushes to `main` that touch Concierge or the shared root tooling deploy the Worker through Cloudflare Workers Builds. See the [monorepo deployment guide](../../README.md#automatic-production-deployments) for the exact watch paths and the manual release commands.
