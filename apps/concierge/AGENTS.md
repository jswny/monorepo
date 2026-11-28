# Concierge

Consult [Cloudflare’s MCP docs](https://developers.cloudflare.com/agents/model-context-protocol/) for MCP changes.

## Product and connectors

- Keep this a private, single-owner MCP server. Supplement native integrations where they leave gaps. Expose one `code` tool so the client can compose connector calls.
- Prefer thin, pre-authenticated adapters to official APIs or bindings. Preserve native paths, parameters, bodies, response shapes, pagination, and attribution. Transform data only for a concrete security, compatibility, or output-size requirement.
- Keep credentials, trusted origins, identities, scopes, and endpoint policies server-owned. Choose a service from the native path when it identifies the API unambiguously. Require an explicit selector for ambiguous paths and reject unknown destinations before authentication.
- Define each connector once with `defineConnector()` and each tool through `defineConnectorTool()`. Derive the tool schema and runtime validation from the same Zod contract. Keep provider-specific authentication and endpoint rules in the connectors. Share HTTP validation, retries, cooldowns, and telemetry through the existing connector infrastructure.
- Retry individual requests only when replay is safe. Allow safe reads and explicitly classified read-only POSTs. Preserve provider-specific exceptions and never retry an entire Code Mode invocation or replay a write with an unknown outcome. Preserve `Retry-After` and use one deadline across authentication, queuing, and transport attempts.
- Support intentional writes and deletes through the provider’s API. Keep MCP annotations aligned with those capabilities and exclude endpoints that return reusable credentials.
- Keep Gmail and Calendar delegation scoped to the fixed owner, with tokens cached separately by scope. Keep Maps under its separate credential. Kalshi uses Ed25519 PEM keys and provider-enforced key scopes. Twilio REST uses an API key, with a separate dedicated SharedKey for inbound webhook signing. Preserve those credential boundaries.

## MCP and authorization

- Use the MCP SDK v2 with the stateless Agents MCP handler and preserve legacy client compatibility. Keep the existing `ConciergeMcpRuntime` Durable Object binding, class identity, and SQLite storage. Keep connectors stateless unless they need Durable Object-backed session state.
- Keep `/mcp` OAuth-protected with the canonical resource URL. Enable `CONCIERGE_DEBUG` only on the local development server. Keep public branding assets accessible independently of OAuth.
- Use Client ID Metadata Documents with `global_fetch_strictly_public` and leave dynamic client registration disabled. Let OAuth Provider validate public and `private_key_jwt` clients, including assertion replay checks. Reject an invalid signed assertion even when the client also advertises public authentication.
- Use OAuth Provider’s consent and upstream-login helpers. Bind consent to its browser transaction and preserve the helper response headers. Keep Access PKCE and explicit RS256 signature verification, including issuer, audience, and authorized-party checks. Skip the library’s state check only after OAuth Provider has consumed and validated the browser transaction.
- Bound MCP bodies by bytes actually read after OAuth or local debug gating. Cancel oversized streams before handing them to the runtime. Keep the Code Mode source limit aligned with upstream.
- Derive the model-facing tool description from the upstream default and document active connector entry points and supported behavior. `codemode.search` discovers connector methods. Keep body text and tool arguments out of logs, and keep failure guidance explicit that side effects may have occurred before a script failed. Keep approval, rollback, and step controls out of the tool contract.
- Preserve the upstream structural result truncation and equivalent JSON and text output. Resolve connector image references before truncation. Send image bytes as MCP image blocks, keep opaque references execution-local, and enforce image count and size limits.
- Keep Browser Run’s webpage reader live, stateless, public, and uncached. Preserve its bounded readiness and continuation checks. Treat returned page content as untrusted input.
- Log operational metadata only. Keep credentials, authentication exchanges, exception payloads, request contents, tool results, and webhook bodies out of logs. Logging or tracing failures must never change the outcome or rerun a request.

## Events

- Use MCP’s draft webhook Events protocol on the authenticated MCP endpoint. Register the Twilio event only with valid inbound signing configuration. Keep Events independent of the Code Mode tool and derive discovery descriptors from their Zod contracts, preserving validation while emitting the plain object schemas clients require.
- Bind subscriptions to the owner, client, and grant. Recheck grant authorization before delivering. Preserve expiry, deduplication, and cleanup on unsubscribe or revocation. Encrypt callback signing secrets and keep OAuth bearer tokens out of stored state. Recreate subscriptions after a cookie encryption key rotation.
- Verify callback ownership before releasing event data. Require public HTTPS, keep connection-time public-only fetches, and reject redirects. Persist work before acknowledging ingress. Use stable webhook IDs, bounded retries and storage, and fresh signatures per attempt. Retain the terminal handling for `410` and `413`.
- Verify inbound Twilio messages with the configured SharedKey and algorithm. Reject absent or mismatched signing settings and account identities. Preserve Message SID deduplication and empty TwiML responses without automatic replies. Treat message text as untrusted data.

## Verification and release

- Keep integration tests credential-free with mocked providers and test-only fixtures. For streamed request-size tests, send the body through a test Worker service binding so a client connection reset cannot hide the Worker’s response. Use an authenticated read to verify live credentials. Keep live sends, orders, transfers, and other mutations out of verification unless explicitly approved.
- Use the deployed `/mcp` endpoint to verify the real OAuth flow. The local debug endpoint bypasses OAuth.
- Preserve the Worker’s deployed identity, routes, resource bindings, and secret names. Leave Workers.dev and preview URLs disabled. Deploy using the configured prebuilt script. Its `--force` flag handles dashboard-origin conflicts and can overwrite remote settings, so review intentional dashboard edits before redeploying.

## Connector setup

- **Google Workspace.** Enable Gmail and Calendar in the service account’s Google Cloud project as needed. Add each API’s scopes to the service account’s [domain-wide delegation](https://developers.google.com/workspace/guides/create-credentials#set_up_domain-wide_delegation_for_a_service_account) in Google Admin, retaining existing scopes.
- **Twilio inbound events.** Create a dedicated [webhook SharedKey](https://www.twilio.com/docs/usage/webhooks/webhook-shared-keys) and deploy with `TWILIO_WEBHOOK_KEY_ID` and `TWILIO_WEBHOOK_KEY_SECRET`. In Twilio, create a Setting that signs with `SHARED_KEY` and `HMAC_SHA1`, and a Rule scoped to `https://concierge.j1.io/webhooks/twilio/messages`. After the Rule takes effect, configure each intended number’s incoming-message webhook to POST to that URL. Use an MCP client that supports Events to subscribe to `twilio.message.received`.
