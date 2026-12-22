import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";
import { auditWebDistribution } from "./scripts/distributionAudit.ts";
import { monacoLabStyles } from "./scripts/monacoLabStyles.ts";
import { capturePolicy } from "./src/capture/capturePolicy.ts";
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

const configuration = (editorLab: boolean) => defineConfig({
  // Relative base so the build works from https://app.deifinu.local/ and from GitHub Pages subpaths.
  base: "./",
  // Browser assets must pass through the audited bundle graph.
  publicDir: false,
  define: {
    "import.meta.env.DEIFINU_VERSION": JSON.stringify(packageMetadata.version),
    "import.meta.env.DEIFINU_COMMIT": JSON.stringify(sourceCommit()),
  },
  plugins: [react(), auditWebDistribution(editorLab), editorLab && {
    name: "deifinu-editor-comparison",
    transformIndexHtml: {
      order: "pre",
      handler: html => html.replace("/src/main.tsx", "/src/editorLab/main.tsx"),
    },
  }, editorLab && monacoLabStyles(), {
    name: "deifinu-production-html-metadata",
    apply: "build",
    transformIndexHtml: {
      order: "pre",
      handler: (_html, context) => [
        {
          tag: "meta",
          attrs: {
            "http-equiv": "Content-Security-Policy",
            content: context.path === "/render.html" ? capturePolicy : scriptPolicy,
          },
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
  worker: { format: "es", plugins: () => [auditWebDistribution(editorLab, true)] },
  build: {
    outDir: editorLab ? "dist-editor-lab" : "dist",
    emptyOutDir: true,
    rolldownOptions: {
      input: {
        viewer: fileURLToPath(new URL("./index.html", import.meta.url)),
        render: fileURLToPath(new URL("./render.html", import.meta.url)),
      },
    },
  },
  test: {
    environment: "node",
    include: ["test/**/*.test.{ts,tsx}"],
  },
});

export default defineConfig(({ mode }) => configuration(mode === "editor-lab"));
