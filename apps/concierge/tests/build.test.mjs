import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { generateKeyPairSync, verify } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createTestHarness } from "wrangler";
import { JPEG_BASE64 } from "./fixtures/jpeg.mjs";
import { sourceConfig, toHarnessConfig } from "./fixtures/worker-config.mjs";

const outputRoot = new URL("../.cloudflare/output/v1/", import.meta.url);
const workerOutput = new URL("workers/default/", outputRoot);
const assets = new URL("assets/", workerOutput);
const rootConfig = JSON.parse(readFileSync(new URL("config.json", outputRoot), "utf8"));
const output = JSON.parse(readFileSync(new URL("worker.config.json", workerOutput), "utf8"));
const bundle = new URL(`bundle/${output.manifest.mainModule}`, workerOutput);

void test("cf Build Output preserves the production configuration without enabling local debug", () => {
  const input = sourceConfig.worker;

  assert.equal(rootConfig.settings.accountId, sourceConfig.accountId);
  assert.deepEqual(rootConfig.buildContext, { mode: "production", isPreview: false });

  for (const key of [
    "name",
    "compatibilityDate",
    "compatibilityFlags",
    "domains",
    "workersDev",
    "previewUrls",
    "triggers",
    "env",
    "exports",
    "observability",
    "assets",
  ]) {
    assert.deepEqual(output[key], input[key], key);
  }

  for (const extension of ["svg", "png"]) {
    assert.deepEqual(
      readFileSync(new URL(`assets/concierge.${extension}`, assets)),
      readFileSync(new URL(`../public/assets/concierge.${extension}`, import.meta.url)),
    );
  }

  assert.equal(output.env.CONCIERGE_DEBUG, undefined);
  assert.equal(output.env.NOTION_TOKEN, undefined);
  assert.equal(output.manifest.mainModule, "index.js");
  assert.ok(readFileSync(new URL(`${bundle.href}.map`)).byteLength > 0);
});

