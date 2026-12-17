import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";
import { auditWebDistribution } from "./scripts/distributionAudit.ts";
import { scriptPolicy } from "./src/scripts/scriptPolicy.ts";

const packageMetadata = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as {
  version: string;
};

function sourceCommit(): string | null {
  try {
    return execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
      cwd: new URL(".", import.meta.url),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

export default defineConfig({
  // Relative base so the build works from https://app.deifinu.local/ and from GitHub Pages subpaths.
  base: "./",
  // Browser assets must pass through the audited bundle graph.
  publicDir: false,
  define: {
    "import.meta.env.DEIFINU_VERSION": JSON.stringify(packageMetadata.version),
    "import.meta.env.DEIFINU_COMMIT": JSON.stringify(sourceCommit()),
  },
  plugins: [react(), auditWebDistribution(), {
    name: "deifinu-production-html-metadata",
    apply: "build",
    transformIndexHtml: {
      order: "pre",
      handler: () => [
        {
          tag: "meta",
          attrs: { "http-equiv": "Content-Security-Policy", content: scriptPolicy },
          injectTo: "head-prepend",
        },
        {
          tag: "meta",
          attrs: { name: "deifinu-version", content: packageMetadata.version },
          injectTo: "head-prepend",
        },
      ],
    },
  }],
  worker: { format: "es", plugins: () => [auditWebDistribution()] },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
  test: {
    environment: "node",
    include: ["test/**/*.test.{ts,tsx}"],
  },
});
