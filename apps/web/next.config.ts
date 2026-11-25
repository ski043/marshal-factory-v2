import type { NextConfig } from "next";

const config: NextConfig = {
  transpilePackages: ["@factory/core", "@factory/db", "@factory/events", "@factory/github", "@factory/sandbox"],
};

export default config;
