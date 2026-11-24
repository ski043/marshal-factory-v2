import type { NextConfig } from "next";

const config: NextConfig = {
  transpilePackages: ["@factory/core", "@factory/db", "@factory/events", "@factory/sandbox"],
};

export default config;
