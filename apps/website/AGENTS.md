# Website

- Keep the site, RSS feed, and sitemap prerendered. The existing `website` Worker serves build output as static assets. Adding on-demand routes would require changing that deployment model.
- Preserve published blog slugs and canonical URLs when changing content routing.
- Keep TypeScript 6 local to this workspace for `astro check`. Its template checker uses the JavaScript TypeScript language service API, which the root TypeScript 7 package does not expose.
