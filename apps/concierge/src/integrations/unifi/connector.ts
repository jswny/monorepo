import { catch as withFallback, z } from "zod";
import { ObservedConnector } from "../../observed-connector";
import type { UsageLog } from "../../usage-logging";
import type { ConnectorRequests } from "../../connector-requests";
import type { ApiFailure, ApiPayload } from "../../connector-requests";
import { ConnectorHttp } from "../../connector-http";
import { apiRequestSchema } from "../../connector-inputs";
import { defineConnectorTool } from "../../connector-tools";
import type { ConciergeTools } from "../../connector-tools";
import type { ConnectorImages } from "../../connector-images";
import { RESPONSE_TYPES } from "../../response-formats";
import { defineConnector } from "../../connector-definition";

export const unifiConnector = defineConnector({
  id: "unifi",
  label: "UniFi",
  hint: "Use unifi.request for UniFi console discovery, networking/Wi-Fi clients and devices, Protect camera/NVR status and settings, and JPEG camera snapshots through official cloud APIs. Start with GET /v1/hosts, then use console-specific Network/Protect integration paths. Permitted writes and deletes are supported; no NAS files, video, or event streaming.",
  create: ({ ctx, env, requests, images, usage }) =>
    new UnifiConnector(ctx, env, requests, images, usage),
});

const API_ORIGIN = "https://api.ui.com";
const PROXY_PATH = /^\/v1\/connector\/consoles\/[^/]+\/proxy\/(network|protect)\/integration\/v1\//;

const requestSchema = apiRequestSchema({
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
  pathPrefix: "/v1/",
  queryArrays: true,
});

export class UnifiConnector extends ObservedConnector<Env> {
  private readonly http: ConnectorHttp;

  constructor(
    ctx: DurableObjectState,
    env: Env,
    requests: ConnectorRequests,
    private readonly images: ConnectorImages,
    usage: UsageLog,
  ) {
    super(ctx, env, usage);
    this.http = new ConnectorHttp(requests, unifiConnector);
  }

  name() {
    return unifiConnector.id;
  }

  protected instructions() {
    return [
      "Use for pre-authenticated UniFi Site Manager, Network, and Protect APIs through https://api.ui.com, including JPEG camera snapshots.",
      "Consult https://developer.ui.com for the installed application's API version, native methods, paths, query parameters, and bodies. The API does not expose every dashboard feature.",
      "Discover consoles with GET /v1/hosts; preserve data, nextToken, and host id. A host is a console/controller, not each AP, switch, or camera. Host discovery does not guarantee proxy authorization.",
      "Use /v1/connector/consoles/{consoleId}/proxy/network/integration/v1/ or /v1/connector/consoles/{consoleId}/proxy/protect/integration/v1/ for application calls. Encode each returned ID as a URL path segment. For Network, list local sites first at the network prefix plus sites, then use that local siteId for clients/devices/networks; do not substitute a Site Manager site ID.",
      "Cloud Connector requires compatible console firmware (at least 5.0.3); personal keys can proxy only to consoles owned by the key's account. Credentials and API origin are server-owned.",
      "Supports reads and writes permitted by the key. Configuration changes, device actions, and deletes can interrupt connectivity or change security settings. Failed calls do not undo earlier actions; never blindly replay a write with an unknown outcome.",
      "Returns native JSON unchanged, including pagination and per-item outcomes, or null for empty responses. Protect GET cameras/{id}/snapshot returns an opaque, invocation-local JPEG image reference; return that value unchanged (directly or nested in an object/array) in the same invocation to deliver an MCP image. Image bytes are not accessible in Code Mode or retained in durable history. Do not stringify the reference or reuse it in another invocation. Retrieve at most four images totaling 4 MiB per invocation. Only GET calls are automatically replay-safe. No video, other image formats, NAS/Drive, legacy internal APIs, local-network access, file transfer, or WebSocket event subscriptions.",
    ].join(" ");
  }

  protected tools(): ConciergeTools {
    return {
      request: defineConnectorTool({
        schema: requestSchema,
        images: this.images,
        description: `Call official UniFi APIs for console discovery and management of networking/Wi-Fi, connected clients, APs, switches, gateways, networks, camera/NVR status, Protect settings and controls, and JPEG camera snapshots. Use native /v1/ Site Manager paths (start with GET /v1/hosts), or /v1/connector/consoles/{consoleId}/proxy/{network|protect}/integration/v1/... for application calls. Encode IDs as path segments. Network siteId values come from the console's Network sites, not Site Manager. Consult developer.ui.com for supported endpoints and installed versions. Authentication is server-owned; permitted writes/deletes are supported and can disrupt network/security settings. Returns native JSON and pagination unchanged, null for empty responses, or an opaque image reference for Protect cameras/{id}/snapshot (${RESPONSE_TYPES.jpeg.mimeType}). Return image references unchanged, directly or nested in an object/array, in the same invocation to deliver MCP images. No raw image bytes in Code Mode; do not stringify references or reuse them across invocations. Retrieve at most four images totaling 4 MiB per invocation. No video, other image formats, NAS/Drive, legacy API, or event streaming.`,
        execute: async (options) => {
          if (!this.env.UNIFI_API_KEY) {
            throw new Error("UNIFI_API_KEY is not configured.");
          }

          return this.http.request(options, {
            origin: API_ORIGIN,
            pathPrefix: "/v1/",
            strictPaths: true,
            validateUrl: (url) => {
              // The cloud proxy must not become an escape hatch into console-internal APIs.
              if (
                (url.pathname === "/v1/connector" || url.pathname.startsWith("/v1/connector/")) &&
                !PROXY_PATH.test(url.pathname)
              ) {
                throw new Error(
                  "UniFi cloud proxy paths must target the Network or Protect integration/v1 API.",
                );
              }
            },
            format: "json-or-image",
            authenticate: () => ({
              headers: { "X-API-Key": this.env.UNIFI_API_KEY },
              sensitiveValues: [this.env.UNIFI_API_KEY],
            }),
            classifyError: classifyUnifiError,
          });
        },
      }),
    };
  }
}

const errorSchema = z.object({
  message: withFallback(z.string().optional(), undefined),
  code: withFallback(z.string().optional(), undefined),
  traceId: withFallback(z.string().optional(), undefined),
});

function classifyUnifiError(status: number, payload: ApiPayload | undefined): ApiFailure {
  const error = errorSchema.safeParse(payload).data;

  const failure: ApiFailure = {
    message: error?.message,
    code: error?.code,
    requestId: error?.traceId,
  };

  // A proxy timeout does not prove that the console rejected a mutation.
  if (status === 408) {
    failure.retryable = true;
    failure.outcome = "unknown";
  }

  return failure;
}
