import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // TEST-VARIANT ONLY (user, Dec 6): expose the deployed git commit to
  // the on-screen diagnostics overlay. Vercel sets
  // VERCEL_GIT_COMMIT_SHA at build time for git deployments.
  env: {
    NEXT_PUBLIC_DEPLOY_COMMIT: process.env.VERCEL_GIT_COMMIT_SHA ?? "",
  },
};

export default nextConfig;
