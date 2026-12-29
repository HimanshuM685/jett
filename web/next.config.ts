import type { NextConfig } from "next";
import createMDX from "@next/mdx";

const nextConfig: NextConfig = {
  output: "standalone", // web/Dockerfile runs .next/standalone/server.js
  pageExtensions: ["ts", "tsx", "mdx"], // the docs at /docs are .mdx pages
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default createMDX({ options: { remarkPlugins: ["remark-gfm"] } })(nextConfig); // for tables in the docs
