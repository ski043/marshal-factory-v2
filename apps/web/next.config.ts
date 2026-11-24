import type { NextConfig } from "next";

const config: NextConfig = {
  transpilePackages: ["@factory/core", "@factory/db"],
};

export default config;
