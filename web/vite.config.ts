import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const productionPolicy = [
  "default-src 'none'",
  "script-src 'self' blob:",
  "worker-src blob:",
  "connect-src 'none'",
  "img-src 'self' blob: data:",
  "style-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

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
        attrs: { "http-equiv": "Content-Security-Policy", content: productionPolicy },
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