void test("the Vite bundle runs MCP through the existing Durable Object and Worker Loader", async () => {
  const config = toHarnessConfig(
    {
      ...rootConfig.settings,
      worker: { ...output, entrypoint: fileURLToPath(bundle) },
    },
    fileURLToPath(assets),
  );

  const kalshiKeys = generateKeyPairSync("ed25519");
  const googleKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const googleScopes = new Set();

  const harness = createTestHarness({
    root: fileURLToPath(new URL("..", import.meta.url)),
    workers: [
      {
        config: { ...config, no_bundle: true },
        vars: { CONCIERGE_DEBUG: "true" },
        secrets: {
          ...Object.fromEntries(
            config.secrets.required.map((name) => [name, "unused-build-test-secret"]),
          ),
          TWILIO_ACCOUNT_SID: `AC${"a".repeat(32)}`,
          TWILIO_API_KEY_SID: `SK${"b".repeat(32)}`,
          TWILIO_API_KEY_SECRET: "build-twilio-secret",
          TWILIO_WEBHOOK_KEY_ID: `webhooks_sharedkey_${"a".repeat(26)}`,
          KALSHI_API_KEY_ID: "build-kalshi-key-id",
          KALSHI_PRIVATE_KEY: kalshiKeys.privateKey.export({ format: "pem", type: "pkcs8" }),
          GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({
            type: "service_account",
            client_email: "concierge@j1-concierge.iam.gserviceaccount.com",
            private_key_id: "build-google-key-id",
            private_key: googleKeys.privateKey.export({ format: "pem", type: "pkcs8" }),
          }),
        },
      },
      {
        config: {
          name: "browser-mock",
          main: "./tests/fixtures/browser-worker.mjs",
          compatibility_date: "2026-07-15",
        },
      },
    ],
  });

  const client = new Client(
    { name: "concierge-build-test", version: "1" },
    {
      versionNegotiation: { mode: { pin: "2026-07-28" } },
    },
  );

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);

    if (url.hostname === "oauth2.googleapis.com") {
      const form = new URLSearchParams(await request.text());
      const [header, payload, signature] = form.get("assertion").split(".");
      assert.ok(
        verify(
          "RSA-SHA256",
          Buffer.from(`${header}.${payload}`),
          googleKeys.publicKey,
          Buffer.from(signature, "base64url"),
        ),
      );
      const claims = JSON.parse(Buffer.from(payload, "base64url"));
      assert.equal(claims.sub, "joe@j1.io");
      googleScopes.add(claims.scope);

      return Response.json({
        access_token:
          claims.scope === "https://www.googleapis.com/auth/calendar"
            ? "build-calendar-token"
            : "build-gmail-token",
        expires_in: 3600,
      });
    }

    if (url.hostname === "gmail.googleapis.com") {
      assert.equal(url.pathname, "/gmail/v1/users/me/profile");
      assert.equal(request.headers.get("Authorization"), "Bearer build-gmail-token");

      return Response.json({ emailAddress: "joe@j1.io" });
    }

    if (url.hostname === "www.googleapis.com") {
      assert.equal(url.pathname, "/calendar/v3/users/me/calendarList");
      assert.equal(request.headers.get("Authorization"), "Bearer build-calendar-token");

      return Response.json({ items: [{ primary: true }] });
    }

    if (url.hostname === "places.googleapis.com" || url.hostname === "routes.googleapis.com") {
      assert.equal(request.headers.get("X-Goog-Api-Key"), "unused-build-test-secret");
      assert.equal(request.headers.has("Authorization"), false);

      if (url.hostname === "places.googleapis.com") {
        assert.equal(url.pathname, "/v1/places/build-place");
        assert.equal(request.method, "GET");

        return Response.json({ id: "build-place" });
      }

      assert.equal(url.pathname, "/directions/v2:computeRoutes");
      assert.equal(request.method, "POST");

      return Response.json({ routes: [] });
    }

    if (url.hostname === "external-api.kalshi.com") {
      assert.equal(request.headers.get("KALSHI-ACCESS-KEY"), "build-kalshi-key-id");
      assert.equal(request.method, "GET");
      assert.equal(url.pathname, "/trade-api/v2/portfolio/balance");

      const message =
        request.headers.get("KALSHI-ACCESS-TIMESTAMP") + request.method + url.pathname;

      assert.ok(
        verify(
          null,
          Buffer.from(message),
          kalshiKeys.publicKey,
          Buffer.from(request.headers.get("KALSHI-ACCESS-SIGNATURE"), "base64"),
        ),
      );

      return Response.json({ balance: 12_345, portfolio_value: 5678, updated_ts: 1_234_567_890 });
    }

    if (url.hostname === "api.twilio.com") {
      assert.equal(
        request.headers.get("Authorization"),
        `Basic ${Buffer.from(`SK${"b".repeat(32)}:build-twilio-secret`).toString("base64")}`,
      );
      assert.equal(url.pathname, `/2010-04-01/Accounts/AC${"a".repeat(32)}/Messages.json`);

      return Response.json({
        messages: [{ sid: "SMbuild", status: "received" }],
        next_page_uri: null,
      });
    }

    if (url.hostname === "api.exa.ai") {
      assert.equal(request.headers.get("Authorization"), "Bearer unused-build-test-secret");
      assert.equal(url.pathname, "/search");
      assert.deepEqual(await request.json(), { query: "fixture", numResults: 1 });

      return Response.json({
        requestId: "exa-build",
        results: [{ url: "https://example.com", title: "Example" }],
      });
    }

    if (url.hostname === "api.fantasypros.com") {
      assert.equal(request.headers.get("x-api-key"), "unused-build-test-secret");
      assert.equal(request.method, "GET");

      if (url.pathname === "/public/v2/json/nfl/private-build-error-marker") {
        return Response.json({ message: "private-build-response-marker" }, { status: 403 });
      }

      assert.equal(url.pathname, "/public/v2/json/nfl/2026/consensus-rankings");
      assert.equal(url.searchParams.get("position"), "RB");

      return Response.json({ players: [{ player_id: 9001, rank_ecr: 1 }], scoring: "PPR" });
    }

    if (url.hostname !== "api.ui.com") {
      return originalFetch(input, init);
    }

    return new Response(Buffer.from(JPEG_BASE64, "base64"), {
      headers: { "Content-Type": "image/jpeg" },
    });
  };

  try {
    const listener = await harness.listen();
    const worker = harness.getWorker("concierge");
    const logo = await harness.fetch("/assets/concierge.svg");
    assert.equal(logo.status, 200);
    assert.match(logo.headers.get("Content-Type"), /^image\/svg\+xml/);
    assert.equal(
      await logo.text(),
      readFileSync(new URL("../public/assets/concierge.svg", import.meta.url), "utf8"),
    );
    const png = await harness.fetch("/assets/concierge.png");
    assert.equal(png.status, 200);
    assert.match(png.headers.get("Content-Type"), /^image\/png/);
    assert.deepEqual(
      Buffer.from(await png.arrayBuffer()),
      readFileSync(new URL("../public/assets/concierge.png", import.meta.url)),
    );
    const protectedResponse = await worker.fetch("https://concierge.j1.io/mcp", { method: "POST" });
    assert.equal(protectedResponse.status, 401);
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/debug/mcp", listener.url), {
        fetch: (input, init) => worker.fetch(input, init),
      }),
    );
    assert.equal(client.getNegotiatedProtocolVersion(), "2026-07-28");

    // The stock SDK client strips draft capability keys; check the wire response.
    const eventDiscovery = await worker.fetch(new URL("/debug/mcp", listener.url), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "server/discover",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "server/discover",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "event-build-test", version: "1" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });

    assert.deepEqual((await eventDiscovery.json()).result.capabilities.events, {
      listChanged: false,
    });
    const tools = (await client.listTools()).tools;
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ["code"],
    );
    assert.equal(tools[0].icons, undefined);
    assert.deepEqual(client.getServerVersion().icons, [
      {
        src: "https://concierge.j1.io/assets/concierge.png",
        mimeType: "image/png",
        sizes: ["256x256"],
      },
      {
        src: "https://concierge.j1.io/assets/concierge.svg",
        mimeType: "image/svg+xml",
        sizes: ["any"],
      },
    ]);
    assert.match(tools[0].description, /- `maps`.*Routes API/);
    assert.match(tools[0].description, /- `google`.*Gmail.*Google Calendar/);
    assert.match(tools[0].description, /- `unifi`.*unifi\.request/);
    assert.match(tools[0].description, /- `twilio`.*twilio\.request/);
    assert.match(tools[0].description, /- `exa`.*exa\.request/);
    assert.match(tools[0].description, /- `kalshi`.*kalshi\.request/);
    assert.match(tools[0].description, /- `fantasypros`.*fantasypros\.request/);
    assert.doesNotMatch(tools[0].description, /notion/i);
    assert.match(tools[0].description, /search for `maps directions`/);

    const result = await client.callTool({
      name: "code",
      arguments: {
        code: "async () => ({ sum: 2 + 2, matches: await codemode.search('request') })",
      },
    });

    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.result.sum, 4);
    assert.deepEqual(
      result.structuredContent.result.matches.results.map((match) => match.path).sort(),
      [
        "cloudflare.read_webpage_as_markdown",
        "exa.request",
        "fantasypros.request",
        "google.request",
        "kalshi.request",
        "maps.request",
        "twilio.request",
        "unifi.request",
      ],
    );

    const routed = await client.callTool({
      name: "code",
      arguments: {
        code: `async () => await Promise.all([
				google.request({ method: 'GET', path: '/gmail/v1/users/me/profile' }),
				google.request({ method: 'GET', path: '/calendar/v3/users/me/calendarList' }),
				maps.request({ method: 'GET', path: '/v1/places/build-place', query: { fields: 'id' } }),
				maps.request({ method: 'POST', path: '/directions/v2:computeRoutes', query: { fields: 'routes.distanceMeters' }, body: {} })
			])`,
      },
    });

    assert.equal(routed.isError, undefined, JSON.stringify(routed));
    assert.deepEqual(routed.structuredContent.result, [
      { emailAddress: "joe@j1.io" },
      { items: [{ primary: true }] },
      { id: "build-place" },
      { routes: [] },
    ]);
    assert.deepEqual(
      [...googleScopes].sort((left, right) => left.localeCompare(right)),
      [
        "https://mail.google.com/ https://www.googleapis.com/auth/gmail.settings.basic https://www.googleapis.com/auth/gmail.settings.sharing",
        "https://www.googleapis.com/auth/calendar",
      ].sort((left, right) => left.localeCompare(right)),
    );

    const page = await client.callTool({
      name: "code",
      arguments: {
        code: "async () => await cloudflare.read_webpage_as_markdown({ url: 'https://example.com/test' })",
      },
    });

    assert.equal(page.isError, undefined);
    assert.equal(page.structuredContent.result.status, 200);
    assert.equal(page.structuredContent.result.finalUrl, "https://example.com/final");
    assert.match(page.structuredContent.result.markdown, /Wait: networkidle2/);

    const image = await client.callTool({
      name: "code",
      arguments: {
        code: "async () => ({ snapshot: await unifi.request({ method: 'GET', path: '/v1/connector/consoles/id/proxy/protect/integration/v1/cameras/camera-id/snapshot' }) })",
      },
    });

    assert.equal(image.isError, undefined);
    assert.deepEqual(image.content[1], {
      type: "image",
      mimeType: "image/jpeg",
      data: JPEG_BASE64,
    });
    assert.deepEqual(image.structuredContent.result.snapshot, {
      type: "image",
      mimeType: "image/jpeg",
      byteLength: Buffer.from(JPEG_BASE64, "base64").length,
      contentIndex: 1,
    });
    assert.deepEqual(JSON.parse(image.content[0].text), image.structuredContent.result);

    const messages = await client.callTool({
      name: "code",
      arguments: {
        code: "async () => await twilio.request({ method: 'GET', path: '/2010-04-01/Accounts/{AccountSid}/Messages.json', query: { PageSize: 1 } })",
      },
    });

    assert.equal(messages.isError, undefined, JSON.stringify(messages));
    assert.deepEqual(messages.structuredContent.result, {
      messages: [{ sid: "SMbuild", status: "received" }],
      next_page_uri: null,
    });

    const search = await client.callTool({
      name: "code",
      arguments: {
        code: "async () => await exa.request({ method: 'POST', path: '/search', body: { query: 'fixture', numResults: 1 } })",
      },
    });

    assert.equal(search.isError, undefined, JSON.stringify(search));
    assert.deepEqual(search.structuredContent.result, {
      requestId: "exa-build",
      results: [{ url: "https://example.com", title: "Example" }],
    });

    const balance = await client.callTool({
      name: "code",
      arguments: {
        code: "async () => await kalshi.request({ method: 'GET', path: '/trade-api/v2/portfolio/balance' })",
      },
    });

    assert.equal(balance.isError, undefined, JSON.stringify(balance));
    assert.deepEqual(balance.structuredContent.result, {
      balance: 12_345,
      portfolio_value: 5678,
      updated_ts: 1_234_567_890,
    });

    const rankings = await client.callTool({
      name: "code",
      arguments: {
        code: "async () => await fantasypros.request({ method: 'GET', path: '/public/v2/json/nfl/2026/consensus-rankings', query: { position: 'RB', scoring: 'PPR' } })",
      },
    });

    assert.equal(rankings.isError, undefined, JSON.stringify(rankings));
    assert.deepEqual(rankings.structuredContent.result, {
      players: [{ player_id: 9001, rank_ecr: 1 }],
      scoring: "PPR",
    });

    const failed = await client.callTool({
      name: "code",
      arguments: {
        code: "async () => await fantasypros.request({ method: 'GET', path: '/public/v2/json/nfl/private-build-error-marker', query: { filter: 'private-build-query-marker' } })",
      },
    });

    assert.equal(failed.isError, true);
    assert.match(
      failed.content[0].text,
      /GET \/public\/v2\/json\/nfl\/private-build-error-marker: FantasyPros request: API returned HTTP 403/,
    );
    assert.doesNotMatch(
      failed.content[0].text,
      /private-build-query-marker|private-build-response-marker/,
    );
    const logs = harness.getLogs();
    assert.ok(
      logs.some((log) => String(log.message).includes("codemode: fantasypros.request failed")),
    );
    assert.doesNotMatch(
      JSON.stringify(logs),
      /private-build-error-marker|private-build-query-marker|private-build-response-marker|unused-build-test-secret/,
    );
  } finally {
    globalThis.fetch = originalFetch;
    await client.close();
    await harness.close();
  }
});
