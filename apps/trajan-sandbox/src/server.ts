export {
  CodemodeSandboxDurableObject as Sandbox,
  CodemodeSandboxDurableObject as CodemodeSandbox,
} from "@earendil-works/pi-codemode/cloudflare";

export default {
  fetch: () => new Response(null, { status: 404 }),
};
