import type { NextConfig } from "next";

/**
 * Where the Express API lives, as seen from the Next.js server (not the browser).
 * The browser only ever calls same-origin `/api/*`; this rewrite proxies it.
 * Note: with `output: "standalone"` rewrites are compiled into the build, so set
 * API_INTERNAL_URL at build time (e.g. a Docker build arg) when it differs from the default.
 */
const apiOrigin = (process.env.API_INTERNAL_URL ?? "http://localhost:4000").replace(/\/+$/, "");

const nextConfig: NextConfig = {
  output: "standalone",
  poweredByHeader: false,
  reactStrictMode: true,
  // Cache Components / Partial Prefetching are deliberately OFF: every screen here is a
  // client-rendered, per-user view fed by TanStack Query from /api, so there is nothing to
  // cache on the server. Leaving them on would only add prerender constraints (Date/random
  // reads need Suspense) and keep hidden routes mounted via <Activity> (open dialogs,
  // running effects) — surprising for a chat app with live streams.
  cacheComponents: false,
  experimental: {
    // External rewrites are proxied with an idle-socket timeout (default 30 s). Chat answers
    // and local-model downloads stream for longer; the API also sends keep-alive pings.
    proxyTimeout: 10 * 60 * 1000,
  },
  async rewrites() {
    return [
      {
        source: "/api/:path*",
        destination: `${apiOrigin}/api/:path*`,
      },
    ];
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
