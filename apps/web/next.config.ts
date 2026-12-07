import type { NextConfig } from "next";

const requestedStaticConcurrency = process.env.NOITRA_NEXT_STATIC_CONCURRENCY;
const staticConcurrency = requestedStaticConcurrency === undefined ? undefined : Number(requestedStaticConcurrency);
const requestedDevDistDir = process.env.NOITRA_NEXT_DEV_DIST_DIR;
const requestedProdDistDir = process.env.NOITRA_NEXT_PROD_DIST_DIR ?? ".next-prod-build";
if (staticConcurrency !== undefined && (!Number.isInteger(staticConcurrency) || staticConcurrency < 1 || staticConcurrency > 8)) {
  throw new Error("NOITRA_NEXT_STATIC_CONCURRENCY must be an integer from 1 to 8.");
}
if (requestedDevDistDir !== undefined && ![".next-dev", ".next-dev-fixture", ".next-local-live", ".next-local-live-docker"].includes(requestedDevDistDir)) {
  throw new Error("NOITRA_NEXT_DEV_DIST_DIR must select a supported development cache directory.");
}
if (requestedProdDistDir !== undefined && ![".next-prod", ".next-prod-build", ".next-prod-fixture", ".next-prod-ui", ".next-prod-codex", ".next-prod-demo"].includes(requestedProdDistDir)) {
  throw new Error("NOITRA_NEXT_PROD_DIST_DIR must select a supported production cache directory.");
}

const nextConfig: NextConfig = {
  // Keep the live dev server's .next/dev state isolated from production builds.
  // Local builds use the external Codex cache junction by default; explicit deployment paths remain supported.
  distDir: process.env.NODE_ENV === "production" ? requestedProdDistDir : requestedDevDistDir ?? ".next",
  poweredByHeader: false,
  reactStrictMode: true,
  typedRoutes: true,
  typescript: { tsconfigPath: process.env.NODE_ENV === "production" ? "tsconfig.prod.json"
    : requestedDevDistDir === ".next-dev" ? "tsconfig.dev-clean.json" : "tsconfig.json" },
  ...(staticConcurrency === undefined ? {} : { experimental: { staticGenerationMaxConcurrency: staticConcurrency, cpus: staticConcurrency } }),
  transpilePackages: ["@noitra/contracts", "@noitra/admission", "@noitra/persistence", "@noitra/runtime-config"],
  async headers() {
    return [{
      source: "/:path*",
      headers: [
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "X-Frame-Options", value: "DENY" },
        { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
      ],
    }];
  },
};

export default nextConfig;

