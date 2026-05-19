import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  allowedDevOrigins: ["127.0.0.1", "localhost"],
  serverExternalPackages: [
    "@armorer/agent-flue",
    "@armorer/core",
    "@armorer/shared",
    "@mariozechner/pi-ai",
  ],
};

export default nextConfig;
