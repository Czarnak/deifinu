import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";
import { scriptPolicy } from "./src/scripts/scriptPolicy.ts";

export default defineConfig({
  // Relative base so the build works from https://app.deifinu.local/ and from GitHub Pages subpaths.
  base: "./",
  plugins: [react(), {
    name: "deifinu-content-security-policy",
    apply: "build",
    transformIndexHtml: {
      order: "pre",
      handler: () => [{
        tag: "meta",
        attrs: { "http-equiv": "Content-Security-Policy", content: scriptPolicy },
        injectTo: "head-prepend",
      }],
    },
  }],
  worker: { format: "es" },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
  test: {
    environment: "node",
    include: ["test/**/*.test.{ts,tsx}"],
  },
});
